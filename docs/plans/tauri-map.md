# Tauri + Preact/Vite migration map

**Scope:** read-only inventory of the current tree. `src-electron/` contains 22,969 source lines when counting TS/TSX/CJS/CSS/declaration files and excluding JSON config, icon binaries, and `renderer/tsconfig.json`. Counts below are file line totals, grouped by directory. “Rust” means native authority/process behavior to port or mirror; pure TypeScript can stay in a webview only where moving that behavior does not weaken the backend trust boundary.

## Summary

- Electron is a substantial native backend, not just a window shell: `runtime/app-runtime.ts` composes the app; the repository is 4,756 lines and owns durable history, transactions, encryption migration, and search; clipboard capture, paste, profile crypto, sync, link preview, tray, setup, and IPC are separate modules. These platform-facing responsibilities are the Rust/Tauri work.
- The desktop view layer is already partly Preact: Electron routes `#/tooltip` and `#/armory` mount Preact wrappers that reuse `src-bex/history-panel/HistoryPanel` and `src-bex/quick-armory/App`. Desktop Settings, first-run/setup, and onboarding are still Vue/Quasar. The browser extension popup and its Settings route are also Vue/Quasar, while extension Tooltip/Armory are Preact.
- The frozen desktop IPC is 58 renderer→main request/reply channels, 2 setup-only request/reply channels, and 7 main→renderer events. `ipc/validate.ts` is shared by preload and main and validates requests, replies, and events. `runtime/app-runtime.ts` has per-surface authorization allowlists; preserve this least-privilege seam in Tauri commands/events.
- There are **four distinct BrowserWindow roles**, not five: Tooltip, Armory, Settings, and one Phase-A profile setup window. “First-run” and “setup” are the same window/route (`#/first-run`). Phase-B onboarding (`#/onboarding`) is rendered inside Settings, not a separate window.
- Electron's repository directly uses `src-bex/history-query-service.ts`, `history-search-engine.ts`, and `history-search-trigram.ts`; port their query/index semantics (especially `trigram-v2`) if Rust remains repository/query authority. The BEX UI modules are separately reusable in Preact.
- Quasar/Vue is wired through a Quasar app-vite config and hash router for SPA, BEX, and Electron modes. BEX manifest/background/content-script source is in `src-bex/` and is built by Quasar BEX. The target needs explicit Vite entries/manifest handling plus a Tauri bridge, not just a renderer framework swap.

## 1. `src-electron/` module directories

