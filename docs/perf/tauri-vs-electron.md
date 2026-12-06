# Tauri vs Electron, same machine

Measured on 2026-11-05 on one Linux box, one after the other, never concurrently. Raw data:
`docs/perf/same-machine-2026-11-05/`. `electron-baseline.md` remains the earlier Electron-only
baseline from a different, overloaded machine; do not compare its numbers with these.

## Setup

| | |
|---|---|
| Machine | AMD Ryzen 7 9700X, 4 vCPU, 7.8 GiB RAM, Ubuntu 24.04.4, kernel 6.8, Xvfb + Openbox |
| Electron | baseline commit `299478eb` (export without `.git`, so the runner's git fields are empty), Electron 39.8.10, `node scripts/build-electron.mjs --skip-pkg` |
| Tauri | `feat/tauri-preact` 0.13.0 (uncommitted worktree), Tauri 2.12.5, WebKitGTK 4.1, release builds |
| Profile | 10,000 text clips (every 100th long) + 500 image clips; the same logical content on both sides |
| Electron tooling | `scripts/perf/electron-runner.ts` `host`, `build --runs 2`, `bundle`, `startup`, `memory`, `spec --run 1..3` |
| Tauri tooling | `npm run build:desktop`; `CLIPBOARD_DESKTOP_E2E_RELEASE=1` desktop performance spec ×3; `scripts/perf/tauri-measure.ts` |

## Results

| Metric | Electron | Tauri | |
|---|---|---|---|
| Cold start → tray ready, empty profile (median of 5) | **281 ms** | 1,430 ms | Electron 5.1× faster |
| Cold start → tray ready, seeded profile (median of 5) | **1,863 ms** | 2,490 ms | Electron 1.3× faster |
| Idle memory 20 s after tray ready, seeded: RSS (median) | **972 MiB** (8 processes) | 1,036 MiB (5 processes) | Tauri +7% |
| Idle memory, same reading: PSS (median) | **463 MiB** | 591 MiB | Tauri +28% |
| Tooltip open → cards rendered, p50 / p95 (median of 3 runs) | 27.1 / **28.2 ms** | **12.0** / 56.0 ms | Tauri faster typically, slower tail |
| Armory open → cards rendered, p50 / p95 | **11.7 / 18.6 ms** | 16.0 / 56.0 ms | Electron faster |
| History query, p50 / p95 | 3.6 / 9.0 ms | **1.0 / 2.0 ms** | Tauri faster |
| Search query, p50 / p95 | 7.3 / 9.2 ms | **1.0 / 3.0 ms** | Tauri faster |
| Browse query, p50 / p95 | 2.5 / 3.2 ms | **1.0 / 2.0 ms** | Tauri faster |
| Tab switch → render, p50 / p95 | 31.2 / 32.5 ms | **25.0 / 30.0 ms** | Tauri faster |
| Typed search → render (120 ms debounce), p50 / p95 | 148.1 / 151.7 ms | **146.0 / 150.0 ms** | equal within the debounce |
| Long tasks / blocked frames during the spec | 0 | 0 | |
| Max rendered cards (10,500 clips) | 15 | 14 | both virtualized |
| App on disk | 291.1 MiB (`UnPackaged` 7.7 MiB + Electron runtime 283.4 MiB) | **30.9 MiB** binary (frontend embedded) + 0.6 MiB native host | Tauri 9× smaller |
| Compressed distributable | `tar \| xz -6` of app + runtime: 82.8 MiB (gzip -9: 112.7 MiB) | **`.deb` 15.1 MiB**, installed size 31.6 MiB | Tauri 5.5× smaller |
| Build command wall time | 2.4 s and 7.5 s (JS bundling only, prebuilt runtime) | 206 s (`build:desktop`: release Rust compile of the app crate with a warm dependency cache, Vite, host, `.deb`) | not comparable work |

## Reading the numbers

- **Startup.** The Tauri process answers its control socket after about 130 ms. A single empty-profile
  launch traced with `strace` then showed:
  - 0.12–0.71 s: about 32 `fsync` calls while the new profile is created;
  - 0.71–1.36 s: about 0.65 s with no exec or sync, not attributed;
  - about 1.36 s: the WebKit network process and three web processes spawn;
  - 1.57 s: the runtime reports tray ready.

  Tray readiness means the whole runtime is installed (store, windows, tray). Electron's readiness is the
  first non-empty tray menu, read with an inspector attached. That inspector only slows Electron down, so
  it does not explain the gap. Startup is the clearest regression.
- **Memory.** Both main processes hold the history:
  - Tauri main process: about 374 MiB RSS;
  - Electron browser process: about 342 MiB RSS.

  The difference comes from three WebKitWebProcess instances of about 200 MiB RSS each, against Chromium
  renderers of about 120 MiB plus shared zygotes. PSS, which splits shared pages fairly, is the fairer
  figure: +28% for Tauri. The Electron runner also reads memory 60 s after opening the overlays (894 MiB
  RSS / 372 MiB PSS). `tauri-measure.ts` has no such reading.
- **Interaction.** Queries run in Rust and are 3–7× faster at p50. The Tooltip opens faster in the
  typical case, but both overlays show a p95 of about 55 ms in all three Tauri runs, against 19–28 ms for
  Electron. WebKit's `performance.now()` resolution is 1 ms (Chromium 0.1 ms), and the two harnesses drive
  the same procedure through different drivers (WebDriver vs Playwright-Electron).
- **Size** is the clear win: no bundled browser runtime.

## Not measured

- Windows: NSIS installer size, DPAPI, startup and memory. The Windows runtime is not qualified on Linux.
  The last recorded Electron installer was 122,216,341 B (0.7.26).
- A cold Rust build from an empty target directory. The 206 s above reuses compiled dependencies.
- Seeding time: the Tauri profile was seeded by the debug `seed-profile` test tool on disk (612 s). The
  Electron runner seeded through its production repository on `/dev/shm` (21.6 s). These are test
  tools, not app behavior.

## Reproduce

```bash
# Electron (baseline export at $B, tooling worktree at $T)
cd "$B" && npm ci
for c in host "build --runs 2" bundle startup memory; do
  ELECTRON_BASELINE_ROOT=$B npx tsx $T/scripts/perf/electron-runner.ts $c --out electron.json
done
for n in 1 2 3; do
  ELECTRON_BASELINE_ROOT=$B npx tsx $T/scripts/perf/electron-runner.ts spec --run $n --out electron.json
done

# Tauri
cd "$T" && export CARGO_TARGET_DIR=$PWD/native/target
npm run build:desktop
CLIPBOARD_DESKTOP_E2E_RELEASE=1 xvfb-run -a npx playwright test --config playwright.desktop.config.ts \
  tests/e2e-desktop/desktop-performance.spec.ts   # x3; report: .artifacts/browser-qa/desktop-e2e/*/desktop-performance.json
# seed <dir> with the desktop-performance spec's seedProfile() spec, then:
xvfb-run -a npx tsx scripts/perf/tauri-measure.ts --binary native/target/release/clipboard-desktop \
  --profile <dir> --output tauri.json
```
