# Electron performance baseline

Baseline for the Electron -> Tauri migration, measured on commit
`299478ebf47b5f5b49610a440d1626e43334497a` (2026-10-30, "feat(tauri): scaffold Tauri shell package and
services crate ...", `src-electron/**` still complete). The measured checkout was a pristine detached
`git worktree` of that commit (`node_modules` symlinked from the main worktree, Linux
`dist/native-host` copied in), so the numbers do not depend on the files other agents were moving
out of `src-electron/` in the live tree. Raw samples: [`electron-baseline.json`](electron-baseline.json).
Harness: `scripts/perf/` (metric definitions in `metrics.ts`).

## Results

| # | Metric | Result |
|---|---|---|
| 1 | Cold start -> tray-ready, **seeded** profile (10,000 text + 500 image clips) | **median 5,247 ms**, min 5,167, max 6,560 (n = 5: 6,560 / 5,247 / 5,229 / 5,167 / 5,388) |
| 1 | Cold start -> tray-ready, **empty** profile | **median 595 ms**, min 528, max 652 (n = 5: 652 / 571 / 613 / 528 / 595) |
| 2 | E2E performance spec (tooltipOpen, armoryOpen, ...), 3 runs | **NOT MEASURED: none of 6 attempts produced a report, so no `electron-spec-run-N.json` exists** (see "Metric 2") |
| 3 | Idle memory, 20 s after tray-ready, overlays hidden (seeded profile) | **8 processes, RSS 881 MiB, PSS 440 MiB** (median of 3 launches) |
| 3 | Idle memory, 60 s after opening and closing Tooltip and Armory once | **8 processes, RSS 779 MiB, PSS 335 MiB** (median of 3 launches) |
| 3 | Control: same app, no inspector attached, 30 s after spawn | 8 processes, RSS 748 MiB, PSS 337 MiB (1 launch) |
| 4 | Bundle: `dist/electron/UnPackaged` | 8,061,162 B (7.7 MiB, 35 files) |
| 4 | Bundle: `node_modules/electron/dist` | 297,131,556 B (283.4 MiB, 74 files) |
| 4 | Bundle: both | **305,192,718 B (291.1 MiB)**; `tar \| gzip -9` 118,126,572 B (112.7 MiB); `tar \| xz -6 -T2` 87,159,108 B (83.1 MiB) |
| 4 | Windows installer (NSIS) | **not buildable here**; last recorded `ClipBoard Manager Setup 0.7.26.exe` = 122,216,341 B (`docs/plans/desktop-app-implementation-plan.md:2729`; 0.7.24: 122,205,658 B at `:2720`). The current package version is 0.12.1: no installer size has been recorded for it. |
| 5 | `node scripts/build-electron.mjs --skip-pkg` wall time | 24.3 s and 162.4 s (n = 2, see caveats: the second ran under heavy memory/IO pressure) |
| 5 | `dist/native-host/*` | `clipboard-manager-host` 623,616 B + `extension-ids.json` 49 B (Linux host binary; the Windows `.exe` was not built) |

## How each number was measured

Machine: Intel Core i7-4510U (2 cores / 4 threads, 2.0 GHz), 8,027,460 KiB RAM, Debian 12, kernel 6.18.9,
no cgroup limits. Software: Electron 39.8.10 (Chromium 142.0.7444.265, Node 22.22.1), Playwright 1.63.0,
tsx 4.23.13, launcher Node v24.22.1, Xvfb from `xvfb` 2:21.1.7-3+deb12u13 via `xvfb-run -a`
(`-screen 0 1280x1024x24`, software GL: `gpu_compositing: disabled_software`). Load average when the
harness captured the host: 2.6 / 2.01 / 1.15.

All measuring commands ran under `flock /tmp/clipboard-heavy.lock`, the runner under its own
`xvfb-run -a` display, with `TZ=UTC`, `/proc/self/oom_score_adj=800`, the app with `--no-sandbox`
(`chrome-sandbox` is not setuid here). Profiles live in `/dev/shm` (like the spec's `mkdtemp`).

**Profile (metrics 1-3).** `seed-profile.ts` is a copy of the seed in `desktop-performance.spec.ts:18-100`
(10,000 text clips, every 100th long; 500 image clips with 32 KiB padded bodies), written through the
baseline checkout's own `FileDesktopHistoryRepository`: 102,361,304 B in 21,517 files, seeded in 63.5 s.

**Metric 1: cold start to tray-ready.** The launcher spawns the Electron binary directly
(`electron --no-sandbox --inspect=0 dist/electron/UnPackaged`, E2E env of `tests/e2e-electron/electron-app.ts`:
`CLIPBOARD_DESKTOP_E2E=1`, user data dir, DPAPI stand-in key, native host config dir), takes
`performance.now()` immediately before `spawn`, then polls (10 ms pause between polls; a poll is a
CDP `Runtime.evaluate` of `globalThis.__clipboardDesktopE2E.runtime.trayMenu()`). Tray-ready is the arrival
of the first poll that sees a non-empty menu; the previous negative poll bounds the true instant
(every launch: 10-22 ms window). The app reports its own `performance.now()` at that poll; "in-app" below is
that value, and `spawn -> process time origin` ("native init") was 30-74 ms except the first seeded launch (232 ms, probably
a cold file cache). Own launcher rather than Playwright's `_electron`: Playwright's loader holds the
app's `ready` event until it attaches and appends ~30 Chromium switches
(`--disable-renderer-backgrounding`, ...). Startup order (`COMPONENT_ORDER`, `app-runtime.ts:2707`) opens the
repository, then overlays (three BrowserWindows incl. their renderers), then the tray, and only then the
clipboard watcher and sync; so tray-ready includes the profile load.

| profile | launches (ms, in order) | in-app ms at the positive poll |
|---|---|---|
| seeded | 6,560, 5,247, 5,229, 5,167, 5,388 (launch 1 = first after seeding) | 6,329, 5,207, 5,196, 5,130, 5,314 |
| empty (fresh dir per launch) | 652, 571, 613, 528, 595 | 586, 537, 583, 497, 562 |

Load average (1 min) at the start of the launches: 2.07-2.37; the quiet-box gate (>= 70 % idle over 2 s,
<= 20 s wait) was reached before all 10 launches (observed idle 75-84 %). Every launch quit gracefully
(exit code 0, 108-210 ms).

**Metric 3: idle memory.** Process tree of the spawned pid (`/proc/<pid>/task/*/children`), summed
`VmRSS` (`/proc/<pid>/status`) and `Pss` (`/proc/<pid>/smaps_rollup`); swapped-out memory was 0 for every
process. No inspector client is attached while a reading is taken (the client detaches, reattaches for the
overlay steps). One reading = median of 3 snapshots 1 s apart; reading (a) at tray-ready + 20 s, then the
Tooltip and the Armory are opened through the E2E hook (`runtime.openTooltip()/openArmory()`, waited until
visible with rendered cards: 16-21 ms and 15-43 ms), kept open 2 s and closed; reading (b) 60 s after the
second close. 3 independent launches on the seeded profile.

| reading | run 1 RSS / PSS MiB | run 2 | run 3 | median RSS / PSS |
|---|---|---|---|---|
| (a) idle, +20 s | 883.0 / 453.5 | 880.2 / 439.4 | 881.2 / 440.1 | 881.2 / 440.1 |
| (b) after overlays, +60 s | 778.9 / 344.6 | 784.8 / 334.8 | 737.2 / 326.3 | 778.9 / 334.8 |

Tree (run 1, reading (a)): browser 313 MiB RSS / 244 PSS; GPU 60 / 29; network service 73 / 28; three
renderers (tooltip, armory and settings windows) 115 / 45, 108 / 39, 117 / 46; two zygotes 48 / 13 and 48 / 10.
All windows exist and are hidden at idle, so the overlays already cost their renderers. In reading (b) the
browser process is at 208 MiB RSS / 140 PSS: the main process sheds about 100 MiB some time after start (in the
no-inspector control the first snapshot at +30 s was 841 / 426 MiB and the next ones, 1 s later, 748 / 337).
The idle number therefore depends on when it is read; both protocol readings are reported.

**Metric 4: bundle.** `du -b`-style sums (`apparentBytes`) of `dist/electron/UnPackaged` (of which `ocr/` is
6,616,577 B) and the real path of `node_modules/electron/dist`; the compressed figures are `tar` of both
directories piped to `gzip -9` (required) and `xz -6 -T2` (closer to NSIS/LZMA; `zstd` is not installed).
They estimate the payload of an installer, not its size.

**Metric 5: build.** `node scripts/build-electron.mjs --skip-pkg` in the baseline checkout (vite build of
the desktop UI + esbuild main/preload), wall time of the process. Run 1: 24.3 s (load average at start
3.96 / 2.41 / 1.32). Run 2: 162.4 s (load 7.56 / 3.35 / 1.66; at its start PSI memory avg10 18 %, IO 64 %, and
840,487 major page faults during the run): that box state, not the build, is the likely cause of the difference.

## Metric 2: E2E performance spec

**Status: incomplete. No run of `tests/e2e-electron/desktop-performance.spec.ts` produced a report**, so
`electron-spec-run-{1,2,3}.json` do not exist and there is no median. The spec was run unmodified from the
baseline checkout (`xvfb-run -a npx playwright test --config playwright.electron.config.ts
tests/e2e-electron/desktop-performance.spec.ts`, `ELECTRON_E2E_SKIP_BUILD=1`); the app builds, starts and seeds fine
(metrics 1 and 3 ran on the same build and profile). Every attempt is recorded in `electron-baseline.json`
(`spec.runs`, `spec.failedAttempts`, `spec.attempts`) with its load average, quiet-gate result and output tail:

| attempt (UTC) | load avg at start | failure |
|---|---|---|
| 10-30 21:51 | 9.67 / 26.46 / 15.36 | after 150 s: `electronApplication.evaluate: Resulting promise was garbage collected` (`isOverlayVisible`, tooltip loop) |
| 10-31 08:01 | not recorded | no result in ~46 min, killed by the job timeout while the box was in a system-wide memory stall (load average 247 / 280 / 261, PSI memory full avg300 80 %); hang cause not determined; no watchdog existed yet |
| 10-31 08:51 | - | never started: the shared heavy-command lock was not obtained in 40 min |
| 10-31 09:56 | 5.53 / 31.71 / 77.55 | after 226 s: `expect(desktop.app.windows().length).toBeGreaterThanOrEqual(2)` stayed at 0 for 60 s |
| 10-31 10:02 | 7.18 / 20.49 / 58.39 | after 213 s: the same `windows().length` timeout |
| 10-31 10:07 | 7.63 / 21.19 / 47.92 | after 128 s: `Resulting promise was garbage collected` again |

For the last three the quiet-box gate (>= 70 % idle for 2 s, waiting up to 120 s) was never reached
(idle 33-52 %) although this job held the heavy-command lock, so the load came from processes outside the lock
regime (not identified). The failure modes
look load-induced (Playwright's CDP calls into the Electron main process lose their promises, or its pages never
attach) [inference: the same spec passed on this machine on 2026-10-30 ~09:46 UTC, see below, and the app itself
starts and opens its overlays in the metric 1 and 3 runs]. The runner now has a 12-minute watchdog (kills the whole
process tree) and keeps failed attempts; to complete the metric on a calm box:

```bash
for n in 1 2 3; do flock /tmp/clipboard-heavy.lock npx tsx $R spec --run $n; done   # writes docs/perf/electron-spec-run-$n.json
```

**Context only, not part of this baseline.** An earlier report of the same spec, found in
`/workspace/klipboard/wt-tauri/test-results/desktop-performance.json` (written 2026-10-30 ~09:46 UTC by a session
before this work; commit and load unknown; 4 CPUs, display :100, 10,500 clips), has: tooltipOpen p50 / p95 / max
28.3 / 40.2 / 53.3 ms; historyQuery 15.9 / 33.8 / 255.2; searchQuery 21.2 / 38.2 / 255.2; browseQuery 7.3 / 14.7 / 15.9;
tabSwitchToRender 36.6 / 60.7 / 74.6; typedSearchToRender 199.8 / 239.5 / 239.5 (120 ms debounce); armoryOpen
8.1 / 19.8 / 24.2; maxRenderedCards 15; maxLongTaskMs 51 (one long task). `docs/plans/desktop-app-implementation-plan.md:2535`
records older P95s from the same CPU: tooltip warm open 60 ms, search 26, browse 7, tab switch 64, Armory 21, typed
search 205. The spec's gates are tooltipOpen p95 <= 250 ms, historyQuery / searchQuery / browseQuery /
tabSwitchToRender p95 <= 150 ms, armoryOpen p95 <= 120 ms, maxLongTaskMs <= 200 ms, rendered cards < 40.

## Caveats

- **Shared, noisy machine.** The box is 2C/4T with 8 GB RAM, swap exhausted (2.6 GB swapfile with ~1 MB
  free, ~1 GB zswap pool), shared with other agents' sessions that are not bound by the heavy-command lock
  (a Playwright/Chromium script of another project was seen running; the load average reached 26-40 at times).
  Load 1-5-15 min at the start of each measurement is stored in the JSON. Compare Tauri on the same box, same
  protocol, and prefer medians. Spec attempts were lost to this (see Metric 2).
- **Linux/Xvfb, not Windows.** The product targets Windows (NSIS installer, DPAPI, Windows native host);
  everything here is Linux under Xvfb with software rendering and no real tray host, so tray-ready means
  "tray menu model installed", and absolute numbers (GPU process, window creation) are not Windows numbers.
- **Inspector overhead.** The tray-ready poll needs `--inspect=0` (like Playwright); start-up without
  an inspector cannot be observed with this method. Memory readings detach the inspector. The control launch has
  none: it read RSS 748 / PSS 337 MiB at +30 s (median of three snapshots; its first snapshot, 841 / 426, preceded
  the main process shedding memory) against 881 / 440 with the inspector at +20 s, so with one control run the
  inspector's overhead cannot be separated from the +20 s vs +30 s timing.
- **RAM-backed profile** (`/dev/shm`) removes disk latency from the seeded start-up; the first seeded launch was
  also slower (6.6 s vs 5.2 s for the rest), likely cold file caches.
- `ELECTRON_E2E_SKIP_BUILD=1` is set for spec runs so the global setup never rebuilds during a measurement.
- Process `type` labels in the JSON come from `--type=`: renderers forked from the zygote still show
  `zygote`; the `label` field (window name) identifies them.

## Reproduce

```bash
# once: pristine baseline checkout (node_modules symlinked, Linux host binary copied)
git -C /workspace/klipboard/wt-tauri worktree add --detach /workspace/klipboard/wt-electron-baseline 299478ebf47b5f5b49610a440d1626e43334497a
ln -s /workspace/klipboard/wt-tauri/node_modules /workspace/klipboard/wt-electron-baseline/node_modules
mkdir -p /workspace/klipboard/wt-electron-baseline/dist
cp -r /workspace/klipboard/wt-tauri/dist/native-host /workspace/klipboard/wt-electron-baseline/dist/native-host   # node scripts/build-native-host.mjs

cd /workspace/klipboard/wt-electron-baseline && export ELECTRON_BASELINE_ROOT=$PWD TZ=UTC
R=/workspace/klipboard/wt-tauri/scripts/perf/electron-runner.ts
npx tsx $R host                                          # machine + versions
flock /tmp/clipboard-heavy.lock npx tsx $R build         # metric 5 (2 builds, keeps the app measured below)
flock /tmp/clipboard-heavy.lock npx tsx $R bundle        # metric 4
flock /tmp/clipboard-heavy.lock npx tsx $R startup       # metric 1 (seeds a 10.5k-clip profile first, ~1 min)
flock /tmp/clipboard-heavy.lock npx tsx $R memory        # metric 3 (+ no-inspector control), ~8 min
for n in 1 2 3; do flock /tmp/clipboard-heavy.lock npx tsx $R spec --run $n; done   # metric 2, 3-6 min each
npx tsx /workspace/klipboard/wt-tauri/scripts/perf/summary.ts   # markdown tables from the JSON
git -C /workspace/klipboard/wt-tauri worktree remove --force /workspace/klipboard/wt-electron-baseline   # when done
```

`--smoke` (reduced seed and waits) plus `--out /tmp/x.json` exercises the harness without touching the
baseline file. After the migration `src-electron/**` no longer exists in the live tree, so the baseline commit
must stay a separate checkout: `seed-profile.ts` imports the repository from `$ELECTRON_BASELINE_ROOT`.