| Directory (source LOC) | Purpose and migration disposition | Node / Electron APIs used | Internal dependency edges (`A → B` means A imports B) |
|---|---|---|---|
| root files (871) | `electron-main.ts` composition entry, `electron-preload.ts` isolated renderer bridge, global-shortcut manager, environment/type flags. Main/preload are cut over to Rust/Tauri; the shortcut manager's port-driven core is reusable. `electron-flag.d.ts` is Quasar-specific. | `electron-main`: Electron `app`, `BrowserWindow`, `clipboard`, `nativeTheme`, `safeStorage`; Node `os.homedir`, `process`, `Buffer`. Preload: `contextBridge`, `ipcRenderer`, `process.platform`. | `electron-main.ts → runtime, crypto, install, sync, testing`; `electron-preload.ts → ipc/channels, ipc/validate`; `global-shortcuts.ts → src/shared/quick-paste`. |
| `app-icons/` (121) | Looks up/caches icons for executable paths; native lookup and `NativeImage` encoding belong in Rust, cache policy is ordinary logic. | `node:path` (`win32`); app icon lookup and image operations are injected ports (`app.getFileIcon` in production). | `runtime → app-icons`; no other Electron module imported. |
| `clipboard/` (1,151) | Clipboard polling/capture, source-app metadata, Windows file-drop parsing and preview, file availability/CF_HDROP writing, thumbnail generation, keyed fingerprint and write suppression. Native watcher/clipboard/filesystem/PowerShell adapter → Rust; parsing, source classification, suppression and fingerprint policy are portable. | `node:crypto`, `node:fs/promises`, `node:path`, `node:child_process` (`spawn`/`execFile` for Windows helpers), `Buffer`; Electron clipboard/image behavior is passed through ports by runtime. Windows reader calls PowerShell/Win32 via a child process. | `runtime → clipboard/*`; `clipboard-watcher.ts → clipboard-capture, file-capture, source-app, windows-clipboard-reader, write-suppression, repository/types`; `windows-clipboard-reader.ts → source-app`; `thumbnail-generator.ts → repository/types`. `paste-runtime-composition.ts → clipboard/source-app, clipboard/write-suppression`. |
| `crypto/` (1,763) | Profile encryption/decryption, pairing/key handoff, Windows key-store abstraction. Crypto/persistence/key lifecycle are Rust-authoritative; pure policy and wire formats can remain shared in TS for UI but must be checked in Rust. | `node:crypto`, `node:util`, `node:fs/promises`, `node:path`; `safeStorage` is abstracted by `SafeStoragePort` and injected from Electron (DPAPI on Windows). | `runtime, repository, install, sync → crypto`; `pairing-service.ts → repository/atomic-file, crypto/windows-key-store`; `profile-crypto.ts → crypto/windows-key-store` and shared crypto/sync contracts. |
| `diagnostics/` (159) | Allowlist/redaction and bounded diagnostic snapshot/export logic. Redaction rules are portable; gathering runtime state and export/file actions move to Rust. | No direct Node/Electron imports; input/state are injected. | `runtime → diagnostics`; diagnostics has no internal module dependency. |
| `drag/` (111) | Safely creates private temporary image files and starts native image drag; file ownership and OS drag must move to Rust. | `node:fs/promises`, `node:path`; image conversion and `webContents.startDrag` are injected from Electron runtime. | `runtime → drag`; `drag → src/shared/history-repository` types and payload contracts. |
| `install/` (833) | First-run profile creation/state, legacy migration, native messaging host registration, and Phase-A setup window. Filesystem/registry/process and window/IPC orchestration move to Rust; profile-choice and recovery-key UI stays in webview. | `node:crypto`, `node:fs`, `node:fs/promises`, `node:path`, `node:child_process` (`reg.exe`, host probes); setup window uses Electron `ipcMain`, `BrowserWindow`, `IpcMainInvokeEvent`. | `electron-main → install/first-run, install/profile-setup-window, install/native-host-registration`; `runtime → install/first-run, install/profile-migration`; setup window → `crypto/windows-key-store`, `ipc/channels`, `ipc/validate`, `install/first-run`; first-run → crypto, repository, atomic-file. |
| `ipc/` (2,289) | Frozen names, 58 channel bindings/controller types, and pure request/reply/event validation. Keep contract semantics and fail-closed validation; replace Electron transport/registration with Tauri commands/events and Rust-side serde validation. | `register-handlers.ts`: Electron `ipcMain` and `IpcMainInvokeEvent`. `validate.ts` is deliberately Node/Electron-free. | `electron-preload.ts, install/profile-setup-window.ts, runtime/app-runtime.ts → ipc/channels, ipc/validate`; `register-handlers.ts → ipc/channels, ipc/validate, shared controller contracts`. |
| `link-preview/` (666) | SSRF/privacy-safe preview fetch and persisted-preview validation/limits. URL/IP policy is reusable; network fetch, DNS resolution, image resizing/encoding and persistent cache belong in Rust if main remains authority. | `node:buffer`; network fetch and DNS function are supplied/used by runtime (`node:dns` in `runtime/app-runtime.ts`); image decode/resize is an injected native-image port. | `runtime → link-preview/link-preview-service`; `repository/desktop-history-repository.ts → link-preview/saved-link-preview`; link-preview modules → `src/shared/link-preview`, `src/shared/image-dimensions`. |
| `ocr/` (128) | Tesseract Node worker entry, lifecycle and resource lookup. Desktop worker/thread and asset path currently depend on Node/Electron; either port OCR to Rust or reuse Tesseract.js in the webview. Extension OCR already has its own BEX/offscreen path. | `node:worker_threads`, `node:path`, `node:fs.existsSync`, Electron `app.isPackaged`, `app.getAppPath`, `process.resourcesPath`; `tesseract.js`. | `runtime → ocr/recognizer`; recognizer → worker entry files. |
| `paste/` (1,977, including adapters) | Target capture/lease and overlay state, validated copy/paste transaction/restore, multi-paste, diagnostics, Windows keyboard injection. Transaction policy is portable in principle; clipboard snapshots, foreground target, keystroke injection and focus restoration must be Rust/native. | `node:crypto`, `node:child_process.spawn`, `node:string_decoder`, `Buffer`; Windows PowerShell/Win32 APIs in the keystroke adapter. `paste-target-adapter.ts` is only a port contract. | `runtime → paste/*`; `paste-runtime-composition.ts → clipboard/source-app, clipboard/write-suppression, paste/overlay-lease-coordinator, paste/paste-transaction-service, paste/adapters`; overlay coordinator and transaction service → paste adapter contracts/shared contracts; `testing/e2e-target-adapter.ts → paste/adapters`. |
| `renderer/` (2,125) | Preact Tooltip shell, Quick Armory entry/client adapters, Quick Settings Drawer, styles and entrypoints. Reuse these Preact surfaces in Tauri webviews; replace `window.clipboardDesktop` client with the Tauri command/event adapter. | Browser DOM/Preact and `window.clipboardDesktop`; no direct Node/Electron import in renderer files. | `src/pages/DesktopTooltipPage.vue → renderer/tooltip-entry.tsx`; `src/pages/DesktopArmoryPage.vue → renderer/armory-entry.tsx`; renderer → `src-bex/history-panel`, `src-bex/quick-armory`, `src-bex/ui`, shared contracts/theme, renderer clients. |
| `repository/` (5,540) | Largest native module: file-backed history, atomic transactions/journals/recovery, encryption migration, manifest/layout, repository types. Reimplement storage, locking, crash recovery and crypto integration in Rust; retain contract and search behavior. | `node:fs/promises`, `node:crypto`, `node:util`, `node:path`; no direct Electron import. | `runtime, install → repository`; repository → crypto/profile-crypto, sync/mailbox, link-preview/saved-link-preview, repository/{atomic-file,encryption-migration,file-layout,recovery,types}, `src-bex/{history-query-service,history-search-engine,history-search-trigram}`. |
| `runtime/` (2,925) | Electron app composition/lifecycle: services, windows, clipboard watcher, history/settings/paste/sync/crypto controllers, IPC authorization, tray, global shortcuts, notifications, DNS and application paths. Replace with Rust/Tauri composition root. | Electron `app`, `BrowserWindow`, `clipboard`, `dialog`, `globalShortcut`, `Menu`, `nativeImage`, `screen`, `safeStorage`, `session`, `shell`, `Tray`; Node `dns`, `crypto`, `fs/promises`, `os`, `path`, `url`, `process`. | `electron-main.ts → runtime`; runtime → `app-icons, clipboard, crypto, diagnostics, drag, install, ipc, link-preview, ocr, paste, repository, sync, tray, windows, global-shortcuts` and `src/shared/*`. This is the dependency hub. |
| `sync/` (1,376) | Native host endpoint/config, local socket framing/auth, desktop sync, mailbox, sealing/link. Rust owns sockets, storage/locking, cryptographic integration and host communication; shared protocol schema needs parity. | `node:crypto`, `node:fs/promises`, `node:path`, `node:net`, `node:child_process.execFile`; no direct Electron import. | `runtime/electron-main → sync`; `repository → sync/mailbox`; sync service → `crypto/pairing-service`, `crypto/profile-crypto`, `repository/types`, sync/{desktop-endpoint,local-ipc-server,mailbox,desktop-link,mailbox-seal}. |
| `testing/` (86) | Deterministic target adapter for Electron E2E only. Test-only; recreate test seam for Tauri if useful. | No direct Node/Electron APIs. | `electron-main → testing/e2e-target-adapter`; adapter implements `paste/adapters` contracts. |
| `tray/` (135) | Pure tray/menu state model/controller. Logic reusable; actual tray/menu API moves to Tauri tray plugin/Rust. | No direct Node/Electron API; runtime supplies `Tray`/`Menu` adapter. | `runtime → tray`; `tray → src/shared/surface-client` types. |
| `windows/` (713) | Pure geometry and controller behavior for Tooltip, Armory and Settings windows. Geometry/placement code is reusable TypeScript; native window creation, bounds, focus, opacity and lifecycle move to Tauri/Rust. | No direct Node/Electron import; accepts narrow handle ports. Runtime supplies `BrowserWindow`/`screen` adapters. | `runtime → windows/{tooltip-window,armory-window,settings-window,overlay-toggle}`; `armory-window.ts → tooltip-window.ts` geometry helpers. |

### Cross-module graph / notable seams

