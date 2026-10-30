# AGENTS.md

When changing the code in fundamental ways, update the file ARCHITECTURE.md with the updated information. This file is a map of the of the entire project, it need to contain tha main flow of data, the core choise of design, the stack tech used in the project (libraries dependecies...), and the main phases of implementation, and any ohter information that you think is important enogh to be here.
When creating a new build, update the version number using `npm run version:patch` (or `version:minor` / `version:major`). This bumps `package.json` (single source of truth) and syncs it to `src-bex/manifest.json` and `src/shared/version.ts`. The `prebuild` hook syncs versions for `npm run build`; the explicit extension and Electron builders preserve the same version synchronization.

## UI and Build Commands

The UI uses Preact TSX, namespaced CSS, shared controls in `src-bex/ui/`, `--cb-*` theme tokens, Tabler icons at stroke 1.75, and local system font stacks. `src/App.tsx` switches popup/debug views through `navigate` / `useHashView` in `src/router/index.ts`; no framework router or store plugin is installed. `src/stores/clipboard.ts` exposes plain `ClipboardStore`, `createClipboardStore`, singleton `clipboardStore`, and the subscribing `useClipboardStore` hook for settings and bounded Settings slot-picker summaries, not history filtering/rendering.

- **Debug UI:** `npm run dev` starts plain Vite on port 9000. `index.html` loads `src/main.ts`, which installs `src/mock/browser-api.ts` before static app imports; production `popup.html` / `src/entries/popup.tsx` has no mock.
- **Chrome extension:** `npm run build` / `npm run build:extension` / `npm run build:extension:chrome` invokes `node scripts/build-extension.mjs chrome`; output is `dist/bex-chrome/`, with the popup at `www/index.html`.
- **Firefox extension:** `npm run build:extension:firefox`; output is `dist/bex-firefox/`, with the popup at `www/index.html`. The builder accepts `chrome`, `firefox`, `all`, or `--target <target>`.
- **Extension script contract:** background uses direct runtime messages/ports; content builds as one IIFE with `assets/content.css`. OCR and native messaging retain their existing entry/asset paths.
- **Desktop UI only:** `npm run build:desktop-ui` builds `tooltip.html`, `armory.html`, `settings.html`, and `first-run.html` into `dist/desktop-ui/`. Settings owns the `#/onboarding` view. Desktop URLs retain their identifying fragments on the matching surface filename.
- **Unpackaged Electron:** `node scripts/build-electron.mjs --skip-pkg` bundles main/preload with esbuild and copies the desktop UI into `dist/electron/UnPackaged/`. `npm run build:electron` also packages NSIS using `electron-builder.yml`.
- **Desktop renderer seam:** Desktop UI modules use only `window.clipboardDesktop`, declared in `src/types/desktop-bridge.d.ts`. Electron main/preload retain IPC, repository, native clipboard, crypto and sync authority; renderers never import Electron/filesystem/process access.
- **Type checking:** `npm run typecheck` (`tsc --noEmit -p .`).

## Testing System

### Unit Tests (Vitest)

