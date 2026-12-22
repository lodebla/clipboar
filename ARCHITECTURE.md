# Clipboar Architecture

This is the current project map: Clipboar is a browser clipboard-history extension plus a Rust/Tauri desktop application. The public product name is **Clipboar**; the desktop product identity, Windows user-data directory, installer identity, and compatible profile remain **ClipBoard Manager**. The desktop renderer is Preact/TypeScript; Rust owns desktop data, policy, native services, and lifecycle. The only WASM runtime shipped for application behavior is Tesseract OCR, not shared business logic.

## Surfaces and source layout

| Path | Responsibility |
| --- | --- |
| `src/` | Preact/TypeScript UI, shared contracts and logic, desktop bridge, settings store, themes, and renderer entries. |
| `src-bex/` | Browser-extension background authority, storage repositories, content script, browser clients, and extension-specific adapters. |
| `src-bex/history-panel/` | Shared Preact history UI and preview actions used by popup, browser Tooltip, and desktop Tooltip. |
| `src-bex/quick-armory/` | Shared Quick Armory UI and browser controller; desktop supplies its own client and native-window wrapper. |
| `src/desktop-bridge/` and `src/desktop/` | Typed Tauri invoke/event adapter and desktop surface clients; renderers do not access filesystem or native APIs directly. |
| `src-tauri/` | Tauri v2 application, fixed windows, command authorization, OS adapters, runtime lifecycle, and the desktop Rust workspace. |
| `native/` | Separate Rust workspace for the native messaging host, Windows helper, and CurrentUser DPAPI wrapper. |
| `tests/e2e/` | Browser-extension Playwright tests. |
| `tests/e2e-desktop/` | Real Tauri UI E2E harness and performance scenario. |
| `tests/integration/desktop/`, `tests/integration/native-host/`, `tests/windows/` | Native desktop, host-protocol, packaging, and Windows qualification suites. |
| `scripts/` | Explicit extension/native/desktop builds, version synchronization, E2E support, and benchmarks. |

### Renderer documents

- `index.html` → `src/main.ts` is the local Vite debug SPA. Its first import installs `src/mock/browser-api.ts`, backed by `localStorage`; it is not a production extension or desktop entry.
- `popup.html` → `src/entries/popup.tsx` is the production browser popup. The extension builder emits it as `www/index.html`.
- `tooltip.html`, `armory.html`, `settings.html`, and `first-run.html` are separate desktop renderer documents built into `dist/desktop-ui/`; their hashes identify the initial view. Settings also hosts `#/onboarding`.
- `ocr.html` is a hidden desktop OCR worker page, not a user-facing surface. The desktop multipage Vite build includes it and its local OCR assets.

Vite shares the Preact renderer configuration. The extension build packages its chosen Chrome or Firefox manifest, service-worker flavor, and content-script bundle. The desktop build targets WebView2/Chromium on Windows and WebKitGTK on Linux. Renderer code uses the local `navigate`/`useHashView` switch and a plain subscribable `ClipboardStore`; there is no framework router or store plugin.

## Rust crate boundaries

`src-tauri/Cargo.toml` is a workspace containing the Tauri application and `src-tauri/crates/*`. Its dependency direction is intentionally layered:

| Crate | Boundary and dependencies |
| --- | --- |
| `desktop-contracts` | Platform-independent DTOs, validation, ports, IPC/surface contracts, sync operations, and errors. It uses the host's compatibility JSON codec for JavaScript-compatible UTF-16 strings and wire data. |
| `desktop-crypto` | Profile crypto, record envelopes, passphrase/recovery wrapping, Windows key-store port, sync-body crypto, clip identity, and authenticated key handoff. Depends on contracts and the host codec. |
| `desktop-store` | `FileHistoryStore`, profile layout, transaction/recovery, query/index, and mailbox persistence. Depends on contracts and crypto; it does not depend on Tauri. |
| `desktop-sync` | Authenticated local endpoint/link, browser pairing, native-host protocol delivery, and offline sync coordination. Depends on contracts, crypto, store, native DPAPI, and host protocol support. |
| `desktop-platform` | Clipboard, paste, target capture, drag, thumbnails/images, link previews, app icons, and platform key-store adapters. Depends on contracts and native libraries, not on the profile store or concrete desktop crypto service. |
| `desktop-services` | Tauri-free application behavior and composition: history/capture, settings, onboarding, crypto, pairing, sync, paste, shortcuts, overlays, tray, OCR queue, diagnostics, and migration. It composes contracts, crypto, store, sync, and platform behind ports/controllers. |
| `desktop-e2e-tools` | Optional, non-published profile seeding and Rust interop tools; it is enabled through the app's `e2e` feature only for test harness builds. |
| `clipboard-desktop` | Thin Tauri shell: fixed windows, tray, shortcuts, OS dialogs, command/event adapters, native drag integration, and application startup/shutdown. It composes services and native adapters. |