- `electron-main.ts → runtime/app-runtime.ts` (composition root) → nearly every native module. It performs startup, single-instance handling, lifecycle and shutdown.
- `electron-preload.ts → ipc/channels.ts + ipc/validate.ts`; renderer clients use only `window.clipboardDesktop`, not generic IPC. `runtime/app-runtime.ts → registerDesktopIpcHandlers` and authorizes the exact sender + route + channel before controllers run.
- `repository/desktop-history-repository.ts → HistoryQueryService(this)` and persists its derived search index. This is an important non-obvious edge to BEX modules (details in §4).
- `src/pages/DesktopTooltipPage.vue → renderer/tooltip-entry.tsx → DesktopTooltipShell → src-bex/history-panel/HistoryPanel`; `src/pages/DesktopArmoryPage.vue → renderer/armory-entry.tsx → src-bex/quick-armory/App`. Current UI reuse is already Preact, but both clients depend on the preload type/API.

## 2. Full IPC surface

### Transport and validation rules

- **Renderer → main:** every row below is an `ipcRenderer.invoke`/`ipcMain.handle` request/reply. Desktop channel constants are in `src-electron/ipc/channels.ts:11-77`; controller binding and input/output validator mapping in `src-electron/ipc/register-handlers.ts:258-643`; strict parser implementations are in `src-electron/ipc/validate.ts` (pure, shared by main and preload). Preload contract/method definitions: `src-electron/electron-preload.ts:101-441`, `src/types/electron.d.ts:1-213`.
- Request validation is fail-closed: exact object keys, field-level bounds/enums, and response validation happen before a payload reaches renderer callers. Empty requests must be `{}` (`parseEmptyRequest`). IPC handler applies sender authorization and request-size checks before its binding. Link-preview, nullable, void and import replies preserve their distinct valid `null`/`undefined`/error contracts.
- **Surface codes:** `T` Tooltip, `A` Armory, `S` desktop Settings, `1st` Phase-A first-run setup. The table records the current `SURFACE_IPC` allowlist, not an assumption that every listed method is currently called. The two setup channels are registered only while setup window is open. The desktop allowlist and own-overlay-state guard are `src-electron/runtime/app-runtime.ts:2320-2433`.

