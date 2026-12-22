---
lastUpdated: 2026-11-04
---

# Contributing to Clipboar

Bug reports, fixes and features are welcome.

## Setup

Use Node.js `>=22.12.0`, npm `>=10`, and stable Rust/Cargo. On Linux, install the Tauri build dependencies used by CI, then install the Node dependencies:

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev \
  libayatana-appindicator3-dev librsvg2-dev patchelf
npm ci
```

For Linux Tauri desktop E2E, also install `webkit2gtk-driver`, Xvfb, Openbox and `wmctrl`, and install the Rust WebDriver launcher with `cargo install --locked tauri-driver`. See [README build requirements](README.md#build-from-source) for Windows MSVC and Linux `cargo-xwin` cross-build requirements.

## Test commands

Run the suites relevant to the changed code:

```bash
npm run test:security
npm run test:rust
npx vitest run
npm run build:extension:chrome && npm run test:e2e
CARGO_TARGET_DIR="$PWD/native/target" xvfb-run -a npm run test:desktop:e2e
```

- `npm run test:security` runs the Rust plaintext, invoke authorization/hostile-input, logging, native-host and desktop IPC security tests. They live under `src-tauri/crates/store/tests/`, `src-tauri/crates/services/tests/`, `src-tauri/crates/sync/tests/` and the desktop IPC module.
- `npm run test:rust` runs the `native/` and `src-tauri/` Rust workspaces. It includes process-kill crash/recovery coverage in `src-tauri/crates/store/tests/crash_process.rs` and `src-tauri/crates/sync/tests/native_host.rs`.
- `npx vitest run` selects `tests/unit/**/*.test.{ts,tsx}` and `tests/windows/**/*.test.ts` from `vitest.config.ts`; it builds the native host in global setup and caps workers at two.
- Browser E2E lives in `tests/e2e/`. Build the Chrome extension first; Playwright Chromium is required (`npx playwright install chromium`).
- Tauri desktop E2E lives in `tests/e2e-desktop/` and uses `playwright.desktop.config.ts`, Playwright, WebDriverIO, `tauri-driver` and WebKitWebDriver. On Linux run it under Xvfb as above. Its test-only `e2e` feature and loopback control harness do not register the real native host or real autostart; production builds do not enable that feature.

The real Windows paste matrix runs in an interactive Windows account because it uses the foreground application and system clipboard:

```powershell
npm run test:windows-paste -- --adapter window-keystroke --report artifacts/paste-window-keystroke.json
```

`--dry-run` exercises only simulated target state and does not qualify Windows runtime behavior. Generating an installer is separate from installing and smoke-testing it.

## Before opening a pull request

- Keep changes focused. Open an issue first for large features or architectural changes.
- Add or update tests for changed behavior, using the current suite paths above.
- If you change data flow, storage, crypto, sync or module boundaries, update [ARCHITECTURE.md](ARCHITECTURE.md).
- Do not bump the version in a pull request. Maintainers use `npm run version:patch|minor|major` for a release; `package.json` is the source of truth and `npm run version:sync` updates the extension manifest, TypeScript version, Tauri config and Cargo metadata.

## Code conventions

- TypeScript is used for the extension and renderer; Preact TSX and Vite build all UI. Rust owns the desktop runtime, profile, services, platform integration and sync. Pure cross-surface logic goes in `src/shared/`.
- Every desktop invoke/message boundary validates input. Add hostile-input cases to the Rust invoke tests under `src-tauri/crates/services/tests/` and run `npm run test:security`.
- Never log clipboard contents, passphrases or keys; the Rust security suite checks sensitive logging.
- The UI copy is Italian. Keep new strings consistent with existing wording.

## Releases

Maintainers update the package version once and push a matching `v<version>` tag. `.github/workflows/release.yml` checks that tag against `package.json`, builds Chrome and Firefox extension zips and a Windows NSIS installer, and publishes SHA-256 checksums.

The hosted workflow requires repository variables `CLIPBOARD_CHROME_EXTENSION_ID` and `CLIPBOARD_EDGE_EXTENSION_ID` plus secrets `WIN_CSC_BASE64` and `WIN_CSC_KEY_PASSWORD`. A local Windows bundle can be unsigned with `npm run build:desktop:windows`; signed local release validation uses `npm run release:desktop:windows` and requires `WIN_CSC_FILE`, `WIN_CSC_KEY_PASSWORD`, and both extension IDs. Do not assume a downloaded release is trustworthy without independently verifying its checksum and Authenticode signer.