The separate `native/Cargo.toml` workspace has three members:

- `native/host` builds `clipboard-manager-host`, the standalone browser native-messaging relay. The same library supplies the lossless JSON/protocol compatibility codec to desktop crates.
- `native/dpapi` wraps raw Windows CurrentUser DPAPI for link-secret/key protection.
- `native/win-helper` provides portable request/encoding logic and Windows clipboard, paste, file-drop, and DPAPI operations as a Rust library, which the desktop platform crate links. It builds no executable and the Windows package ships none; the stdin request loop of the Electron-era `clipboard-win-helper.exe` (`mode`, `runtime`) is still library code that the desktop does not call.

Windows production packaging builds the Tauri application for MSVC and the native-host sidecar for GNU. The sidecar has its own entry point and is not an alternate application shell.

Compatibility includes a small embedded QuickJS dependency through `rquickjs`: `desktop-contracts::validation` uses ECMAScript `RegExp` semantics, and `desktop-store::query` uses JavaScript `Date` semantics for local-day boundaries. These thread-local contexts expose built-ins only, without module loaders or OS/network bindings. QuickJS is linked as native C code into the Rust application; there is no Node desktop runtime or business-logic WASM bundle. On the Windows MSVC cross-build, its C11 compiler switches require cargo-xwin's `clang-cl` driver.

## Desktop composition and lifecycle

`src-tauri/src/lib.rs` installs Tauri plugins and command handlers, creates the shared window registry and app state, and starts `runtime::launch` away from the UI thread. `start_application` resolves user-data paths, acquires the Windows profile guard before profile creation/access, registers the packaged browser host where applicable, completes first run if required, and composes `DesktopRuntime` with concrete Tauri/platform ports. On Windows the host registration reads and writes its `HKCU` keys in process through the Win32 registry API (`windows-registry`, behind `RegistryPort`), as do the uninstall clean-up and the run-at-login setting: start-up starts no helper program, only the bundled host for its HELLO probe when a registration must be written.

`desktop-services::runtime::DesktopRuntime::start` opens the compatible profile, builds one shared store/event hub, then composes crypto, history, settings, capture/watcher, paste, overlays, shortcuts, tray, OCR, previews, pairing, sync, and migration. It publishes the validated dispatcher before starting the watcher, shortcuts, overlays, and tray. A completed first-run profile with incomplete Phase B onboarding opens Settings after runtime publication. Normal startup is tray-first; no user-facing window is required merely to keep capture and sync services alive.

Exit requests are deferred while the runtime drains. Shutdown stops migration/sync, tray, overlays, shortcuts and watcher; drains paste and native drag work; stops OCR and clears transient caches; closes the store last; then releases the Windows ownership guard and permits final process exit. Store mutations and close/open operations are serialized so no new work can outlive repository teardown.

### First run and onboarding

The default user-data root is `%APPDATA%\\ClipBoard Manager` on Windows, `~/Library/Application Support/ClipBoard Manager` on macOS, and `$XDG_CONFIG_HOME/ClipBoard Manager` (only when absolute) or `~/.config/ClipBoard Manager` on Linux. The durable history profile is `<user-data>/profile`; E2E builds may override user data and home through their test-only environment.

