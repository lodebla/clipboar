# Changelog

All notable changes to this project are documented here. Versions follow [Semantic Versioning](https://semver.org/).

## Unreleased

### Upgrade note

- **The Windows executable is now `clipboar.exe`** (it was `ClipBoard Manager.exe`, the same name as the Electron app's). The product name, install folder `%LOCALAPPDATA%\ClipBoard Manager`, shortcuts, the `ClipBoard Manager` Run value, the profile and the browser host are unchanged. The installer stops and replaces the old executable on upgrade. Antivirus, firewall or other rules bound to the old file name must be created again for `clipboar.exe`.
- Why: uninstalling the old Electron app (0.11.2) ran `taskkill /IM "ClipBoard Manager.exe"` and so also killed the running Tauri app (CI run 47648243642). That no longer happens. The Electron uninstaller still deletes the `ClipBoard Manager` Run value and the browser-host registration whoever owns them; the next start of the app writes both again.
- Added the `windows-electron-upgrade` CI job: Electron 0.11.2 installed with data, the Tauri app installed beside it and started on the Electron profile, autostart, and both uninstall orders (plain or encrypted profile × Electron closed or running during the install).

### Added

- Added the Tauri v2/Rust desktop runtime as the production desktop shell, replacing Electron while retaining the shared Preact/Vite renderer.
- Added production-TypeScript golden fixture generators, bidirectional profile and key-handoff interoperability tests, native-host relay integration, and matched history/query/capture benchmarks.
- Added the `windows-app-roundtrip` CI job: on a clean Windows runner the installed app records text copied in Notepad, pastes a Tooltip-chosen item (non-ASCII, emoji, line break) into Notepad and an Edge textarea and an image into Edge, answers its global shortcuts to real key input, and opens its tray menu; all input is real (`SendInput`). Added the `windows-desktop-e2e` job: the desktop E2E specs and the paste matrix (Notepad, Chrome, Edge, Firefox) on Windows.
- Added a same-machine Tauri vs Electron performance comparison (`docs/perf/tauri-vs-electron.md`). On Linux, Tauri is about 9× smaller on disk and runs queries 3–7× faster. It starts slower, uses more idle PSS (+28%), and has a higher p95 when opening overlays.
- Added the `windows-first-start` CI job: it installs the unsigned installer on a clean Windows runner, completes the first run, waits for the ready signal, fails if the app starts a shell or script host, scans with Microsoft Defender, records sizes, cold/warm start-up and idle memory, and uninstalls silently.
- Added the `windows-standard-user` CI job. A local user outside Administrators installs the app per user, starts it twice and uninstalls it, all without elevation. The job checks that user's process tokens, Defender real-time protection, and that no write lands outside the user's profile and HKCU. It also checks that the single-instance window is never shown.

### Changed

- Optimized the Rust desktop store without changing persisted bytes or durability: validated retention caching, shared/incremental search documents, streamed and overlapped generation writes, and cached trigram top-k queries reduce the matched 10,500-item profile's capture median to 376.82 ms and warm query median to 0.335 ms (TypeScript: 3,933.72 ms and 13.073 ms). The README records each measured stage.

- Complete the 0.13.0 cutover while preserving the `ClipBoard Manager` identity and existing profile path and format. Windows profile ownership blocks concurrent legacy-runtime access, but real Windows runtime qualification remains pending; Linux has no released legacy shared-profile support.

- On Windows the app writes the browser-host registration through the Windows registry API inside the process instead of running `reg.exe` at every start; the `windows-first-start` CI job now allows an app launch to start only WebView2 and, on the first start, its own native host.

- The Windows installer no longer ships `win-helper\clipboard-win-helper.exe`: since the Tauri cutover the app links the helper's Rust library and never started the executable. Its build script, start-up benchmark and the crate's binary target are gone.

### Fixed

- Windows: choosing an item in the Tooltip or Quick Armory pasted nothing (`permission-denied` / `target.reactivation-failed`, the item only copied). Reactivating the target checked the foreground window right after `SetForegroundWindow`, before Windows had finished activating the other app's window; it now waits up to 300 ms for the activation to settle.
- Windows: when a paste did not go through after the Tooltip or Quick Armory had hidden (target closed, foreground refused, keystroke rejected), the message was set in the hidden panel and the user saw nothing. The app now shows it as a Windows notification, e.g. «Incolla non consentito: la clip è negli appunti, incolla con Ctrl+V.»; a quick paste that does not go through is notified too. The `windows-app-roundtrip` job checks it (step 1e) with a target closed before Enter.
- Preserve foreign browser and autostart registrations when uninstalling Tauri; remove only registrations and login entries owned by the Tauri installation.
- Recheck the profile lock generation after decrypting and deserializing records and both mailbox formats, so a concurrent lock cannot return stale plaintext.
- Bound each desktop-link connection to four admitted requests and four queued output frames, backpressuring requests and closing stalled broadcast consumers.
- Batch desktop sync pulls by serialized response bytes, preserving operation order and returning `RESPONSE_TOO_LARGE` for an operation that cannot fit alone.
- `scripts/perf/tauri-measure.ts` ran into a top-level-await transform error under `tsx` and never measured anything. It now runs its measurements from `main()`.
- Hold the native host's shared mailbox admission lock across locked-push quota checks and durable publication, using the same lock order as encryption migration.
- Retire a completed mailbox drain before waking receipt waiters, so an immediate retry starts fresh instead of reusing the previous drain result.
- Preserve payloads and thumbnails staged and then deleted or cleared within one transaction, so the resulting undo tombstones can restore them.
- Close live sync sessions before enabling profile encryption and republish the encrypted endpoint before reporting success, so pre-migration plain sessions and unpaired browsers cannot keep syncing.
- Keep pairing approval, revocation and identity changes uncommitted in memory until `pairing.json` is published, so a failed revocation is retried instead of reappearing after restart.
- Removed the obsolete Electron release preflight; the Tauri Windows preflight now verifies every embedded Authenticode signer against the configured PFX.
- Enabling encryption now also cancels the active pairing code and rejects pending requests issued in plain mode; if the old sync service cannot stop, the migration is skipped and sync resumes in the unchanged mode.
- A desktop start that fails before publication withdraws an endpoint descriptor advertising another profile or mode, so the native host can never queue plaintext mailbox records for an encrypted profile. A same-mode descriptor stays for sealed offline delivery.
- Treat only a missing `pairing.json` as an empty pairing state; other read failures fail closed instead of letting a later save overwrite the desktop identity and pairings.
- Shutdown closes the sync component for good: a mode change or unlock finishing later no longer republishes the endpoint against a closing store.
- On Linux, the first Tooltip opening now receives keyboard focus: an explicit focus request re-enables GTK accept-focus (tao only restores it after the first draw), so Escape hands focus back to the captured target.
- The desktop Tooltip shadow host now fills its window; the shared `all: initial !important` reset had collapsed it to a zero-size box that hit-testing reported over the whole Tooltip.
- Clearing history, resetting settings and revoking a browser in desktop Settings now wait for the user's answer. `tauri-plugin-dialog` turns `window.confirm()` into an async native dialog, so the old synchronous check read the pending answer as consent and ran the action at once; the Settings capability now also grants that dialog (`dialog:allow-message`), which it previously denied.
- The Tauri desktop E2E suite, never green since the cutover, now passes all 51 tests: it drives hover, native drag-and-drop and the native confirmation dialog with real XTEST input (`xdotool`), waits for asynchronously rendered controls like Playwright locators, reopens the Tooltip after actions that close it, and creates the WebDriver session only once both `tauri-driver` and WebKitWebDriver listen. The Tooltip drag test checks that the title claims the drag; the window-manager move is not reproducible under Xvfb.

## [0.12.1] - 2026-10-29

### Changed

- Replaced Vue, Quasar, and Pinia with Preact pages, shared accessible controls, plain state modules, and explicit Vite entries across the extension and desktop renderer.
- Added independent Chrome/Firefox extension builds with generated manifests and preserved local OCR assets.
- Replaced the desktop mode builder with a multi-page Vite renderer, esbuild main/preload bundles, and `electron-builder.yml`, retaining the Rust host/helper build hooks, resources, and signing configuration.
- Ported component, page, and settings-store tests to Preact DOM tests without removing behavioral cases.

### Fixed

- Kept newer local Settings edits when browser storage acknowledges an earlier save, preserving continuous slider and keyboard adjustments.
- Corrected native slider commit ordering so browser Settings persists the current value rather than the previous step.
- Preserve numeric desktop Settings drafts until native change or blur instead of saving each keystroke.
- Reset searchable selects to their default results whenever they reopen.
- Focus non-modal introductory dialogs on open and restore the opener on close without trapping focus.

## [0.12.0] - 2026-10-29

### Changed

- Replaced the Windows paste, clipboard-reader, file-list writer and desktop-link DPAPI bridges with the standalone Rust `clipboard-win-helper`, sharing the native host's CurrentUser DPAPI implementation.
- Packaged and signed the helper with the Windows app, added fail-closed release/installer checks and a real-Windows ready-latency/RSS benchmark, and retained copy-only behavior when the helper is missing or blocked.
- Return focus from a dismissed, focused overlay even without a captured target by minimizing before hiding and restoring only on explicit reopen; blur dismissal does not steal focus.

## [0.11.3] - 2026-10-28

### Changed

- Replaced the JavaScript native messaging host with a standalone Rust executable, preserving browser/desktop protocol and offline mailbox compatibility.
- Build the Windows host with the GNU Rust target and use raw CurrentUser DPAPI without starting PowerShell in the host.

### Fixed

- Bound Windows native-host pipe writes to 15 seconds, canceling stalled I/O before dropping the desktop connection so relay reconnect and offline mailbox work can resume.
- Reject excessive JSON nesting with a protocol validation error instead of overflowing the native-host stack, for both direct frames and reassembled transfers.

## [0.11.2] - 2026-10-26

First public open-source release.

### Added

- Browser extension (Chrome/Edge/Firefox) with popup history, input Tooltip, Quick Armory, Quick Paste 1–9, `::tag` snippets, offline OCR and link previews.
- Windows desktop app with a tray, global shortcuts, native paste into the focused app, file and source-app capture, and an optional encrypted profile with a recovery key.
- Browser ↔ desktop pairing and sync through a native messaging host, with an offline mailbox.
- MIT license, contribution and security guides, CI and release workflows.
