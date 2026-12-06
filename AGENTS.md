# AGENTS.md

## Project rules

- Keep changes maintainable and aligned with the existing seams. Update `ARCHITECTURE.md` when a fundamental behavior, crate boundary, data flow, build entry point, or security invariant changes; it describes the current project, not a migration diary.
- Preserve the Clipboar public name and the desktop's internal `ClipBoard Manager` identity, Windows user-data/profile location, and existing profile/crypto format compatibility. Do not invent a parallel profile or silently change an on-disk or native protocol contract.
- The renderer is Preact/TypeScript; desktop behavior belongs in Rust services/platform adapters behind the typed Tauri bridge. Keep UI surfaces on their own authorized commands and document routes.
- `package.json` is the version source. For a release version change, use `npm run version:patch`, `npm run version:minor`, or `npm run version:major`; use `npm run version:sync` to synchronize browser and Tauri manifests, the Tauri Cargo package/lock, and npm lockfile. Build hooks sync the existing version but do not bump it. Do not bump for ordinary development, testing, or documentation-only work.
- Do not describe cross-compilation or source-contract tests as proof of installed Windows runtime behavior. Keep real Windows account, lock-compatibility, installer/uninstall, native input, and signing qualification distinct.

## Toolchain and resource limits

- Use Node.js `>=22.12.0`, npm `>=10`, stable Rust/Cargo, and the platform toolchains required by the selected build target.
- Keep Rust build jobs and Vitest workers at two or fewer; the Rust test driver uses `CARGO_BUILD_JOBS=2` and `vitest.config.ts` sets `maxWorkers: 2`. Desktop Playwright uses one worker. Profile fsync, KDF, and native-host processes make unconstrained parallelism resource-hostile. Do not raise worker counts or timeouts to conceal contention.
- Use the ignored `native/target` directory as the default Cargo target directory (or set `CARGO_TARGET_DIR` to a deliberate shared cache). Do not delete shared build caches during routine work.
- Vitest setup assigns each worker a temporary `CLIPBOARD_NATIVE_HOST_CONFIG_DIR`. Tests that override it must restore it and must never delete the harness-provided directory while a background runtime could still be starting. Never register a test host or write endpoint/link-secret files in a real user's native-host config directory.
- Vitest global setup builds the release native host and the `desktop-e2e-tools` `sync-interop` binary once per run; interop clients spawn that executable directly. Never reintroduce per-test `cargo run`: a cold target then spends test deadlines compiling.
- E2E desktop builds use the Rust `e2e` feature, isolated user-data/home/control paths, and a fake paste target. Do not add the feature to a release build or let E2E register the packaged native host or change real OS autostart state.

## Development and build commands

- `npm run dev`: debug SPA at `127.0.0.1:9000`; `index.html` installs the local browser API mock. This is not the production extension or desktop app.
- `npm run dev:desktop`: run the Tauri desktop app and its Vite UI. `npm run dev:desktop:ui` runs only the desktop renderer server.
- `npm run build:extension:chrome` / `npm run build:extension:firefox`: build the selected extension to `dist/bex-chrome/` / `dist/bex-firefox/`.
- `npm run build:desktop-ui`: build the Tauri renderer pages and local OCR assets to `dist/desktop-ui/`.
- `npm run build:desktop`: build the Linux native host and Tauri `.deb`.
- `npm run build:desktop:windows`: build Windows GNU host/helper sidecars, apply configured signing, and package the Tauri application for MSVC as a current-user NSIS installer. Linux cross-builds require `cargo-xwin`; Windows runtime/signing qualification requires its real Windows environment and credentials.
- `npm run typecheck` and `npm run lint`: TypeScript type-check and ESLint.

## Test commands

- `npm run test:unit`: Vitest suites under `tests/unit/`.
- Run the unit tests after each change (`npm run test:unit`), plus the affected Rust, browser, or desktop checks when a changed boundary needs them.
- `npm test`: full Vitest selection, including `tests/unit/` and `tests/windows/`.
- `npm run test:rust`: Rust tests for both `native/Cargo.toml` and `src-tauri/Cargo.toml` workspaces.
- `npm run test:security`: focused Rust security suites.
- `npm run test:e2e`: browser-extension Playwright suite under `tests/e2e/`; build the Chrome extension first. `npm run test:debug` runs the extension build, unit tests, and browser E2E flow.
- `npm run test:desktop:e2e`: real Tauri UI E2E under `tests/e2e-desktop/`, using Playwright as runner with WebdriverIO, `tauri-driver`, and WebKitWebDriver. Linux runs require Xvfb, Openbox, wmctrl and xdotool, e.g. `xvfb-run -a npm run test:desktop:e2e`. WebKitWebDriver input is synthesized inside the webview, so hover, native drag-and-drop and the native `window.confirm()` dialog use real XTEST input (`nativeHover`, `nativePointerDrag`, `nativeKey`, `clickAndConfirm` in `tests/e2e-desktop/windows.ts`). `find`/`testId`/`role`/`label`/`text` retry for 10 s like Playwright locators, so query an element only once the step that renders it has run; `expect.poll` does not retry a callback that throws, and an element can exist before its text (poll the text). A hidden window keeps its DOM: assert window state with `isOverlayVisible`, and reopen the Tooltip after actions that close it (copy, paste). Session creation waits for both the `tauri-driver` and the native WebKitWebDriver port. Openbox does not perform GDK window moves started by XTEST presses, so the Tooltip drag test checks the drag-region claim, not the move.
- `CLIPBOARD_DESKTOP_E2E_SKIP_BUILD=1` reuses complete, current artifacts. The app must have been built with `e2e,custom-protocol`; a workspace `cargo test` can replace the debug executable without those features. Keep the default rebuild after source changes or Rust workspace tests.
- `npm run test:desktop`: Rust tests plus desktop E2E. `npm run test:release`: extension debug suite plus desktop suite.
- `npm run test:windows-paste -- --adapter window-keystroke --report artifacts/paste-window-keystroke.json`: real Windows paste matrix. The direct desktop Windows smoke can be selected with `npx playwright test --config playwright.windows-paste.config.ts`; neither is a Linux runtime qualification.
- `npm run benchmark:history-search`: TypeScript search benchmark. The desktop scale/performance scenario is `npx playwright test --config playwright.desktop.config.ts tests/e2e-desktop/desktop-performance.spec.ts`.

Do not report test totals or claim checks passed unless the corresponding command was run and its result observed. See `ARCHITECTURE.md` for the crate map, profile lifecycle, platform boundaries, and current build/test entry-point summary.