Installed builds enable first run when `profile/manifest.json` is absent. Development and E2E opt in with `CLIPBOARD_DESKTOP_ONBOARDING=1`. Phase A uses `first-run.html#/first-run` and the setup dispatcher to collect an explicit plain/encrypted choice; encrypted creation shows a generated recovery key and requires confirmation. Rust creates the profile through the same store/crypto primitives and writes `onboarding.json`. Closing/cancelling setup without durable creation exits rather than silently starting an empty profile.

Once creation completes, the setup dispatcher/window is removed, the regular profile runtime is composed and its dispatcher is published. If the profile's Phase B state is incomplete, the Settings window opens on `settings.html#/onboarding`; onboarding records progress under the user-data root and can be resumed from Settings. This state is written only for profiles created through Phase A, so an existing profile without onboarding metadata is not interrupted.

## Profile format, crypto, and durability

Rust's `desktop-store` is the current writer for the existing TypeScript desktop profile format; the `clipboard-manager-host` JSON codec preserves JavaScript string/number semantics at disk and native-protocol boundaries. The profile root remains `<user-data>/profile`, with `manifest.json`, `CURRENT`, immutable `generations/`, clip/thumbnail/link-preview objects, derived search data, transaction journals, mailbox namespaces, and recovery evidence. The current desktop app identity and profile path are compatibility constraints, not a new data root.

`desktop-crypto` owns authenticated AES-GCM records and profile key lifecycle. Passphrase/recovery wrapping is performed in Rust; on Windows the `LegacySafeStorageKeyStore` reads the existing Chromium/OSCrypt key material from the same user-data root and uses CurrentUser DPAPI through the `KeyStore` port. Opening an existing key store does not initialize or rewrite a missing/corrupt key; only explicit new-profile creation may initialize an absent key. Encrypted profile data stays unavailable while locked; the separately protected mailbox/link material is the narrow exception needed for sync while the profile is locked.

A store mutation writes its journal and operation/object/metadata/search records, flushes prerequisite files and directory links, publishes the generation's `COMMITTED` marker, then atomically publishes `CURRENT`. `CURRENT` is the visibility switch; cleanup and retention after publication are best effort. Recovery follows explicit generation evidence rather than selecting an arbitrary directory. Crypto migration uses manifest publication as its own cutover boundary. These filesystem and JSON contracts are why the Rust store is not a new-format replacement.

## Browser, desktop, and sync data flows

### Browser extension

`src-bex/manifest.json` declares the extension. The background service worker in `src-bex/background.ts` is the sole authority for browser history and Quick Slot storage: it composes `BrowserHistoryRepository`, `BrowserQuickSlotRepository`, query scheduling, thumbnails, OCR, link previews, pairing, and sync. Popup/content-script UIs send typed runtime messages or use scoped runtime ports; they do not access `chrome.storage.local` directly.

The content script captures clipboard/page context, owns the browser Tooltip frame and input integration, and mounts the shared Preact `HistoryPanel` inside its Shadow DOM. Quick Armory has a separate Shadow DOM host and controller. The popup and both overlays share history UI, but their `SurfaceClient` and `HistoryActions` adapters own platform-specific payload retrieval and paste/copy/open behavior.

### Desktop UI and capture

The desktop renderer calls only `window.clipboardDesktop` through the typed bridge in `src/desktop-bridge/`. The bridge validates and encodes a fixed request as JSON text, invokes the matching Tauri command, decodes the JSON-text reply, and validates events. Desktop `SurfaceClient` narrows that API for Tooltip/Armory history views; Settings, setup, pairing, crypto, and diagnostics use their own typed methods.

Native clipboard capture flows from `desktop-platform` clipboard observation into `desktop-services::CaptureService`, then into the shared `FileHistoryStore`. Commits publish invalidation events with metadata/IDs rather than plaintext payloads. Paste actions resolve the requested item in Rust and use a fresh, source-specific target lease; Windows has the native target adapter, while unsupported production platforms use the copy-only adapter. The renderer does not choose a process, file path, native target, or arbitrary IPC channel. A paste hides its Tooltip or Quick Armory before it reactivates the target, so the renderer's message for an outcome that is not a paste would land in a hidden window: `desktop-services::paste::PasteNotices` raises it through `SystemShell::notify` whenever the source panel is not on screen (also for quick paste), a WinRT toast under the bundle identifier on Windows.

### Native messaging, pairing, and offline mailbox