- **Config:** `vitest.config.ts`
- **Location:** `tests/unit/`
- **Scope:** Pure shared logic (`src/shared/`), Preact pages/components/hooks, plain settings and slot-summary stores (`src/stores/`), BEX helpers, themes, and Electron logic. UI suites retain their existing `.test.ts` filenames and use `tests/unit/preact-dom.ts`; existing `.test.tsx` suites keep their names.
- **Run:** `npm run test:unit` or `npx vitest run tests/unit`
- **Full Vitest / security / crash:** `npm test` or `npx vitest run` includes `tests/security/`, `tests/windows/`, and `tests/integration/electron/` as well as unit/native-host integration tests. `test:unit` selects only `tests/unit/`; `npm run test:security` selects security alone. `npm run test:release` = `test:debug` + `test:desktop` + `test:security`.
- **Windows installer:** `npm run build:electron` runs `prebuild:electron`: Rust host `node scripts/build-native-host.mjs --target win-x64` plus `node scripts/build-win-helper.mjs`, then `scripts/build-electron.mjs` packages per-user NSIS through `electron-builder.yml` into `dist/electron/Packaged`. The standalone build script also builds both native executables before packaging. Rust GNU cross-building requires the target and MinGW, not Wine; NSIS cross-packaging still needs Wine (incl. wine32). On Windows: `npx tsx tests/windows/installer-smoke.ts --installer <setup.exe> [--previous <older setup.exe>]` verifies the installed helper signature and removal. Release inputs: `CLIPBOARD_CHROME_EXTENSION_ID`, `CLIPBOARD_EDGE_EXTENSION_ID`, `WIN_CSC_FILE`/`WIN_CSC_KEY_PASSWORD`; signature preflight needs Windows SDK `signtool.exe` and OpenSSL on PATH.
- **First run in dev/E2E:** `CLIPBOARD_DESKTOP_ONBOARDING=1` (installed builds always run it); E2E legacy-migration fixture home: `CLIPBOARD_DESKTOP_E2E_HOME`
- **Windows paste matrix:** `tests/windows/` — pure logic and a dry run are part of the unit run; on Windows run `npx tsx tests/windows/paste-matrix.ts --adapter window-keystroke --report artifacts/paste-window-keystroke.json` (plan Task 15)
- **Windows helper startup:** `npx tsx tests/windows/helper-startup-bench.ts --iterations 30 [--helper <exe>] [--mode paste|clipboard|both]` reports p50/p95 ready latency and post-ready working-set RSS (tasklist, KiB precision, not peak). Run in a real Windows account; compare cold-login and warm reports separately. `CLIPBOARD_WIN_HELPER` overrides the dev `dist/win-helper/` or packaged `resources/win-helper/` path; a missing helper is unavailable/copy-only, never a startup exception.
- **Isolation:** `tests/setup/isolate-native-host.ts` (Vitest setup) points `CLIPBOARD_NATIVE_HOST_CONFIG_DIR` at a per-worker temp dir; tests restore it, never delete it; `~/.clipboard-manager/native-host/` must stay empty
- **Integration:** `tests/integration/native-host/` (Rust native host + unchanged desktop sync over real sockets/files) runs in the full Vitest suite; run alone with `npx vitest run tests/integration/native-host`. Vitest global setup builds the Rust executable once.
- **Watch:** `npm run test:watch`
- **Total:** 2112 tests across 170 files in a full `npx vitest run --maxWorkers=2`, covering unit, security, Windows assets/matrix, crash and native-host integration; the Windows registry smoke case skips on non-Windows platforms.
- **Rust toolchain:** stable rustup/Cargo plus `rustup target add x86_64-pc-windows-gnu` and MinGW-w64 (`x86_64-w64-mingw32-gcc`) for the Linux compile-only Windows qualification. Add `$HOME/.cargo/bin` to `PATH`; `CARGO_TARGET_DIR` may be an absolute shared cache (default ignored `native/target`). `npm run build:native-host` builds the release development host; `npm run build:native-host:windows` publishes the GNU Windows host. `npm run build:win-helper` stages the helper in `dist/win-helper/`, defaulting to MSVC on Windows (Visual Studio C++ Build Tools/SDK and `x86_64-pc-windows-msvc` rustup target) and GNU on Linux. `WIN_HELPER_TARGET` or `--target` overrides that choice; explicit Linux→MSVC builds require `cargo install cargo-xwin` and its SDK/license prerequisites. Prefer signed MSVC helper releases. Host version comes from `package.json` through `build.rs`.
- **Rust gates:** `cargo test --workspace --manifest-path native/Cargo.toml` (46 portable tests, including 14 helper mode/protocol/DROPFILES/DPAPI-framing tests); `cargo clippy --all-targets --manifest-path native/Cargo.toml -- -D warnings`; `cargo clippy --target x86_64-pc-windows-gnu --manifest-path native/Cargo.toml -p clipboard-win-helper -- -D warnings`; `cargo build --release --target x86_64-pc-windows-gnu --manifest-path native/Cargo.toml -p clipboard-win-helper`. Native Win32 startup, parent-death/EOF, focus/UIPI/mixed-DPI caret behavior, file-drop ownership, CurrentUser DPAPI compatibility and installed signing/uninstall qualification still require a real Windows account.
- **Worker budget:** Vitest caps file workers at two. These suites combine fsync, KDF, crash children, and real native-host processes; unconstrained concurrency exhausts memory and can starve worker startup on 4-core/8 GiB development machines. Do not hide that contention by increasing production request deadlines or test timeouts.

### E2E Browser Tests (Playwright)

- **Config:** `playwright.config.ts`
- **Location:** `tests/e2e/`
- **Scope:** Extension popup UI, content script injection, tooltip behavior, console error scanning
- **Requires:** Built extension in `dist/bex-chrome/` (run `npm run build:extension:chrome` first).
- **Run:** `npm run test:e2e` or `npx playwright test`
- **Visible debug:** `npm run test:e2e:headed` or `npx playwright test --headed`
- **Note:** Extension tests require headed Chrome in this Chromium setup, but the default launcher starts it minimized/off-screen so it should not steal focus. Use `--headed` for a visible browser window. Experimental headless can be tried with `PLAYWRIGHT_HEADLESS=1`, but extension service workers may not start.
- **Total:** 63 tests