| Direction / channel | Request → response | Allowed surface(s) | Request validator → response validator (`src-electron/ipc/validate.ts`) |
|---|---|---|---|
| invoke `history:query` | `HistoryQuery` → `HistoryPage` | T, S | `parseHistoryQueryRequest` → `parseHistoryPageResponse` |
| invoke `history:get-payload` | `{id}` → `HistoryPayloadResponse` (`success`, optional payload/error) | T | `parseClipIdRequest` → `parsePayloadResponse` |
| invoke `history:get-link-preview` | `{itemId}` → `LinkPreview \| null` | T, A | `parseLinkPreviewRequest` → `parseLinkPreviewResponse` |
| invoke `history:get-thumbnail` | `{id}` → `HistoryThumbnailResponse` | T, A | `parseClipIdRequest` → `parseThumbnailResponse` |
| invoke `history:start-image-drag` | `{id}` → `void` | T | `parseImageDragRequest` → `parseVoidResponse` |
| invoke `history:delete-items` | `{ids: string[]}` → `HistoryMutation` | T | `parseClipIdsRequest` → `parseMutationResponse` |
| invoke `history:restore-delete` | `{undoToken}` → `HistoryMutation` | T, S | `parseUndoTokenRequest` → `parseMutationResponse` |
| invoke `history:set-pinned` | `{id, isPinned: boolean}` → `HistoryMutation` | T | `parseSetPinnedRequest` → `parseMutationResponse` |
| invoke `history:update-language` | `{id, language}` → `HistoryMutation` | T | `parseUpdateLanguageRequest` → `parseMutationResponse` |
| invoke `history:set-ocr-text` | `{id, text}` → `HistoryMutation` | T | `parseSetOcrTextRequest` → `parseMutationResponse` |
| invoke `history:replace-content` | `{id, content}` → `HistoryMutation` | T | `parseReplaceContentRequest` → `parseMutationResponse` |
| invoke `history:add-derived-image` | `{dataUrl}` → `HistoryMutation` | T | `parseAddDerivedImageRequest` → `parseMutationResponse` |
| invoke `history:set-snippet-tag` | `{id, tag: string \| null}` → `HistoryMutation` | T | `parseSetSnippetTagRequest` → `parseMutationResponse` |
| invoke `history:get-by-snippet-tag` | `{tag}` → `ClipboardItem \| null` | T | `parseSnippetTagRequest` → `parseSnippetItemResponse` |
| invoke `history:get-app-icon` | `{executable}` → PNG data URL `\| null` | T, A | `parseAppIconRequest` → `parseAppIconResponse` |
| invoke `history:get-file-availability` | `{id}` → `boolean` | T, A | `parseClipIdRequest` → `parseBooleanResponse` |
| invoke `history:get-quick-slots` | `{}` → `QuickSlotView[]` | T, S | `parseEmptyRequest` → `parseQuickSlotViewsResponse` |
| invoke `history:assign-quick-slot` | `{slot, itemId, replace}` → `QuickSlotMutationResult` | T, S | `parseAssignQuickSlotRequest` → `parseQuickSlotMutationResponse` |
| invoke `history:remove-quick-slot` | `{slot}` → `QuickSlotMutationResult` | T, S | `parseRemoveQuickSlotRequest` → `parseQuickSlotMutationResponse` |
| invoke `history:get-armory-session` | `{}` → `QuickArmorySession` | A | `parseEmptyRequest` → `parseQuickArmorySessionResponse` |
| invoke `settings:get-shared` | `{}` → `SharedSettings` | T, A, S | `parseEmptyRequest` → `parseSharedSettingsResponse` |
| invoke `settings:update-shared` | `Partial<SharedSettings>` → `SharedSettings` | T, S | `parseSharedSettingsPatch` → `parseSharedSettingsResponse` |
| invoke `settings:get-desktop` | `{}` → `DesktopSurfaceSettings` | T, S | `parseEmptyRequest` → `parseDesktopSettingsResponse` |
| invoke `settings:update-desktop` | `DesktopSettingsPatch` → `DesktopSurfaceSettings` | T, S | `parseDesktopSettingsPatch` → `parseDesktopSettingsResponse` |
| invoke `settings:pick-ignored-app-executable` | `{}` → absolute executable `string \| null` | S | `parseEmptyRequest` → `parseIgnoredAppExecutableResponse` |
| invoke `settings:get-ignored-app-icon` | `{executable}` → PNG data URL `\| null` | S | `parseAppIconRequest` → `parseAppIconResponse` |
| invoke `paste:execute` | `PasteExecuteRequest` (`itemId`, source/target contract) → `PasteResult` | T, A | `parsePasteExecuteRequest` → `parsePasteResultResponse` |
| invoke `clipboard:copy-item` | `PasteExecuteRequest` → `PasteResult` (copy, never inject) | T | `parsePasteExecuteRequest` → `parsePasteResultResponse` |
| invoke `clipboard:copy-items` | `CopyItemsRequest` → `PasteResult` | T | `parseCopyItemsRequest` → `parsePasteResultResponse` |
| invoke `clipboard:paste-items` | `CopyItemsRequest` → `PasteResult` | T | `parseCopyItemsRequest` → `parsePasteResultResponse` |
| invoke `shell:open-link` | `{itemId}` → `{success: boolean, error?: string}` | T | `parseOpenLinkRequest` → `parseOpenLinkResponse` |
| invoke `overlay:hide-tooltip` | `{}` → `void` | T | `parseEmptyRequest` → `parseVoidResponse` |
| invoke `tooltip:set-preview-open` | `{open: boolean}` → `void` | T | `parseSetPreviewOpenRequest` → `parseVoidResponse` |
| invoke `overlay:hide-armory` | `{}` → `void` | A | `parseEmptyRequest` → `parseVoidResponse` |
| invoke `overlay:get-state` | `{surface: "tooltip" \| "quick-armory"}` → `OverlayState` | T, A, **own surface only** | `parseOverlaySurfaceRequest` → `parseOverlayStateResponse` |
| invoke `overlay:open-settings` | `{}` → `void` | T | `parseEmptyRequest` → `parseVoidResponse` |
| invoke `crypto:get-status` | `{}` → `{mode, locked, keyVersion}` | T, S | `parseEmptyRequest` → `parseCryptoStatusResponse` |
| invoke `crypto:unlock` | `{passphrase}` → `UnlockOutcome` | T, S | `parsePassphraseRequest` → `parseUnlockResponse` |
| invoke `crypto:lock` | `{}` → `void` | S | `parseEmptyRequest` → `parseVoidResponse` |
| invoke `crypto:unlock-recovery` | `{recoveryKey}` → `UnlockOutcome` | S | `parseRecoveryKeyRequest` → `parseUnlockResponse` |
| invoke `crypto:rotate-passphrase` | `{currentPassphrase, nextPassphrase}` → `{success, error?: CryptoActionError}` | S | `parseRotatePassphraseRequest` → `parseCryptoActionResponse` |
| invoke `crypto:prepare-encryption` | `{}` → recovery-key `string` | S | `parseEmptyRequest` → `parseTextResponse` |
| invoke `crypto:enable-encryption` | `{passphrase, recoveryConfirmation}` → `{success, error?: CryptoActionError}` | S | `parseEnableEncryptionRequest` → `parseCryptoActionResponse` |
| invoke `crypto:reset-passphrase` | `{recoveryKey, nextPassphrase}` → `{success, error?: CryptoActionError}` | S | `parseResetPassphraseRequest` → `parseCryptoActionResponse` |
| invoke `settings:reset` | `{}` → `void` | S | `parseEmptyRequest` → `parseVoidResponse` |
| invoke `history:clear` | `{}` → `HistoryMutation` | S | `parseEmptyRequest` → `parseMutationResponse` |
| invoke `history:export` | `{}` → JSON text `string` | S | `parseEmptyRequest` → `parseTextResponse` |
| invoke `history:import` | `{json}` → `{imported: number, skipped: number}` | S | `parseHistoryImportRequest` → `parseHistoryImportResponse` |
| invoke `diagnostics:get` | `{}` → redacted `Record<string, unknown>` | S | `parseEmptyRequest` → `parseDiagnosticsResponse` |
| invoke `diagnostics:export` | `{}` → redacted export `string` | S | `parseEmptyRequest` → `parseTextResponse` |
| invoke `sync:get-status` | `{}` → `SurfaceSyncStatus` (`offline\|connecting\|live\|error`) | T, A, S | `parseEmptyRequest` → `parseSyncStatusResponse` |
| invoke `pairing:get-state` | `{}` → `DesktopPairingState` | S | `parseEmptyRequest` → `parseDesktopPairingStateResponse` |
| invoke `pairing:start` | `{}` → `{code: string, expiresAt: number}` | S | `parseEmptyRequest` → `parsePairingStartResponse` |
| invoke `pairing:cancel` | `{}` → `void` | S | `parseEmptyRequest` → `parseVoidResponse` |
| invoke `pairing:approve` | `{pairingId}` → `DesktopPairingState` | S | `parsePairingIdRequest` → `parseDesktopPairingStateResponse` |
| invoke `pairing:reject` | `{pairingId}` → `DesktopPairingState` | S | `parsePairingIdRequest` → `parseDesktopPairingStateResponse` |
| invoke `pairing:revoke` | `{pairingId}` → `DesktopPairingState` | S | `parsePairingIdRequest` → `parseDesktopPairingStateResponse` |
| invoke `onboarding:get-state` | `{}` → `DesktopOnboardingState` | S | `parseEmptyRequest` → `parseOnboardingStateResponse` |
| invoke `onboarding:complete` | `{browserPairing: "paired" \| "postponed"}` → `void` | S | `parseOnboardingCompleteRequest` → `parseVoidResponse` |
| invoke `setup:generate-recovery-key` | `{}` → recovery-key `string` | 1st only | `parseEmptyRequest` → `parseTextResponse` |
| invoke `setup:create-profile` | `{mode:"plain"} \| {mode:"encrypted", passphrase, recoveryConfirmation}` → `{success: boolean, error?: string}` | 1st only | `parseProfileChoiceRequest` → `parseCommandResponse` |

**Main → renderer events (all seven):** main validates before broadcasting; preload validates again before delivery. `broadcast()` sends each validated event to every live `BrowserWindow` (`src-electron/runtime/app-runtime.ts:302-325`); listeners are fixed preload subscriptions, not arbitrary `ipcRenderer` access.