The extension connects to the registered `com.lorenzo.clipboard_manager` native host. The host validates the versioned, framed native-message protocol and relays authenticated requests to the desktop's per-profile local endpoint (named pipe on Windows, Unix socket on Unix). The desktop publishes endpoint metadata and a link secret in the native-host config directory; the link authenticates before accepting sync requests. The browser and desktop pair explicitly; an authenticated key handoff gives the paired browser the key material needed to sync an encrypted profile without exposing that key to the relay.

Sync is an operation stream with profile/actor identity, revision vectors, and hybrid logical clocks; replay is idempotent and merge is deterministic by register/clock. Browser outbox operations are acknowledged only after delivery. When the desktop is unavailable, the host writes immutable incoming mailbox records under the profile using the profile's quota/admission rules. Plain-profile records use the plain operation format; encrypted-profile records are sealed to the desktop mailbox public key so the host can store but not read them. The desktop drains/applies queued operations on startup or unlock and then acknowledges/removes them. The repository and host use the same compatibility JSON encoding for operation bytes and quota accounting.

`SyncComponent` (`desktop-services`) owns the live sync service behind one async gate. Enabling encryption runs inside that gate: stop the plain service and its sessions, cancel the plain-mode pairing code, reject pending requests, revoke every pairing, migrate, then restart in the resulting mode, so the encrypted endpoint is published before success is reported. A start that fails before publication withdraws a descriptor advertising another profile or mode; a same-mode descriptor stays for sealed offline delivery. Shutdown closes the component for good. Pairing state (`pairing.json`) is committed to memory only after it is durably written, and only a missing file reads as empty.

## IPC authority and navigation

Desktop windows have fixed labels and documents: Tooltip (`tooltip.html#/tooltip`), Armory (`armory.html#/armory`), Settings (`settings.html#/desktop-settings`), first-run (`first-run.html#/first-run`), and hidden OCR (`ocr.html`). The window factory registers each identity before creation, creates it hidden, denies `window.open`, and pins navigation to that window's own local app document. Hash/query changes within the document are allowed; another document, remote origin, scheme, redirect, or unregistered window is not.

Authorization is layered: Tauri capabilities grant only local origins and only the commands required by each window; the Rust authorizer requires a currently registered label and its registered document; then the dispatcher applies channel/surface rules and strict request/reply validation. The caller surface comes from the window registry, never from renderer input. Renderer modules do not receive a generic invoke escape hatch, filesystem APIs, or Node/native globals. The private OCR completion command is authorized only for the hidden OCR window. Beyond its channels, Settings is granted `dialog:allow-message` only: `tauri-plugin-dialog` replaces `window.confirm()` with an async native dialog, so destructive Settings actions go through `confirmAction` (`src/desktop-bridge/confirm.ts`), which awaits the answer.

## Bounded history, previews, and OCR

History views query revisioned, bounded pages of catalog summaries (default 30, hard limit 100); original clip content is fetched only for explicit preview/edit/export/copy/paste operations. Search, filters, selection and virtualized rows belong to the shared history panel hooks, not `ClipboardStore`. The store holds settings and bounded Settings slot-picker snapshots. Queries shorter than four normalized code points are exact-only; longer queries use the persisted/rebuilt trigram search index with stable ranking. Payloads, thumbnails and link previews are separate ID-addressed reads.