### E2E Desktop Tests (Playwright + Electron)

- **Config:** `playwright.electron.config.ts`
- **Location:** `tests/e2e-electron/`
- **Scope:** Built Electron app (`dist/electron/UnPackaged`) with the E2E harness (`CLIPBOARD_DESKTOP_E2E=1`, isolated userData, fake Windows paste target)
- **Run:** `npx playwright test --config playwright.electron.config.ts` (global setup rebuilds stale or incomplete output with `node scripts/build-electron.mjs --skip-pkg`; `ELECTRON_E2E_SKIP_BUILD=1` reuses an existing build).
- **Total:** 50 tests
- **Note:** long suites: run detached with output to a log file instead of blocking on the shell timeout.

### AI Agent Debugging

- **Script:** `scripts/debug-extension.ts` — all-in-one build + unit + e2e runner
- **Run:** `npm run test:debug` or `npx tsx scripts/debug-extension.ts`

### Test File Map

Page/component suites below exercise Preact TSX without renaming their `.test.ts` files. `tests/unit/preact-dom.ts` supplies DOM rendering, event and settling helpers; stores use isolated `createClipboardStore()` instances.

| Test File                                                       | Tests                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------ |
| `tests/unit/shared/category-engine.test.ts`                     | Content type classification (text/link/image/code)                 |
| `tests/unit/shared/code-detector.test.ts`                       | Programming language detection                                     |
| `tests/unit/shared/color-detector.test.ts`                      | Whole-value CSS color normalization, HEX/RGB/HSL syntax, ranges, alpha and unsafe-input rejection |
| `tests/unit/shared/data-contracts.test.ts`                      | Stored data normalization and default settings                     |
| `tests/unit/shared/feature-contracts.test.ts`                   | OCR/files/source-app/tag bounds, settings split/cards, ignored apps and private search metadata |
| `tests/unit/shared/ocr-queue.test.ts`                          | New-image OCR: serial/bounded queue, deleted/locked/disabled skips, whitespace/cap, metadata-only writes, idle release and stop |
| `tests/unit/bex/ocr-recognizer.test.ts`                        | Offscreen cancellation while opening never sends private image bytes and releases the document |
| `tests/unit/bex/ocr-offscreen.test.ts`                         | Failed engine initialization clears its cache, respects retry backoff and keeps local asset URLs |
| `tests/unit/electron/ocr-recognizer.test.ts`                   | Active/idle worker crashes, permanent listeners, retry backoff, cancellation and stale replies |
| `tests/unit/electron/ocr-worker.test.ts`                       | Desktop failed initialization recovery/backoff and engine termination |
| `tests/e2e/ocr-capture.spec.ts`                               | Generated image capture: local MV3 engine/models load offline, OCR text appears, recognized word search, no remote requests |
| `tests/unit/shared/crypto-envelope.test.ts`                     | Authenticated repository envelope encoding and validation          |
| `tests/unit/shared/history-engine.test.ts`                      | History mutation, sorting, and retention helpers                   |
| `tests/unit/shared/history-view.test.ts`                        | Filtered/searchable history views, empty built-in tab hiding with custom tabs retained, normalized app selectors and any-file format matching |
| `tests/unit/shared/history-query.test.ts`                       | Bounded query contracts and normalized app/file-format selectors |
| `tests/unit/bex/history-query-service.test.ts`                  | Query facets and app/file-format filtering across file entries |
| `tests/unit/bex/tooltip-history-query-hook.test.tsx`             | Query refresh for app/format changes and bounded page state |
| `tests/unit/bex/history-background-messages.test.ts`            | Browser query boundary rejects hostile app/format selectors |
| `tests/unit/electron/ipc-validation.test.ts`                    | Desktop request/response bounds including sourceApp in Tooltip query pages, Armory summaries and snippet responses, app/format selectors, and file availability |
| `tests/unit/electron/desktop-history-repository.test.ts`        | Transactional history features, image-file thumbnail storage and exact file payloads |
| `tests/unit/shared/source-context.test.ts`                      | Safe source metadata normalization                                 |
| `tests/unit/shared/browser-shortcut-settings.test.ts`           | Browser shortcut settings                                          |
| `tests/unit/shared/manifest-shortcuts.test.ts`                  | Manifest shortcuts validation                                      |
| `tests/unit/shared/quick-paste.test.ts`                         | Quick Paste N: assigned precedence, empty/stale slots, capture recency ignoring pins, short history |
| `tests/unit/bex/quick-paste-commands.test.ts`                   | Exact numbered browser commands, selected payload only, empty slots and missing payload no-op |
| `tests/unit/shared/native-protocol.test.ts`                     | Native frame parser, versioned message validation, plaintext guard |
| `tests/unit/bex/native-host-bridge.test.ts`                     | Native bridge handshake, capped backoff, reply correlation         |
| `tests/unit/native-host/protocol.test.ts`                       | Rust executable framing/HELLO, relay/reissue privacy, timeouts, chunks and encrypted guards |
| `native/host/tests/parity.rs`                                  | TypeScript fixture parity: framing/validation, chunks, HMAC, mailbox bytes/names/crypto, quota/locks and JS JSON encoding |
| `native/dpapi/src/lib.rs`                                      | Unsupported platforms fail closed; Windows-only CurrentUser round trip and entropy binding |
| `native/win-helper/tests/protocol.rs`, `native/win-helper/src/{mode,write_files,dpapi_io}.rs` | Helper request validation, exact response fields/hex/null caret, input/output caps, Unicode DROPFILES and DPAPI argument/base64 framing |
| `tests/windows/build-win-helper.test.ts`                       | Native helper toolchain selection, staged binary and fail-closed build errors |
| `tests/windows/release-preflight.test.ts`                      | Required host/helper resources, current installer, all executable signatures and configured PFX signer leaves |
| `tests/windows/helper-startup-bench.test.ts`                    | Startup benchmark percentiles and localized tasklist working-set parsing |
| `tests/unit/electron/win-helper-path.test.ts`                   | Environment override, dev/packaged resolution, missing/non-file helper |
| `tests/unit/electron/desktop-endpoint.test.ts`                  | DPAPI helper mode/base64 I/O, missing/blocked/broken-pipe failures and non-Windows secret copies |
| `tests/unit/electron/app-runtime.test.ts`                       | Runtime lifecycle/IPC plus focused dismissal with/without a lease, restore on explicit reopen and no blur hand-back |
| `tests/unit/electron/native-host-registration.test.ts`          | Host registration ids, per-browser plan, HELLO probe, probe-gated legacy replacement |
| `tests/unit/electron/first-run.test.ts`                         | First-run profile creation (encrypted + recovery key, plain), onboarding state |
| `tests/unit/electron/profile-migration.test.ts`                 | Legacy history import once, timestamped backup, failures keep the file |
| `tests/e2e-electron/onboarding.spec.ts`                         | First run: explicit profile choice, recovery key, onboarding, postponed pairing, legacy import, no visible setup window after restart |
| `tests/e2e-electron/passphrase.spec.ts`                         | Passphrase paths on the real app: inline validation, recovery retype/copy, Unicode secrets, plain profile enabling encryption later, forgotten passphrase reset, rotation, Tooltip forgot link |
| `tests/unit/shared/passphrase-policy.test.ts`                   | Passphrase policy 8–1024 code points, whitespace-only, untrimmed secrets, recovery key normalization |
| `tests/unit/electron/encryption-migration.test.ts`              | Plain → encrypted migration: data/Undo/settings kept, no plaintext left, journal rollback/finish, pairing revocation |
| `tests/unit/pages/first-run.test.ts`                            | First-run page validation states, busy create, recovery copy/save |
| `tests/unit/components/passphrase-fields.test.ts`               | Inline passphrase issues, mismatch, show/hide, maxlength |
| `tests/unit/components/recovery-key-actions.test.ts`            | Recovery key copy feedback and .txt download |
| `tests/unit/components/desktop-security.test.ts`                | Settings security: two-step enable, forgotten passphrase reset, rotation, error mapping |
| `tests/unit/components/setup-controls.test.ts`                  | Setup stepper semantics and accelerator keycap labels |
| `tests/e2e-electron/desktop-coverage.spec.ts`                   | Settings round trips: category rules, density, Armory placement, recovery unlock, date filter |
| `tests/unit/pages/desktop-theme.test.ts`                       | Desktop Preact theme loading and settings invalidation across Settings, onboarding and first run |
| `tests/unit/pages/desktop-settings-loading.test.ts`            | Primary controls independent of crypto/sync/diagnostics and thumbnails; stale load/search and lock guards |
| `tests/unit/electron/desktop-armory-coverage.test.tsx`          | Desktop Armory app-icon client wiring, badges, visible-card and validated image-file thumbnails/availability, sync failure feedback |
| `tests/unit/pages/desktop-settings-slots.test.ts`               | Settings slot picker previews per type, no raw image data |
| `tests/security/log-audit.test.ts`                              | No secrets in console/stdout/stderr; reviewed static console call sites |
| `tests/unit/electron/mailbox.test.ts`                           | Offline mailbox writer (plain/sealed, quota) and clock-ordered drain |
| `tests/unit/electron/desktop-sync-service.test.ts`              | Authenticated local link, push/pull, deadlines, locked queueing    |
| `tests/integration/native-host/offline-sync.test.ts`            | Rust executable: plain/sealed offline mailbox, apply-once at startup and authenticated live relay |
| `tests/unit/shared/key-handoff.test.ts`                         | Authenticated ECDH handoff: relay cannot decrypt, replay, tamper, expiry, profile |
| `tests/unit/electron/pairing-service.test.ts`                   | Desktop pairing codes, approval, revocation, locked profile, restart |
| `tests/unit/bex/key-session.test.ts`                            | Browser pairing confirmation, session key lifetime, revocation     |
| `tests/unit/shared/sync-merge.test.ts`                          | Deterministic merge: metadata fixture, every delivery order, replacement/undo/OCR/snippet resolution, desktop differential |
| `tests/unit/shared/sync-body-crypto.test.ts`                    | Browser sync-body encryption interchangeable with the desktop codec |
| `tests/unit/shared/clip-identity.test.ts`                       | Cross-surface content ids, rekey, slot races and exact file-path whitespace identity regression |
| `tests/windows/paste-matrix.test.ts`                            | Windows paste matrix: case validation, expansion, gate, dry-run orchestration |
| `tests/security/plaintext-scan.test.ts`                         | Encrypted artifacts: zero plaintext sentinels, no fingerprint oracle from disk |
| `tests/security/ipc-boundary.test.ts`                           | Every IPC channel rejects hostile/unauthorized inputs; history-referenced app icons in Tooltip/Armory, Settings-only picker/ignored-app icons, file availability and Tooltip-only preview resize |
| `tests/integration/electron/crash-recovery.test.ts`             | SIGKILL at 19 commit/drain/rotation/ack points (incl. encrypted mailbox): valid generation, at-most-once |
| `tests/e2e-electron/desktop-performance.spec.ts`                | P95 gates at 10,000 texts + 500 images: Tooltip/Armory open, query, bounded cards |
| `tests/e2e-electron/desktop-crash.spec.ts`                      | SIGKILL of the real Electron app mid-capture: valid restart, no duplicates |
| `tests/unit/bex/browser-sync.test.ts`                           | Browser replica/outbox: bootstrap, local/remote convergence, restart, encrypted, OCR/tag registers, replacement + Undo, file/source-app fields |
| `tests/unit/components/desktop-pairing-card.test.ts`            | Popup "App desktop" pairing card states and messages               |
| `tests/unit/pages/desktop-settings-pairing.test.ts`             | Desktop Settings "Browser associati" section                       |
| `tests/unit/electron/profile-crypto.test.ts`                    | Crypto profile creation, unlock, rotation, and manifest bootstrap  |
| `tests/unit/electron/desktop-history-repository-crypto.test.ts` | Encrypted repository lifecycle, lock, mailbox, saved link previews, and at-rest privacy |
| `tests/unit/components/shortcut-recorder.test.ts`               | Shortcut recorder labels, focus move, Escape exit, error alert     |
| `tests/unit/bex/history-panel-behavior.test.tsx`                | Shared outcomes, compact/OCR preview, focus highlight, filters/action boundaries, Space overlay, focus return and edit/shared Undo |
| `tests/unit/bex/preview-overlay.test.tsx`                       | Original payload editing, text-only transforms/tags, singular labels/source favicon, shadow modal portal cleanup, committed receipt across lock, discard confirmation, numbered code and focus trap |
| `tests/unit/bex/preview-helpers.test.ts`                        | Unicode text transforms, bounded image dimensions/pixels, resize presets/aspect math, decoded byte sizes, MIME and safe code token rendering |
| `tests/unit/bex/image-preview.test.tsx`                        | Image/sidebar order, OCR, locked aspect inputs, invalid resize and oversized conversion blocked before canvas allocation |
| `tests/unit/bex/derived-image.test.ts`                          | Raster-only derived-image base64 grammar, dedicated 16 MiB cap and exact IPC request fields |
| `tests/e2e/preview-overlay.spec.ts`                            | Space dialog, text edit/save/shared Undo, snippet tag persistence, Escape focus return and resize creating a selected new image without replacing the original |
| `tests/unit/bex/ui-controls.test.tsx`                           | Shared Select/SegmentedControl: keyboard, typeahead, placement, Escape scoped to the menu, ARIA |
| `tests/unit/bex/history-panel-port.test.ts`                     | Popup invalidations, unsubscribe and reconnect after service-worker disconnect |
| `tests/unit/bex/input-icon-position.test.ts`                    | Tooltip input icon positioning                                     |
| `tests/unit/bex/tooltip-item-list.test.tsx`                     | Shared virtualized rows/cards, icon density radios, link preview URL exclusion, file metadata/previews/missing state, source-app icons and app/format filters, summary-only mounting, synchronous complete-summary drag MIME, truncated drag cancellation/retry and native-image gesture lifetime |
| `tests/unit/shared/visible-range.test.ts`                       | Cumulative row offsets and visible range for mixed row heights     |
| `tests/unit/shared/history-grid.test.ts` | 340px card column boundary, 176px row pitch/visible range and 2D keyboard movement without horizontal wrapping |
| `tests/unit/shared/history-drag.test.ts` | Exact text/code/link drag MIME data and cheap already-available raster image eligibility |
| `tests/unit/bex/history-multiselect.test.tsx` | Selection insertion order, reselect append, select-all order and delete reset |
| `tests/e2e/cards-multipaste.spec.ts` | Real Tooltip cards, 2D navigation, order numbers, separator-joined multi-paste into a field, popup two-column card height and one-row bulk bar |
| `tests/unit/shared/multi-paste.test.ts` | Separator joining, image exclusion, ordered asynchronous original-payload resolution and missing payload failure |
| `tests/unit/electron/multi-paste-validation.test.ts` | Ordered ID bulk paste/copy request bounds, separators, exact fields and NUL rejection |
| `tests/unit/electron/image-drag-service.test.ts` | Original image export, private temp permissions, native completion/cancellation/failure cleanup, startup sweep and quit drain |
| `tests/unit/bex/thumbnail-service.test.ts`                      | Browser thumbnails: 640x480 bounds, WebP then PNG, half-size retry, cooldown |
| `tests/unit/bex/tooltip-targeting.test.ts`                      | Tooltip input targeting across document roots                      |
| `tests/unit/bex/snippet-expansion.test.ts`                     | Snippet token boundaries, field replacement, password/IME/disabled exclusions, matched trigger suppression and async Space |
| `tests/unit/bex/tooltip-useKeyboardNav.test.ts`                 | Preact tooltip keyboard hook (stato, navigazione, Enter)           |
| `tests/unit/bex/tooltip-surface-client.test.tsx`                | Shared HistoryPanel behavior over BEX and Electron SurfaceClients  |
| `tests/unit/shared/history-date.test.ts`                        | Italian relative/absolute date labels, compact vs detailed, refresh boundaries |
| `tests/unit/shared/quick-armory.test.ts`                        | Armory sessions: modes, category lanes (order, exclusive/custom, per-lane limit) |
| `tests/unit/bex/quick-armory-carousel.test.tsx`                 | Armory ring offsets, directional moves, lanes, pointer, client caches/pending thumbnails and file preview/metadata/count/missing-state parity |
| `tests/unit/shared/link-preview.test.ts`                        | Link preview eligibility (private/IPv6/credentials/ports), sensitive URLs, linear metadata scan, page-hint sanitizing and page/host matching |
| `tests/unit/shared/image-dimensions.test.ts`                    | PNG/JPEG/GIF/WebP/ICO header dimensions before decoding            |
| `tests/unit/bex/link-preview-service.test.ts`                   | Browser link previews: saved-first, copy-time page capture (setting-independent), opt-in network gate, read waits for capture, caps, caches |
| `tests/unit/bex/link-preview-client.test.ts`                    | BEX surface client link preview requests                           |
| `tests/unit/electron/link-preview-service.test.ts`              | Desktop link previews: saved-first, persist and reuse, opt-in gate, DNS check, PNG/JPEG only, purge on opt-out/lock |
| `tests/unit/electron/link-preview-ipc.test.ts`                  | `history:get-link-preview` validation and per-surface allow-list   |
| `tests/unit/pages/desktop-settings-shared-preferences.test.ts`  | Desktop Settings date format, detail date, Armory size, link previews and shared OCR toggle persistence |
| `tests/unit/components/theme-picker.test.ts`                   | Controlled palette radios, keyboard navigation, disabled state and focus restoration after pending saves |
| `tests/unit/pages/settings-page-quick-armory.test.ts`           | Browser Settings slots, shared OCR toggle persistence/local copy, snippet triggers, Armory controls and native slider commit ordering |
| `tests/unit/components/category-rule-editor.test.ts`            | Category rule editor copy and validation                           |
| `tests/unit/components/settings-select.test.ts`                 | Settings select keyboard/search/descriptions/selection, portaled-menu modal focus, and nonmodal introductory focus |
| `tests/unit/components/settings-segmented.test.ts`              | Settings segmented control: radio semantics, arrow keys, helper line |
| `tests/unit/electron/electron-surface-client.test.ts`           | Electron SurfaceClient narrowing and subscription cleanup          |
| `tests/unit/electron/app-icon-service.test.ts`                  | Desktop source-app icons: history-referenced executables, Windows path fallback, bounded raster, LRU cache cleared on lock |
| `tests/unit/electron/source-app.test.ts`                        | Bounded source-app outcomes, failure/timeout, ignored executable normalization and self-process exclusion |
| `tests/unit/electron/windows-clipboard-reader.test.ts`          | Helper mode/owner-pid, snapshot/sequence framing, ready handshake/separate deadlines, missing-helper failure and redacted outcome counters |
| `tests/unit/electron/clipboard-watcher.test.ts`                 | Warm baseline, source-app metadata bound to clipboard revision, and redacted lookup outcome counters |
| `tests/unit/electron/file-capture.test.ts`                      | Unicode single/multiple DROPFILES paths, malformed formats, capped text previews, image/other formats and read failures |
| `tests/unit/electron/file-paste.test.ts`                        | Exact native file-list staging, path fallback, missing-file copy-only and guarded restoration of the previous clipboard |
| `tests/unit/electron/file-clipboard.test.ts`                    | Unicode/spaced references, all-files availability, helper JSON/stdin and unavailable/failed/broken-pipe writes |
| `tests/unit/components/desktop-ignored-apps.test.ts`             | Ignored executable names/paths/icons, removal, picker normalization, duplicates/cancellation and save failures |
| `tests/unit/electron/history-export.test.ts`                    | Desktop history import keeps OCR/files/source app/snippet tag, skips clips breaking the shared contract |
| `tests/unit/electron/paste-runtime-fallbacks.test.ts`           | Desktop copy-only fallbacks, foreground shortcut without overlays, modifier-timeout injection rejection, payload resolution, dismissal focus hand-back |
| `tests/unit/electron/tooltip-window.test.ts`                    | Desktop Tooltip placement, blur/pin, per-display bounds and preview grow/exact restore |
| `tests/unit/electron/desktop-tooltip-feedback.test.tsx`        | Desktop target/warm-up feedback, live density, pin/copy outcomes and Escape ready at layout commit with unmount cleanup |
| `tests/unit/electron/thumbnail-generator.test.ts`               | Desktop image and image-file thumbnails: bounds, byte cap, item-keyed file previews, never original bytes |
| `tests/unit/electron/windows-key-store.test.ts`                 | DPAPI (safeStorage) key store purpose binding and fail-closed      |
| `tests/unit/electron/overlay-toggle.test.ts`                    | Quick double press cancels a pending opening; later presses while it is pending are ignored |
| `tests/unit/electron/armory-window.test.ts`                     | Desktop Armory placement, fallback, blur hide                      |
| `tests/unit/electron/desktop-armory-shell.test.tsx`             | Desktop Armory: navigation never confirms, refresh selection       |
| `tests/unit/electron/tray-controller.test.ts`                   | Tray menu by state, refresh ordering                               |
| `tests/unit/electron/global-shortcuts.test.ts`                  | Atomic core apply/rollback, independent quick bindings, startup conflict isolation, quick edits never release core |
| `tests/unit/electron/windows-keystroke-adapter.test.ts`        | Native worker protocol/lifecycle, missing-helper fallback, 500 ms capture wait, retained 120 s hung-startup bound, readiness events and duration diagnostics |
| `tests/unit/components/desktop-shortcut-controls.test.ts`     | Collapsed quick-paste rows, defaults, isolated unavailable-row copy, recorder focus/save/disabled behavior |
| `tests/unit/pages/desktop-settings-shortcuts.test.ts`          | Core and quick shortcut persistence, reload, conflict reporting and pending-save behavior |
| `tests/unit/electron/diagnostics-service.test.ts`               | Allowlist redaction including source-app outcome counts, redacted export, event ring |
| `tests/unit/stores/clipboard.test.ts`                           | Plain ClipboardStore settings persistence/rollback, stale settings acknowledgments, bounded Settings summaries, Quick Slot mutations and stale-response guards |
| `tests/unit/themes/theme.test.ts`                               | Theme definitions and application                                  |
| `tests/unit/themes/contrast.test.ts`                            | WCAG contrast guard per theme (text, muted, on-primary/danger, focus ring), motion-token helper |
| `tests/e2e/popup-structure.spec.ts`                             | Popup loads, tabs, search bar, custom tabs                         |
| `tests/e2e/popup-a11y.spec.ts`                                  | Popup ARIA semantics, theme contrast, search text visibility       |
| `tests/e2e/popup-settings.spec.ts`                              | Settings page, Quick Clips mode, theme switch, toggles             |
| `tests/e2e/popup-actions.spec.ts`                               | Delete with undo snackbar and restore                              |
| `tests/e2e/popup-console.spec.ts`                               | Zero console errors in popup page                                  |
| `tests/e2e/popup-layout-shift.spec.ts`                          | Popup layout-shift budget                                          |
| `tests/e2e/popup-large-history.spec.ts`                         | Large-history tab switch and scroll responsiveness                 |
| `tests/e2e/content-script-injection.spec.ts`                    | Shadow host isolation, copy interception, source context           |
| `tests/e2e/content-script-tooltip.spec.ts`                      | Tooltip on input focus, input icon placement, listener leak        |
| `tests/e2e/snippet-expansion.spec.ts`                          | Tagged clip expansion in a real fixture input and contenteditable |
| `tests/e2e/content-script-console.spec.ts`                      | Zero console errors from content script                            |
| `tests/e2e/content-script-armory.spec.ts`                       | Quick Armory shadow host and tooltip hide                          |
| `tests/e2e/service-worker-console.spec.ts`                      | Zero uncaught errors in service worker                             |
| `tests/e2e/native-host-relay.spec.ts`                           | Real Chromium extension completes HELLO with the bundled host      |
| `tests/e2e/tooltip-navigation.spec.ts`                          | Keyboard selection, highlight only with list focus, outside click, tab order, Tooltip drag into textarea and popup synchronous original drag data |
| `tests/e2e/link-preview-capture.spec.ts`                        | Saved link previews from page context (copy and clipboard poll), persistence across reload, deletion, opt-in action |
| `tests/e2e/tooltip-paste.spec.ts`                               | ArrowDown+Enter paste, pending-open guard, popup paste target fallback and real outcome, search+type |
| `tests/e2e/image-paste.spec.ts`                                 | Images pasted as files into accepting pages, contenteditable `<img>`, popup image paste and non-image fields |
| `tests/e2e/tooltip-tabs.spec.ts`                                | Many custom tabs navigation, live category rule removal            |
| `tests/e2e/tooltip-search-performance.spec.ts`                  | Tooltip search final result and originals off host page            |
| `tests/e2e/armory-navigation.spec.ts`                           | Carousel, HUD anchoring, assigned/mixed mode, Escape               |
| `tests/e2e/armory-paste.spec.ts`                                | Confirm into target, copy fallback, disconnected target            |
| `tests/e2e/armory-reactivity.spec.ts`                           | Deleted selection refresh, live slot updates across surfaces       |
| `tests/e2e-electron/desktop-tooltip.spec.ts`                    | Desktop Tooltip parity: target, drawer, search, paste, locked state, visible warm-up notice, original drag data/blur protection and native image IPC |
| `tests/e2e-electron/desktop-paste-warmup.spec.ts`               | Shortcut opens Tooltip/Armory at once while the paste helper starts: spinner, Enter copies without injecting, ready-next-open, connected on reopen |
| `tests/e2e-electron/desktop-files.spec.ts`                      | Real file/source app, File/format/app filters, exact copy fallback, availability/deletion and missing-copy feedback |
| `tests/e2e-electron/desktop-quick-armory.spec.ts`               | Desktop Armory: placement, no-clipboard navigation, retention, hand-off, Escape hands focus back to the target |
| `tests/e2e-electron/desktop-settings.spec.ts`                   | Tray-first start, tray pause/lock/quit across restart, Settings round-trip, shortcut conflicts, slots, clear+Undo, diagnostics, lock |
| `tests/e2e-electron/desktop-scale.spec.ts`                      | Bounded Tooltip/Armory DOM with 10,000 texts and 500 images        |
| `tests/e2e-electron/browser-desktop-link.spec.ts`              | Extension ↔ native host ↔ Electron live link, offline fallback, pairing + key handoff, lock/revoke |
| `tests/e2e-electron/browser-desktop-sync.spec.ts`              | Extension ↔ Electron history sync: live both ways, offline mailbox once, encrypted |

---

## Guidelines

- Run the unit tests after every change (`npm run test:unit`, or `npm run test:debug` for build + unit + e2e)