| Event channel | Payload | Main source / renderer consumers |
|---|---|---|
| `history:invalidated` | `{type:"history-invalidated", revision:number}` | History commits; Tooltip `electron-surface-client`, Armory client refresh. |
| `quick-armory:invalidated` | `{type:"quick-armory-invalidated"}` | Slot/history changes; Tooltip surface client, Armory client, Settings slot refresh. |
| `settings:invalidated` | `{type:"settings-invalidated", namespace:"shared"|"surface"}` | Settings commit; Tooltip reloads shared/surface state, Armory reloads shared state, Settings reloads. |
| `lock-state:changed` | `{type:"lock-state-changed", locked:boolean}` | Crypto lock/unlock; Tooltip shell, Armory client and Settings react. |
| `sync-status:changed` | `{type:"sync-status-changed", status:SurfaceSyncStatus}` | Sync service status; Tooltip, Armory and Settings. |
| `overlay-state:changed` | `{type:"overlay-state-changed", state:OverlayState}` | Overlay visibility/lease changes; Tooltip and Armory filter their own `state.surface`. |
| `pairing:changed` | `{type:"pairing-changed"}` | Pairing updates; `DesktopBrowserPairing` reloads state. |

Validators: `parseHistoryInvalidatedEvent`, `parseQuickArmoryInvalidatedEvent`, `parseSettingsInvalidatedEvent`, `parseLockStateChangedEvent`, `parseSyncStatusChangedEvent`, `parseOverlayStateChangedEvent`, `parsePairingChangedEvent` in `src-electron/ipc/validate.ts:1280-1376`; preload listeners in `src-electron/electron-preload.ts:405-439`; desktop subscribers in `src-electron/renderer/electron-surface-client.ts:45-65`, `electron-armory-client.ts:80-108`, `DesktopTooltipShell.tsx:157-175`, `src/pages/DesktopSettingsPage.vue:1062-1070`, `src/components/DesktopBrowserPairing.vue:165`.

## 3. BrowserWindows, options and behavior

Creation/role wiring: `src-electron/runtime/app-runtime.ts:1882-1913,1939-2045`; setup callsite `src-electron/electron-main.ts:112-139`; controllers `src-electron/windows/{tooltip-window,armory-window,settings-window}.ts`; setup IPC/window lifecycle `src-electron/install/profile-setup-window.ts`.

| Role / route | BrowserWindow options (explicit) | Default/inherited properties | Lifecycle and placement behavior |
|---|---|---|---|
| Tooltip / `#/tooltip` | `720×560`; min `360×280`; `show:false`, `frame:false`, `resizable:true`, `skipTaskbar:true`, `alwaysOnTop:true`, `backgroundColor:#11131a`, `backgroundThrottling:false`. | `transparent` not enabled; `focusable` not overridden (Electron default); regular single hidden singleton. | Show computes bounds from captured target lease/display and settings; display is lease monitor, fallback nearest cursor/first. `last-position` uses saved per-display bounds; `near-caret` below or above caret; otherwise center. Clamp to work area/min dimensions. Blur hides unless pinned, currently dragging, or focus returned during async check. Move/resize bounds persist after 250ms per display. Link preview temporarily expands/centers to fit (up to `960×760` and work area) then restores. Sources: `windows/tooltip-window.ts:17-115,205-335`. |
| Armory / `#/armory` | Standard `800×360`, large `1200×420`; `show:false`, `frame:false`, `resizable:false`, `skipTaskbar:true`, `alwaysOnTop:true`, `transparent:true`, `backgroundThrottling:false`. | `focusable` default (not overridden). | Positioned bottom-center 20px above work-area bottom by default; supports screen-center and near-caret, near-caret falls back to bottom-center when no caret. Chooses lease monitor, fallback display. Blur hides; sets opacity 0 before hide to avoid stale/black transparent window and opacity 1 before showing. Sources: `windows/armory-window.ts:21-105,140-194`. |
| Settings / `#/desktop-settings` (also `/onboarding`) | `900×760`, `useContentSize:true`, `show:false`, title `ClipBoard Manager — Impostazioni`, `backgroundThrottling:false`. | Framed/resizable/focusable/opaque defaults; no always-on-top/skip-taskbar/transparent override. | Prepared hidden after runtime startup; `ready-to-show` reveals on explicit open. `open()` restores minimized, shows and focuses. Closing destroys renderer (sensitive DOM is not retained), then re-prepares after 300ms; readiness times out at 15s. Focus suspends global shortcuts; blur/close resumes. Closing Settings does not quit tray-first process. Sources: runtime options above; `windows/settings-window.ts:1-142`; shortcut observer `runtime/app-runtime.ts:2180-2255`. |
| First-run / setup / `#/first-run` | One and the same window, `620×720`, `resizable:false`, `autoHideMenuBar:true`, title `ClipBoard Manager — Configurazione iniziale`, theme-dependent `backgroundColor` (`#050508` dark / `#f8fafc` light). | Frame, focusability, transparency, taskbar and initial visibility are not explicitly overridden; setup opens before normal runtime. | Only `setup:generate-recovery-key` and `setup:create-profile` handlers are registered while this window exists; owned-sender check rejects other windows. Closing before a profile is committed cancels and app quits; creation in progress settles before outcome. It is not a separate fifth “setup” window. Sources: `electron-main.ts:112-139`; `install/profile-setup-window.ts:18-120`. |

**There are no other `BrowserWindow` roles in the inspected source.** `/onboarding` is a route loaded in the Settings window. Tooltip and Armory are singleton overlays; runtime starts them hidden.

## 4. Shared/BEX code used by the Electron process

### Direct `src/shared` imports from `src-electron/**`

These are direct shared-module dependencies in the Electron tree (renderer-only imports are marked). They are TypeScript/browser-compatible code unless noted; Rust cannot consume TS directly, so use them in the webview or mirror/port the contract and behavior in Rust.