Desktop window suggestions are off by default. When enabled, the native paste path remembers up to 64 single-clip injections in memory. It [scores repeated choices](docs/features/window-suggestions.md#score-per-clip) by destination application, window, previous paste and recency. An injection records a choice, not proof that the target accepted it. The model never reads clipboard contents or window titles. It has no network or sync path and clears on lock, shutdown or opt-out.

Visible overlays receive at most eight suggested clip IDs with the captured target. The renderer promotes matching unpinned entries within the first unfiltered history page or the chronological Quick Armory ring. It never rewrites the catalog, search order, category lanes, numbered shortcuts or assigned and mixed layouts.

Thumbnails and saved link previews are derived data, not sync payloads. Link previews are requested by clip ID; browser page hints can supply local copy-time metadata, while outbound network fetching is opt-in and bounded. The shared UI can display local link tiles and saved previews without contacting the linked site.

New image captures enter the shared bounded OCR queue only when OCR is enabled. The queue retains clip IDs and reads image payloads only when work runs; results update OCR metadata without recapturing or changing the original clip identity. The extension uses its private MV3 offscreen document (or Firefox's hidden background iframe). Desktop uses the fixed hidden `ocr.html` webview and Rust broker. Both use the checked-in Tesseract worker, external-WASM core, and `ita`/`eng` models from `src-bex/assets/ocr`; `scripts/vite-ocr-assets.ts` serves those exact local assets during Vite development and emits them under `dist/desktop-ui/ocr/` for packaging. No OCR engine/model is downloaded at runtime. No other business logic is compiled to WASM.

## Windows ownership, packaging, and qualification

On Windows, before profile access, migration, or first-run creation, Tauri opens `<user-data>/lockfile` with Chromium's legacy `CreateFile` sharing contract (`GENERIC_WRITE`, `FILE_SHARE_READ`, `CREATE_ALWAYS`, `FILE_FLAG_DELETE_ON_CLOSE`). The file handle remains alive through runtime shutdown and store close. This is the compatibility guard for the shared Windows profile. The code deliberately does not substitute an app-specific mutex. No legacy Linux shared-profile installer is supported; do not run an old Chromium-based desktop build against an active Linux Tauri profile.

The Windows-only lock tests exercise the contract in both process-start orders with an independent test child that uses Chromium-compatible flags. They do **not** launch an installed legacy desktop binary and do not establish installed-runtime exclusion against it. Treat source-contract compatibility and runtime qualification as separate evidence; runtime qualification needs a real Windows account and the actual legacy/current installs.

The Windows Tauri configuration packages a current-user NSIS installer and the native host resource. The pre-uninstall hook runs the installed app's `--cleanup-owned-registration` command; cleanup removes a browser registration/manifest only when that manifest's JSON `path` resolves to this installation's host. A cleanup failure stops uninstall rather than risking another install's registration. The hook preserves a foreign `ClipBoard Manager` Run command across Tauri's generated Run-key removal. Uninstall leaves the user profile untouched.

The Windows build script targets the Tauri app at `x86_64-pc-windows-msvc`, while building/signing the native host for GNU before Tauri packages NSIS. The Linux desktop script builds the Linux host and a `.deb`. Cross-buildability is not Windows runtime evidence. This worktree has no real Windows account qualification or signing-secret verification; native runtime behavior, actual legacy-app exclusion, installer/uninstall behavior, and release signing remain Windows release gates.

## Build, test, and performance entry points

`package.json` is the version source. `npm run version:sync` updates the browser manifest, `src/shared/version.ts`, Tauri config, the Tauri Cargo package/lock, and the npm lockfile. Use `npm run version:patch`, `version:minor`, or `version:major` for a release version change; ordinary development builds only synchronize the current version. The current version is `0.13.0`.

| Command | Purpose |
| --- | --- |
| `npm run dev` | Debug SPA at `127.0.0.1:9000`, with browser API mock. |
| `npm run dev:desktop` | Tauri desktop development app; Tauri starts the desktop Vite UI server. |
| `npm run dev:desktop:ui` | Desktop renderer Vite server only, on `127.0.0.1:9000`. |
| `npm run build:extension:chrome` / `npm run build:extension:firefox` | Build one browser extension under `dist/bex-chrome/` or `dist/bex-firefox/`. |
| `npm run generate:icons` | Regenerate the desktop, tray, Windows installer and extension icons from `src/assets/clipboar.svg`. The renderer uses the same SVG directly. |
| `npm run build:desktop-ui` | Build the desktop multipage renderer and OCR assets into `dist/desktop-ui/`. |
| `npm run build:desktop` | Build the Linux native host, then Tauri's Linux `.deb`. |
| `npm run build:desktop:windows` | Build the native host, sign it when configured, then build the MSVC Tauri NSIS installer. Non-Windows builds use `cargo-xwin`. |
| `npm run release:desktop:windows` | Windows release preflight and installer build; requires configured extension IDs and signing inputs. |
| `npm run test:unit` / `npm test` | Vitest unit-only selection / full Vitest selection (`tests/unit/` and `tests/windows/`). |
| `npm run test:rust` / `npm run test:security` | Rust suites for both Cargo workspaces / focused Rust security suites. |
| `npm run test:e2e` | Browser extension Playwright suite; build the Chrome extension first. |
| `npm run test:desktop:e2e` | Tauri UI E2E via Playwright, WebdriverIO, `tauri-driver`, and WebKitWebDriver. Linux needs Xvfb, Openbox, wmctrl and xdotool (for example `xvfb-run -a npm run test:desktop:e2e`); hover, native drag-and-drop and the native confirmation dialog use real XTEST input. The Tooltip window move itself is not exercised: Openbox ignores GDK moves started by XTEST presses. |
| `npm run test:desktop` / `npm run test:release` | Rust + desktop E2E / extension debug suite + desktop suite. |
| `node tests/windows/app-roundtrip/roundtrip.mjs <phase>` | CI `windows-app-roundtrip` job only (disposable runner): the installed app records a Notepad copy, pastes a Tooltip-chosen text into Notepad and Edge and an image into Edge, opens Tooltip/Quick Armory from their global shortcuts and its tray menu, and notifies a paste into a closed target with a toast. Input is real `SendInput` from a pwsh agent (`win32-agent.ps1`, `Win32Native.cs`); results are read back through WM_GETTEXT, DevTools and the Windows notification history. |
| `tests/windows/desktop-e2e/*` | CI `windows-desktop-e2e` job: desktop E2E specs de-elevated (`gsudo --integrity Medium`, because WebView2 ≥150 ignores msedgedriver's DevTools switch in elevated apps) with an msedgedriver matching the WebView2 runtime, then the paste matrix on Notepad, Chrome, Edge and Firefox; `report.mjs` tabulates both. |
| `npm run test:windows-paste -- --adapter window-keystroke --report artifacts/paste-window-keystroke.json` | Run the Windows paste matrix and write a report; real target/app checks require Windows. |
| `tests/windows/first-start-smoke.ps1 -Phase <phase>` | CI `windows-first-start` and `windows-standard-user` jobs only (disposable runner): silent install, first run, ready signal, process-creation audit, Defender scans, cold/warm start-up and idle memory, silent uninstall; the second job runs install, starts and uninstall as a local standard user and audits that user's writes. |
| `tests/windows/electron-upgrade.ps1 -Phase <phase>` | CI `windows-electron-upgrade` job only (disposable runner): Electron 0.11.2 installed with data, Tauri installed beside it, Tauri first start on the Electron profile, autostart, both uninstall orders. |
| `npm run benchmark:history-search` | Run the TypeScript search-engine benchmark. |
| `npx playwright test --config playwright.desktop.config.ts tests/e2e-desktop/desktop-performance.spec.ts` | Run the real desktop scale scenario (10,000 text clips and 500 image clips); the suite records its measurements under the configured test artifact directory. |

The desktop Playwright config uses one worker; Vitest and Rust build scripts cap workers/jobs at two because filesystem sync, KDF, and native processes are resource-intensive. The runtime treats the app as packaged only when `!tauri::is_dev() && !cfg!(feature = "e2e")`. The E2E harness uses isolated profile/control paths and does not register the bundled native host or change real OS autostart state; production packages omit the `e2e` feature and retain their packaged-runtime behavior. Set `CLIPBOARD_DESKTOP_E2E_RELEASE=1` to build and exercise the optimized test binary for desktop performance measurements; the default harness uses the debug binary.

`CLIPBOARD_DESKTOP_E2E_SKIP_BUILD=1` explicitly reuses complete artifacts. It does not establish source freshness or feature compatibility: the binary must have been built with `e2e,custom-protocol`, and workspace Rust tests can replace the debug executable without those features. The default setup rebuilds every runtime input.

### Historical test material (not production inputs)

`scripts/rust-fixtures/` contains pinned legacy-source fixtures used to preserve host/protocol interoperability. `scripts/perf/electron-*` is an external historical comparison oracle. Neither is a current desktop build/runtime dependency; the application source and its executable entry points are the Rust/Tauri and Preact/Vite paths listed above.