| File(s) | Current role | Rust need |
|---|---|---|
| `src/shared/types.ts`, `history-repository.ts`, `history-query.ts` | Clipboard records, catalog/mutation/payload/thumbnail and history-query types/projections. Imported by repository, IPC and renderers. | **Yes, mirror/port** repository/query response schema in Rust; retain TS types in Preact. |
| `src/shared/data-contracts.ts`, `history-engine.ts`, `clip-identity.ts` | Normalization/validation, canonical content, ID derivation, retention/history rules. | **Yes, port or preserve equivalent** for Rust writes, imports, identity and migrations; can also call pure TS in webview for display. |
| `src/shared/desktop-settings.ts`, `quick-slots.ts`, `quick-armory.ts`, `quick-paste.ts` | Settings defaults/normalization/merge, slot model, Armory session/layout and quick-paste selection. | **Yes for backend decisions/state** (settings, slots, selected clip); keep TS for renderer calculations if Rust validates authoritative result. |
| `src/shared/category-engine.ts`, `category-rule.ts` | Clipboard categorization/custom rule validation. | **Yes** if categorization continues on native capture path; otherwise keep TS on capture adapter/webview only. |
| `src/shared/passphrase-policy.ts`, `crypto-envelope.ts`, `key-handoff.ts`, `sync-contracts.ts`, `sync-merge.ts` | Passphrase/recovery policy; repository crypto AAD/envelopes; pairing keys/handoff; sync operation schema and merge rules. | **Yes, security/protocol parity required** in Rust. Shared TS can provide UI feedback but cannot be the only trust-boundary validation/crypto implementation. |
| `src/shared/native-protocol.ts`, `pairing-contracts.ts`, `surface-client.ts` | Native messaging/link message schema, pairing states, sync status and quick-slot client contracts. | **Yes, mirror serde/protocol/event types** in Rust. |
| `src/shared/paste-contracts.ts`, `desktop-overlay.ts`, `multi-paste.ts` | Paste request/result and target lease/overlay models; joined multi-paste payload logic. | **Yes for Rust-side command/event contract and native paste behavior**; pure multi-paste join can remain TS if webview owns only presentation. |
| `src/shared/derived-image.ts`, `link-preview.ts`, `image-dimensions.ts` | Derived image validation, URL/privacy policy and image dimension parsing. | `derived-image`: Rust must validate incoming commands. `link-preview`: Rust needs matching URL/IP policy if it fetches. Dimension logic can remain shared TS or be ported with image service. |
| `src/shared/ocr-queue.ts` | Generic async OCR queue lifecycle; current desktop runtime creates it, while BEX has its own OCR wiring. | **Optional Rust port** if OCR scheduling is native; otherwise move queue/OCR to webview or keep only extension-side TS. |
| `src/shared/version.ts` | App version used in runtime diagnostics/metadata. | Rust build metadata or generated version; no substantive logic. |
| `src/shared/history-date.ts` | Renderer-only desktop date display (Tooltip/Armory clients). | **No**; webview presentation helper. |

The main-process subset is `types`, `history-repository`, `history-query`, `data-contracts`, `history-engine`, `clip-identity`, `desktop-settings`, `quick-slots`, `quick-armory`, `quick-paste`, `category-engine`, `category-rule`, `passphrase-policy`, `crypto-envelope`, `key-handoff`, `sync-contracts`, `sync-merge`, `native-protocol`, `pairing-contracts`, `surface-client`, `paste-contracts`, `desktop-overlay`, `multi-paste`, `derived-image`, `link-preview`, `image-dimensions`, `ocr-queue`, `version`. `history-date.ts` is used by the Preact renderer rather than main process.

### `src-bex` imported by desktop

| File | Importing Electron module / behavior | Needed in Rust? |
|---|---|---|
| `src-bex/history-query-service.ts` | `repository/desktop-history-repository.ts` constructs `new HistoryQueryService(this)` and delegates `queryHistory`. It caches catalog/search state, filters/pages results, and returns history pages. | **Equivalent needed if Rust owns repository/query.** Port query/cache behavior to Rust or deliberately move querying to webview with a redesigned data seam. |
| `src-bex/history-search-engine.ts` | Repository imports `metadataText`; `HistoryQueryService` imports search corpus/document/ranking abstractions and helpers from it. | **Yes for equivalent search metadata/ranking contract** if search remains backend-side. |
| `src-bex/history-search-trigram.ts` | Default engine for `HistoryQueryService`; repository persists derived indexes by `TRIGRAM_ENGINE_VERSION` (`trigram-v2`); repository types bind that version. | **Yes, preserve trigram search/index version or migrate index format** in Rust. It is production behavior, not BEX UI. |

These three are the only `src-bex` modules directly imported by Electron main/repository. The desktop **renderer** separately reuses `src-bex/history-panel/HistoryPanel.tsx`, `history-panel/actions.ts`, `tooltip/styles.ts`, `tooltip/density.ts`, `quick-armory/App.tsx`, `quick-armory/styles.ts`, `ui/Select.tsx`, and `ui/SegmentedControl.tsx`; these are webview/UI reuse, not Rust dependencies. Search engine alternatives `history-search-fuse.ts` and `history-search-hybrid.ts` are not directly imported by the Electron repository.

## 5. Vue/Quasar footprint

### Every `.vue` source file

Line counts are complete-file totals. “Popup” is the extension action popup; “browser Settings” is its `/settings` route. “Onboarding” below is desktop Phase B, separate from the popup's `OnboardingTour`.

| File | Lines | Current surface(s) / role |
|---|---:|---|
| `src/App.vue` | 3 | Root router outlet; all routed surfaces. |
| `src/layouts/MainLayout.vue` | 7 | Quasar layout for popup and browser Settings routes. |
| `src/pages/IndexPage.vue` | 171 | Extension popup history; embeds Preact `HistoryPanel`. |
| `src/pages/SettingsPage.vue` | 1,624 | Browser extension Settings route (theme, extension preferences, slots, browser pairing and popup onboarding). |
| `src/pages/ErrorNotFound.vue` | 43 | Catch-all route for any surface. |
| `src/pages/DesktopTooltipPage.vue` | 24 | Electron Tooltip route wrapper mounting Preact Tooltip. |
| `src/pages/DesktopArmoryPage.vue` | 31 | Electron Armory route wrapper mounting Preact Armory. |
| `src/pages/DesktopSettingsPage.vue` | 1,296 | Desktop Settings/Diagnostics UI; uses `window.clipboardDesktop`. |
| `src/pages/FirstRunPage.vue` | 336 | Phase-A profile setup, plain/encrypted choice and recovery-key confirmation. |
| `src/pages/DesktopOnboardingPage.vue` | 320 | Desktop first-run Phase-B onboarding route. |
| `src/components/PassphraseFields.vue` | 144 | First-run and desktop security forms. |
| `src/components/DesktopSecurity.vue` | 473 | Desktop Settings security/encryption. |
| `src/components/ShortcutKeycaps.vue` | 31 | Desktop onboarding shortcut display. |
| `src/components/SetupProgress.vue` | 42 | First-run and desktop onboarding progress. |
| `src/components/RecoveryKeyActions.vue` | 75 | First-run and DesktopSecurity recovery key actions. |
| `src/components/ShortcutRecorder.vue` | 356 | Browser Settings and desktop global shortcut controls. |
| `src/components/DesktopShortcutControls.vue` | 84 | Desktop Settings global shortcut editor. |
| `src/components/DesktopIgnoredApps.vue` | 114 | Desktop Settings ignored executable list/picker/icon requests. |
| `src/components/CategoryRuleEditor.vue` | 816 | Browser Settings and desktop Settings custom-category editor. |
| `src/components/ThemePicker.vue` | 417 | Desktop Settings theme control (browser Settings has its own inline theme editor). |
| `src/components/OnboardingTour.vue` | 165 | Popup `IndexPage` and browser `SettingsPage` tour. |
| `src/components/DesktopPairingCard.vue` | 240 | Browser Settings pairing card (uses extension runtime messages). |
| `src/components/DesktopBrowserPairing.vue` | 185 | Desktop Settings and desktop onboarding pairing. |
| `src/components/settings/SettingsSelect.vue` | 556 | Browser/desktop Settings and `CategoryRuleEditor` custom select. |
| `src/components/settings/SettingsSegmented.vue` | 186 | Browser and desktop Settings segmented control. |

Total inventory: **25 `.vue` files**. The two desktop overlay SFCs are small lifecycle wrappers; the actual Tooltip/Armory UI is already Preact.

### Quasar, Pinia, router, boot and build

- **Entry:** `src/main.ts:1-40` creates Vue app, installs Quasar, Pinia and Vue Router, imports Material Icons, Quasar Sass and `src/css/app.scss`, then mounts `#q-app`. It also conditionally loads the SPA browser API mock. `src/boot/spa-mock.ts` does the same mock load as a Quasar boot file.
- **Router (`src/router/routes.ts:1-30`):** `/` children `IndexPage` and `SettingsPage`; `/tooltip`, `/armory`, `/desktop-settings`, `/first-run`, `/onboarding`; catch-all `ErrorNotFound`. `src/router/index.ts` chooses hash history under Quasar and `quasar.config.js` sets `vueRouterMode: "hash"`.
- **Pinia:** one concrete store, `src/stores/clipboard.ts` (`defineStore("clipboard")`), for extension history/settings/quick slots and browser messaging; desktop Settings uses Vue refs + the desktop bridge instead. `src/stores/index.ts` is the Quasar Pinia wrapper; `src/main.ts` directly calls `createPinia()` rather than importing it.
- **Quasar components present:** `QPage`, `QLayout`, `QPageContainer`, `QBtn`, `QCard`, `QCardSection`, `QCardActions`, `QDialog`, `QIcon`, `QToggle`, `QSeparator`, `QSpace`, `QBadge`, `QTooltip`, `QInput`, `QMenu`, and `QSlider`. `SettingsSelect.vue`/`SettingsSegmented.vue` are custom controls rather than Quasar `QSelect`/segmented primitives. `src/components/CategoryRuleEditor.vue` uses `uid` from Quasar; browser Settings uses Quasar `openURL`.
- **Plugins:** `quasar.config.js` registers the `Notify` plugin; `src/composables/useFeedback.ts` calls `$q.notify` (positive/negative/info/warning). `QDialog` is used as a component; there is no configured Quasar Dialog plugin. `@quasar/extras` supplies Roboto/Material Icons. `src/css/app.scss` and `src/themes/index.ts` contain Quasar selectors/brand variables (`.q-btn`, `.q-menu`, notify styles, `--q-*`); remove/rewrite these with component-framework replacement.
- **`quasar.config.js`:** Quasar app-vite config with boot `spa-mock`, `app.scss`, Roboto + Material Icons; browser target ES2020/Chrome100/Safari15 and Node18; hash router. `extendViteConf` configures JSX `h`/`Fragment` and aliases React JSX runtime to Preact (Vite 7 compatibility). Dev server auto-opens. Framework plugin `Notify`; animations disabled. PWA metadata/workbox config present. Electron mode uses builder/NSIS, app ID `clipboard-manager`, Windows x64/icon, native-host + OCR `extraResources`, and an OCR asset-copy plugin; `tesseract.js` removed from packaged Electron dependencies because worker assets are bundled. `bex.extraScripts` adds `ocr-offscreen.ts`. This config is the mode/build hub to replace with plain Vite config(s) and Tauri bundling.

### Existing Quasar BEX extension wiring

- Source manifest: `src-bex/manifest.json:1-165`; MV3 base `all` has extension action `www/index.html`, content script `my-content-script.ts` on `<all_urls>` plus `assets/content.css`, host permissions `<all_urls>`, storage/tabs/activeTab/clipboard/nativeMessaging/alarms permissions, commands and web-accessible resources. Chrome adds `offscreen` permission and module service worker `background.ts`; Firefox declares background scripts and Gecko ID/minimum version.
- `quasar.config.js` has `bex: { extraScripts: ["ocr-offscreen.ts"] }`; build modes are Quasar BEX/Electron/PWA plus default SPA. The repo contains `dist/bex-chrome` and `dist/bex-firefox` artifacts; no dedicated `build:bex` npm script is declared. The natural current command is Quasar's BEX mode (`quasar build -m bex`), while package scripts explicitly include `build:electron: quasar build -m electron`.
- `src-bex/background.ts` imports Quasar's generated `#q-app/bex/background` `createBridge`, then wires browser storage, `BrowserHistoryRepository`, `HistoryQueryService` + scheduler, thumbnails, OCR queue, link previews, Quick Slots, history/Armory messages, native-host bridge and browser sync. It is the extension background/service-worker entry.
- `src-bex/my-content-script.ts` is the injected Preact content script (Tooltip/Armory), mounts into page DOM/shadow root, handles target capture/content scripts, and calls background with `chrome.runtime.sendMessage`. Popup UI is the Quasar `www/index.html` Vue app and Settings route; popup `IndexPage` embeds shared Preact `HistoryPanel`.
- Migration consequence: create explicit Vite builds/entries for popup, background worker, content script, and OCR offscreen page; generate/copy manifest and preserve Chromium/Firefox variants and CSP/permissions. Keep browser API/native-host protocol behavior independent of Quasar's BEX plugin.

## 6. Tests and framework coupling

Counts are **test files/spec files**, not individual test cases. `tests/unit` inventory from directories totals 139 test files.

| Test directory | Files/specs | Framework/platform dependency and migration relevance |
|---|---:|---|
| `tests/unit/electron/` | 54 | Electron/native desktop adapters, IPC/preload, repository, crypto, paste, windows, sync and lifecycle. Many lower-level tests use ports and are framework-independent; the suite is not Quasar/Vue UI. |
| `tests/unit/bex/` | 30 | Extension background, Preact Tooltip/Armory, native host bridge and browser repositories; Preact/browser APIs, not Vue/Quasar. `snippet-expansion.test.ts` explicitly uses jsdom. |
| `tests/unit/components/` | 12 | Vue SFC tests using `@vue/test-utils`; Quasar controls/plugins are part of the view setup. Replace with Preact component tests. |
| `tests/unit/pages/` | 8 | Vue page tests, including browser and desktop Settings/first-run; replace. |
| `tests/unit/stores/` | 1 | Pinia/Vue clipboard store test; replace/store ownership changes. |
| `tests/unit/shared/` | 34 | Framework-neutral shared contracts, crypto, history, query, category, paste and sync logic; retain and add Rust parity tests where ported. |
| `tests/e2e/` | 25 specs + 3 helpers + 2 fixtures | Browser extension end-to-end: popup/settings are Vue/Quasar; content Tooltip/Armory are Preact. Keep scenarios, rewire Vite-built extension. |
| `tests/e2e-electron/` | 13 specs + 4 helpers | Electron desktop E2E (settings, overlay, first-run, paste, file, crash/performance, browser↔desktop sync). Rewrite harness for Tauri; preserve flows. |
| `tests/integration/electron/` | 2 `.test.ts` + crash child/fixture helpers | Electron crash recovery and Windows paste smoke. Replace native runtime integration coverage. |
| `tests/security/` | 3 | IPC boundary, plaintext scan and log audit; keep/adapt for Tauri command trust boundary. |
| `tests/windows/` | 3 `.test.ts` plus helper scripts/data | Release preflight, paste matrix, installer smoke; packaging/desktop integration tests need Tauri-aware replacement. |

`vitest.config.ts` currently installs `@vitejs/plugin-vue`, defaults to `happy-dom`, includes unit/integration/windows/security tests, and uses jsdom for one targeted BEX test. Vue test plugin/fixtures must go; happy-dom/jsdom remain useful for Preact DOM coverage. `playwright.electron.config.ts` is Electron-specific; `playwright.config.ts` drives extension browser QA.

## 7. Third-party package disposition

Based on `package.json:17-93` and current source imports. `Keep` means current non-Electron functionality still needs it; `Replace` means framework/runtime responsibility changes; `Remove` means no target use or Electron/Vue-only. The native messaging host remains a separate concern from replacing Electron.

### Runtime dependencies

| Package | Disposition under Tauri + Preact/Vite | Evidence / note |
|---|---|---|
| `@quasar/extras` | Remove/replace | Roboto/Material Icons assets; use explicit fonts/icons (Tabler already present) or CSS. |
| `@tabler/icons-preact` | Keep | Used by BEX and desktop Preact surfaces. |
| `events` | Remove | No direct source import found in app tree. |
| `fuse.js` | Keep | `src/shared/history-view.ts` and BEX search alternatives import Fuse. |
| `pinia` | Remove/replace | Only Vue clipboard store; replace with Preact/local store or browser message adapter. |
| `preact` | Keep | Extension content UI and desktop Tooltip/Armory renderer. |
| `quasar` | Remove | All Vue/Quasar page/framework/control/runtime wiring. |
| `tesseract.js` | Keep | Extension offscreen OCR uses it; desktop Node worker can be moved to webview or ported to Rust. |
| `vue` | Remove | User target removes Vue entirely. |
| `vue-router` | Replace | Routes currently include popup + desktop hash surfaces; use Vite entry/route mapping or a Preact router. |
| `webextension-polyfill` | Keep | BEX background, popup and extension APIs. |
| `yaml` | Remove | No direct import found in app/test/config sources. |

### Development dependencies

| Package | Disposition | Evidence / note |
|---|---|---|
| `@electron/packager` | Remove | Electron packaging only. |
| `@pinia/testing` | Remove | Pinia/Vue store test tooling. |
| `@playwright/test` | Keep, adapt | Browser UI/E2E tooling; Electron project config/harness is replaced. |
| `@quasar/app-vite` | Remove/replace | Quasar build/BEX/Electron modes; replace with plain Vite config and Tauri CLI/build. |
| `@types/node` | Keep where Node scripts/native-host tests remain | Not required by Rust itself; existing TypeScript tooling/scripts use Node types. |
| `@types/webextension-polyfill` | Keep | Extension TS APIs. |
| `@vue/test-utils` | Remove/replace | Vue SFC tests; replace with Preact DOM testing approach. |
| `autoprefixer` | Remove unless explicitly added to new PostCSS config | No direct use/config reference found; Vite replacement need not retain it automatically. |
| `electron` | Replace | Main process/windows/clipboard/IPC APIs move to Rust + `@tauri-apps/api`. |
| `electron-builder` | Replace | Installer/bundle responsibility moves to Tauri bundler. |
| `esbuild` | Keep while current native-host/OCR build scripts remain | Existing Node tooling uses esbuild; not an Electron runtime requirement. |
| `eslint` | Keep, reconfigure | Continue linting TypeScript/Preact; remove Vue parser/config. |
| `eslint-config-prettier` | Keep | Framework-neutral. |
| `eslint-plugin-vue` | Remove | Vue removed. |
| `happy-dom` | Keep | Default Vitest DOM environment. |
| `jsdom` | Keep | Targeted `@vitest-environment jsdom` BEX test. |
| `playwright` | Keep, adapt | Existing E2E/browser tooling; Electron launch helper/config changes. |
| `postject` | Keep if native-host SEA builder remains | `scripts/build-native-host.mjs` invokes its CLI; independent of Electron UI. |
| `prettier` | Keep | Framework-neutral formatter. |
| `tsx` | Keep while TS scripts/tests remain | Node-side script runner. |
| `typescript` | Keep | BEX/webview TS code remains. |
| `vite` | Keep | Required target bundler. |
| `vitest` | Keep | Existing unit/integration test runner; remove Vue plugin and rewrite Vue suites. |

**New target-side dependencies/config (not currently in `package.json`):** Tauri v2 JS API package (`@tauri-apps/api`) for command/event transport, Tauri CLI/build integration (npm CLI or Cargo tool), and a Preact Vite preset such as `@preact/preset-vite`. These replace Electron preload/IPC, Quasar app-vite, and Electron packaging respectively. Keep extension permission/native messaging packaging independent from Tauri desktop packaging.

## Architecture in one line

**Current:** Quasar/Vue hash-routed app + Quasar BEX builder ↔ isolated Electron preload ↔ validated IPC ↔ Electron composition root ↔ Node file repository/crypto/clipboard/sync services. **Target seam:** Rust/Tauri owns desktop lifecycle, commands/events, durable repository/security/native OS work; Preact/Vite owns all popup/settings/first-run/Tooltip/Armory views; reuse pure shared TS and current Preact UI where safe, mirror Rust-authoritative contracts/search/persistence and keep extension background/content-script execution browser-native.