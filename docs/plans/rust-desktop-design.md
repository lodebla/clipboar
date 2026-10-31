# Rust desktop core design for Tauri v2

**Purpose.** This is the implementation contract for replacing Electron main-process authority with a Rust/Tauri desktop core while preserving existing profile bytes, extension/native-host protocol behavior, the frozen desktop bridge, and the reused Preact surfaces. The TS sources named below remain the parity oracle until the cross-read tests pass. The inventory used here is `local://tauri-map.md:14-35,44-128,130-173,228-246,299-301`.

Source anchors describe the inspected Electron migration baseline; concurrent Preact/import relocation may shift lines. Function names are included with the security/format-critical citations so implementers can relocate the same behavior without guessing. This design changes no production source.

## 1. Workspace, crate interfaces, and dependencies

### Layout

```text
src-tauri/
  Cargo.toml                 # workspace root AND clipboard-desktop app package
  build.rs
  tauri.conf.json
  capabilities/
    tooltip.json
    armory.json
    settings.json
    profile-setup.json
    ocr-runtime.json         # hidden local worker only
  src/
    main.rs                  # run(tauri::Builder)
    lib.rs                   # plugin setup, command registration, app composition
    ipc.rs                   # commands, authorize(), request/response validation
    windows.rs               # Tauri WebviewWindow creation/placement lifecycle
    events.rs                # seven fixed event emitters
  crates/
    contracts/               # serde DTOs, domain contracts, sync reducer, validators
    crypto/                  # profile crypto, envelopes, DPAPI trait, pairing crypto
    store/                   # file layout, repository, migrations, journals/recovery
    sync/                    # local endpoint, desktop link, mailbox orchestration, pairing
    platform/                # clipboard, paste, drag, icons, preview fetch, OS effects
    services/                # command-facing use cases and process-level composition
  fixtures/
    plain-profile/...
    encrypted-profile/...
    envelopes/...
    searches/...
    sync-merge/...
    key-handoff/...
```

Declare `[workspace] members = [".", "crates/*"]`, `resolver = "2"`; the root package is `clipboard-desktop` and emits the Tauri binary/library. `tauri.conf.json` owns the Preact/Vite entry/build, CSP, bundled OCR assets, icons, and package metadata. Do not create a second repository or bridge transport convention.

All `cargo test` commands below run with `src-tauri/` as the working directory; `npm exec tsx` commands run at the repository root. Integrate the native-host branch's reusable library packages first; they remain members of `native/Cargo.toml`, not duplicate members of this workspace.

### Crates and directed dependency graph

| Crate | Responsibility / public module | Depends on |
|---|---|---|
| `desktop-contracts` | Stable DTOs; history/query/settings/category/paste/sync/pairing/events; HLC reducer, validators, `Surface`/`Channel`; shared key-store/clock/entropy/clipboard/paste/thumbnail/event ports. Its own implementation performs no I/O. | `serde`, `serde_json`, `indexmap`, `thiserror`, `async-trait`, `unicode-normalization`, bundled ICU case-map data, `rquickjs`; reuse `clipboard-manager-host::json`/`protocol`. |
| `desktop-crypto` | `ProfileCrypto`, repository-envelope codec, passphrase/recovery policy, clip-ID derivation, P-256 handoff, recipient X25519 mailbox-key derivation/opening and zeroization. Reuse the host's existing mailbox sealer. | `desktop-contracts`, `clipboard-manager-host`. |
| `desktop-store` | Byte-compatible profile layout, atomic writes, repository, trigram-v2 index, encryption migration, mailbox storage/admission, retention, journals/recovery, settings persistence. | `desktop-contracts`, `desktop-crypto`, `clipboard-manager-host` mailbox helpers. **Must not depend on sync or platform.** |
| `desktop-sync` | Endpoint/config, authenticated local link, sync/acknowledgement and pairing lifecycle. Reuse native-host protocol, endpoint and link primitives; call store mailbox operations. | `desktop-contracts`, `desktop-crypto`, `desktop-store`, `clipboard-manager-host`. |
| `desktop-platform` | Clipboard/capture/file-drop, source app, target/focus, paste/restore, image/drag/icon adapters, preview fetch, OS key storage, and native window effects. OCR broker's transport adapter is supplied by the app. | `desktop-contracts`, `native-dpapi`; target-specific Windows helper dependency below. **Must not depend on store or crypto's concrete profile type.** |
| `desktop-services` | Deep command-facing use cases: compose store/crypto/sync/platform, serialized settings changes, capture-to-repository flow, history/paste orchestration, diagnostics and shutdown. Owns no Tauri handles. | `desktop-contracts`, `desktop-crypto`, `desktop-store`, `desktop-sync`, `desktop-platform`. |
| root `clipboard-desktop` | Tauri entry/composition root; **61 public command adapters** (59 regular + 2 setup; source-count correction in §5), one private OCR completion command, windows/events, tray, shortcuts, dialogs, single-instance, setup. | `desktop-services`, `desktop-contracts`, `desktop-platform`, Tauri/plugin crates. |

Dependency arrows mean **consumer → dependency**: `app → services + contracts + platform`; `services → contracts + crypto + store + sync + platform`; `sync → contracts + crypto + store + native-host`; `store → contracts + crypto + native-host`; `crypto → contracts + native-host`; `platform → contracts + native-dpapi + Windows-helper`; `contracts → native-host`; `native-host → native-dpapi`. This graph is acyclic; neither native package depends on desktop crates. Reuse the native-host branch's `native/host` library package `clipboard-manager-host` (`clipboard_manager_host` in Rust) and `native/dpapi` package `native-dpapi`, not competing codecs under `src-tauri`. In root `[workspace.dependencies]` their paths are `../native/host` and `../native/dpapi`. On Windows, add the separately supplied `native/win-helper` library only behind target cfg; do not assume or invent its not-yet-merged public types.

Existing reusable native interfaces, inspected in the native-host checkout:

```rust
// native/host/src/json.rs:28-30,45-60,84-88
pub fn parse(bytes: &[u8]) -> serde_json::Result<serde_json::Value>;
pub fn bytes(value: &serde_json::Value) -> Vec<u8>;
pub fn append(value: &serde_json::Value, out: &mut Vec<u8>);
pub fn utf16(value: &str) -> Utf16<'_>;

// native/host/src/mailbox.rs:16-63,129-146
pub fn safe_segment(value: &str) -> String;
pub fn sealed_name(profile: &str, actor: &str, operation: &str) -> String;
pub fn seal_record(profile: &str, recipient: &[u8; 32], plaintext: &[u8])
    -> Result<Vec<u8>, MailboxError>;
pub fn write_operations(descriptor: &Descriptor, operations: &[serde_json::Value])
    -> Result<(), MailboxError>;

// native/dpapi/src/lib.rs:62-119
pub fn protect(data: &[u8], entropy: &[u8]) -> std::io::Result<Vec<u8>>;
pub fn unprotect(data: &[u8], entropy: &[u8]) -> std::io::Result<Vec<u8>>;
```

The host already provides `protocol::FrameReader`, message validation/chunking, `endpoint::Descriptor` and link HMAC helpers. Slice 1 adds a public closure wrapper around the host's existing private RAII admission lock, `with_admission_lock<T>(mailbox: &Path, work: impl FnOnce() -> Result<T, MailboxError>) -> Result<T, MailboxError>`; desktop migration must hold the same lock as host writes. This is an explicitly owned interface change, not a second lock implementation or an assumed existing API.

### Key Rust interfaces

Use `async-trait` for I/O ports and `thiserror` with stable wire codes. Common ports below belong to `desktop-contracts::ports`; `ProfileCrypto` belongs to `desktop-crypto`, and concrete `FileHistoryStore` to `desktop-store`. `StoreOptions` supplies root, actor ID, `Arc<ProfileCrypto>`, thumbnail adapter, clock and ID source. Keep all platform effect adapters out of the store crate. The following are key interface declarations, not replacement implementations:

```rust
pub type DesktopResult<T> = Result<T, DesktopError>;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum Surface { Tooltip, Armory, Settings, ProfileSetup, OcrRuntime }

#[async_trait]
pub trait HistoryStore: Send + Sync {
    async fn open(&self) -> DesktopResult<()>;
    async fn query_history(&self, query: HistoryQuery) -> DesktopResult<HistoryPage>;
    async fn get_payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>>;
    async fn get_thumbnail(&self, id: &str) -> DesktopResult<Option<HistoryThumbnail>>;
    async fn get_catalog(&self) -> DesktopResult<HistoryCatalogSnapshot>;
    async fn get_shared_settings(&self) -> DesktopResult<SharedSettings>;
    async fn get_quick_slots(&self) -> DesktopResult<Vec<QuickSlot>>;
    async fn transact(&self, commands: Vec<HistoryCommand>) -> DesktopResult<Commit>;
    async fn export_history(&self) -> DesktopResult<String>;
    async fn import_history(&self, json: &str) -> DesktopResult<ImportResult>;
    async fn export_operations(&self, after: RevisionVector, limit: Option<usize>)
        -> DesktopResult<Vec<SyncOperation>>;
    async fn apply_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<Commit>;
    async fn close(&self) -> DesktopResult<()>;
}

#[async_trait]
pub trait KeyStore: Send + Sync {
    fn available(&self) -> bool;
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>>;
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>>;
}
pub trait CryptoEntropy: Send + Sync {
    fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()>;
}

#[async_trait]
pub trait ThumbnailGenerator: Send + Sync {
    async fn generate(&self, payload: &HistoryPayload, media_revision: u64)
        -> DesktopResult<HistoryThumbnail>;
}
pub trait Clock: Send + Sync { fn now_ms(&self) -> f64; }

pub struct ProfileCrypto { /* synchronized keys and lock-generation state */ }
impl ProfileCrypto {
    pub fn create_plain(profile_id: &str) -> DesktopResult<Self>;
    pub fn load(metadata: CryptoProfileMetadata, key_store: Arc<dyn KeyStore>,
        entropy: Arc<dyn CryptoEntropy>) -> DesktopResult<Self>;
    pub async fn create_encrypted(profile_id: &str, passphrase: &str, recovery_key: &str,
        key_store: Arc<dyn KeyStore>, entropy: Arc<dyn CryptoEntropy>) -> DesktopResult<Self>;
    pub fn metadata(&self) -> CryptoProfileMetadata;
    pub async fn unlock(&self, secret: UnlockSecret<'_>) -> UnlockOutcome;
    pub fn lock(&self);
    pub async fn encode_record<T: Serialize>(&self, record: SensitiveRecord<T>)
        -> DesktopResult<Vec<u8>>;
    pub async fn decode_record<T: DeserializeOwned>(&self, bytes: &[u8], expected: &RecordExpectation)
        -> DesktopResult<SensitiveRecord<T>>;
}

pub trait ClipboardPort: Send + Sync {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot>;
    fn write_items(&self, items: &[ClipboardItem]) -> DesktopResult<()>;
    fn file_availability(&self, files: &[FileEntry]) -> DesktopResult<bool>;
}
#[async_trait]
pub trait PastePort: Send + Sync {
    async fn capture_target(&self) -> DesktopResult<TargetLease>;
    async fn inject(&self, lease: &TargetLease, items: &[ClipboardItem]) -> DesktopResult<PasteOutcome>;
    async fn restore_focus(&self, lease: &TargetLease) -> DesktopResult<()>;
}
#[async_trait]
pub trait OcrEngine: Send + Sync {
    async fn recognize(&self, image: &[u8], language: &str) -> DesktopResult<String>;
}
#[async_trait]
pub trait LinkPreviewFetcher: Send + Sync {
    async fn fetch(&self, url: &url::Url) -> DesktopResult<Option<LinkPreview>>;
}

pub trait EventSink: Send + Sync {
    fn emit(&self, event: DesktopEvent) -> DesktopResult<()>;
}
pub struct DesktopSync { /* lifecycle and active sessions */ }
impl DesktopSync {
    pub async fn start(options: SyncOptions) -> DesktopResult<Self>;
    pub fn status(&self) -> SurfaceSyncStatus;
    pub fn publish_operations(&self, operations: &[SyncOperation]);
    pub async fn drain_mailbox(&self) -> DesktopResult<MailboxDrainResult>;
    pub async fn stop(&self) -> DesktopResult<()>;
}
pub struct DesktopServices { /* command-facing use cases */ }
impl DesktopServices {
    pub async fn start(dependencies: ServiceDependencies) -> DesktopResult<Self>;
    pub async fn query_history(&self, query: HistoryQuery) -> DesktopResult<HistoryPage>;
    pub async fn paste(&self, request: PasteExecuteRequest) -> DesktopResult<PasteResult>;
    pub async fn update_shared_settings(&self, patch: SharedSettingsPatch) -> DesktopResult<SharedSettings>;
    pub async fn stop(&self) -> DesktopResult<()>;
}
```

`SyncOptions` consumes `Arc<dyn HistoryStore>`, `Arc<ProfileCrypto>`, pairing state, endpoint/config paths and a link-secret protector; `ServiceDependencies` adds clipboard/paste/OCR/preview/key-store/event adapters. `PairingService` supplies `start/cancel/approve/reject/revoke/handle_pair_request/handle_key_session`. Services expose one typed use case per command. `clipboard_desktop::ipc::authorize(surface, channel, request)` always runs first; `EventSink` carries only typed events, never caller-supplied event names or destinations. Repository mutations, pairing decisions and shared/desktop settings edits each serialize in their own existing TS order; do not hold a global mutex across clipboard/network/worker work. Crypto jobs snapshot keys and lock generation and recheck generation before releasing results or installing keys, so concurrent lock cannot be undone by an earlier unlock/decrypt.

### Third-party crate choices

Pin compatible semver ranges centrally in `[workspace.dependencies]`; lock the resolved graph in `Cargo.lock`. These are explicit picks, not a menu:

| Need | Chosen crate(s) and exact use |
|---|---|
| AEAD / KDF / digest / MAC | `aes-gcm` AES-256-GCM; `pbkdf2` + `sha2`; `hkdf` + `sha2`; `hmac` + `sha2`; `zeroize` for key/plaintext buffers. Use the versions already selected by the native-host workspace where compatible, so Cargo shares implementations. Parameters below are protocol, not tunable. |
| Key handoff / mailbox | `p256` with `ecdsa`, `ecdh`, `pkcs8`; signatures are fixed 64-byte IEEE-P1363 `r` concatenated with `s`, not DER. `x25519-dalek` (`static_secrets`) for deterministic recipient derivation/opening; call the existing host `mailbox::seal_record` for sealed writes. |
| Encoding / data | `base64` writes `URL_SAFE_NO_PAD`; use standard padded base64 inside legacy SafeStorage JSON/Local State. `serde_json` with `preserve_order`, `indexmap`, and the **existing** `clipboard_manager_host::json` writer (`ryu-js`, ECMAScript key order and lossless UTF-16 handling). Do not create a second compact JSON encoder. `image` enables PNG/JPEG/WebP; other currently accepted clipboard input formats must remain decodable by a platform adapter rather than being silently dropped. |
| Link preview | `reqwest` async with `rustls-tls`, `url`; reject redirects entirely, matching `redirect:"error"` (`link-preview-service.ts:186-208`). Resolve and reject blocked addresses before a request, pin the validated address, omit credentials/referrer and disable cache/cookies. Preserve URL privacy stripping and all `LINK_PREVIEW_LIMITS` (`src/shared/link-preview.ts:24-43,83-160`): 512 KiB HTML, 4 MiB image, 256 KiB icon, 6 s timeout, 4096 max source dimension/16M pixels and existing cache/output limits. |
| Tauri v2 | Pin the Tauri 2.12 API family used here; `tauri-plugin-global-shortcut`, `tauri-plugin-single-instance`, `tauri-plugin-dialog`; tray is built-in `tauri::tray::TrayIconBuilder` with the `tray-icon` feature, not a separate official plugin. `clipboard-win` on Windows for native formats/CF_HDROP; `arboard` on Linux. No clipboard plugin is exposed to webviews. |
| Platform/text support | Reuse `native-dpapi`; native effects via `windows`/`raw-window-handle` and `native/win-helper`; `tokio` for async/blocking workers. Use `unicode-normalization` for NFKC and bundled-data `icu_casemap`/`icu_locale_core` for locale lowercase; inject the platform's resolved default locale into query options and fixtures. Preserve full JS custom regex syntax/flags (`category-rule.ts:12-48`, `category-engine.ts:28-32`) with `rquickjs` RegExp/data-only context, no OS/network/module globals. Do not substitute Rust `regex`, partial-syntax `regress`, ASCII lowercase or a runtime model/data download. |

Custom category matching constructs each RegExp with lastIndex zero per rule/item; a compiled-cache implementation must reset that state rather than accidentally retain `g`/`y` cursor state. Validation preserves the allowed `d,g,i,m,s,u,y` flags and rejects duplicates/invalid patterns exactly as `new RegExp` does. The `rquickjs` context receives only data/RegExp constructors; it is not a JS port of the Electron backend.

**OCR decision: Tesseract.js in a hidden, app-local Tauri webview.** Bundle the checked-in worker/WASM/English+Italian traineddata from `src-bex/assets/ocr/`; use `src-bex/ocr-offscreen.ts:13-20` options (`ita+eng`, `OEM.LSTM_ONLY`, local worker/core/lang paths, `workerBlobURL:false`, `cacheMethod:"none"`, gzip). Rust owns queue/commits; worker owns recognition only. Rust calls a fixed worker `submit` function using `WebviewWindow::eval` with JSON-serialized job ID/image data URL, only after local page-load completion. No OCR image travels on the seven public events. Private `ocr_complete(job_id, reply)` accepts heartbeat/result/failure only from the current `ocr-runtime` handle and a pending job, validates result ≤20,000 UTF-16 units, and resolves its one-shot waiter. Worker gets only that command permission, no event-listen/emit/history/filesystem/shell access. CSP allows local assets/workers/WASM and denies remote URLs/download fallback; retain queue heartbeat/cancellation/backoff behavior from `ocr-queue.ts`. Do not choose Windows.Media.Ocr (installed-language/platform mismatch) or `ocrs` (different models/accuracy/new asset supply). Offline E2E blocks outbound network and confirms bundle-only asset loads.

## 2. `src-electron` parity map

“Port” means Rust owns desktop behavior and durable/native effects; “webview” means keep renderer-only code. Files are grouped only when they share one target module; every inventoried code file is named. Pure algorithms should retain their semantics and get TS-generated vectors, not remain authoritative only in the webview.

| Current source module/files | Target and disposition | TS parity source |
|---|---|---|
| `src-electron/electron-main.ts` | Replace with `src-tauri/src/main.rs`, `lib.rs`, `services` composition and app lifecycle. | `electron-main.ts:34-154`; `runtime/app-runtime.ts`. |
| `src-electron/electron-preload.ts` | Remove Electron preload; replace with `src/desktop-bridge/tauri.ts` while retaining the exact `window.clipboardDesktop` facade. | `electron-preload.ts:92-149,405-441`; `src/types/electron.d.ts:30-34,92-213`. |
| `src-electron/global-shortcuts.ts` | Port policy to `desktop-services::shortcuts`; implement registrations with `tauri-plugin-global-shortcut`; suspend while Settings is focused. | `global-shortcuts.ts`; `runtime/app-runtime.ts:2188-2260`. |
| `src-electron/electron-env.d.ts`, `electron-flag.d.ts` | Remove Electron declarations; replace only needed build flags with Tauri/Vite/Rust cfg declarations. No native module. | Their current imports/usages; `electron-main.ts:96-119` for first-run/E2E flags. |
| `src-electron/app-icons/app-icon-service.ts` | `desktop-platform::app_icons`; cache policy stays, icon lookup/PNG generation is platform code. | `app-icon-service.ts`; runtime caller in `app-runtime.ts`. |
| `src-electron/clipboard/clipboard-watcher.ts`, `clipboard-capture.ts`, `source-app.ts`, `write-suppression.ts` | `desktop-platform::clipboard` polling/capture/source classification/HMAC fingerprint/dedup/suppression, with `desktop-services` committing accepted captures. | Same named TS files; `clipboard-capture.ts:14-22` and `runtime/app-runtime.ts` composition. |
| `src-electron/clipboard/file-capture.ts`, `file-clipboard.ts`, `windows-clipboard-reader.ts` | `desktop-platform::clipboard::files`; Rust Windows reader/writer handles CF_HDROP and other native formats. | Same named TS files and `tests/unit/electron/{file-capture,file-clipboard,windows-clipboard-reader}.test.ts`. |
| `src-electron/clipboard/thumbnail-generator.ts` | `desktop-platform::images`, called by `desktop-store` via `ThumbnailGenerator`; keep dimensions/byte limits. | `thumbnail-generator.ts`; `src/shared/image-dimensions.ts`. |
| `src-electron/crypto/profile-crypto.ts` | `desktop-crypto::profile`; authoritative master key, wrapping slots, lock/unlock, repository codec, clip ID and sync-body crypto. | `profile-crypto.ts`; `src/shared/{crypto-envelope,clip-identity,passphrase-policy,sync-contracts}.ts`. |
| `src-electron/crypto/windows-key-store.ts` | `desktop-contracts::ports::KeyStore` plus `desktop-platform::windows::LegacySafeStorageKeyStore`; reuses `native-dpapi` to unwrap the legacy OSCrypt key but preserves the outer SafeStorage `v10` format and `Local State`. Other platforms fail closed for this store. | `windows-key-store.ts:7-16,78-143`; §3 SafeStorage format and Windows cross-read fixture. |
| `src-electron/crypto/pairing-service.ts` | Pairing state orchestration in `desktop-sync::pairing`; crypto primitives stay in `desktop-crypto::handoff`; persisted state through store atomic JSON. | `pairing-service.ts`; `src/shared/key-handoff.ts`, `pairing-contracts.ts`. |
| `src-electron/diagnostics/diagnostics-service.ts` | `desktop-services::diagnostics`; preserve allowlist/redaction and bounded snapshots; app supplies state and export file path. | `diagnostics-service.ts`; `tests/security/log-audit.test.ts`. |
| `src-electron/drag/image-drag-service.ts` | `desktop-platform::drag`; create private temp image, native drag; temporary file cleanup stays in Rust. | `image-drag-service.ts`; `src/shared/history-drag.ts` and `paste-contracts.ts`. |
| `src-electron/install/first-run.ts`, `profile-setup-window.ts` | `desktop-services::setup` + root setup WebviewWindow; only setup commands pass authorization while profile creation is active. UI remains `#/first-run`. | `first-run.ts`, `profile-setup-window.ts:18-120`, `src/pages/FirstRunPage.vue`. |
| `src-electron/install/profile-migration.ts` | `desktop-store::migration`; read legacy profile/history, stage and publish atomically. | `profile-migration.ts`; `tests/unit/electron/profile-migration.test.ts`. |
| `src-electron/install/native-host-registration.ts` | `desktop-platform::native_host` Windows registry/filesystem/process adapter; re-register packaged host at startup, never from renderer. | `native-host-registration.ts`; `electron-main.ts:100-111`; native host manifest protocol. |
| `src-electron/ipc/channels.ts`, `register-handlers.ts`, `validate.ts` | Contract enum/validators in `desktop-contracts`; fixed Rust command adapters and label authorization in `src-tauri/src/ipc.rs`. Move the pure TS channel/validator definitions into `src/desktop-bridge/{channels,validation}.ts` at final cutover; do not leave runtime imports pointing into deleted Electron code. | `channels.ts:11-80`, `register-handlers.ts:111-116,244-250,652-676`, `validate.ts`; complete command matrix below. |
| `src-electron/link-preview/saved-link-preview.ts`, `link-preview-service.ts` | `desktop-platform::link_preview` fetch + `desktop-store` persisted-value parser/cache. Preserve SSRF/privacy policy, **redirect rejection**, image/response limits and negative cache behavior. | Same named TS files; `src/shared/link-preview.ts:24-43,83-160`; `link-preview-service.ts:149-208`. |
| `src-electron/ocr/recognizer.ts`, `recognition-worker.cjs`, `tesseract-node-entry.cjs` | `desktop-contracts::ports::OcrEngine`, `desktop-services::ocr_queue`, and app-owned hidden-webview adapter. Delete Node/CJS runtime workers only after local Tesseract parity. | `recognizer.ts`, the two CJS files, `src-bex/ocr-offscreen.ts:1-39`, checked-in `src-bex/assets/ocr/*`. |
| `src-electron/paste/target-capture-service.ts`, `overlay-lease-coordinator.ts` | `desktop-platform::target` + `desktop-services::overlays`; preserve lease identity, monitor/caret, expiry and focus restore semantics. | Same named TS files; `src/shared/desktop-overlay.ts`, `paste-contracts.ts`. |
| `src-electron/paste/paste-transaction-service.ts`, `paste-runtime-composition.ts`, `paste-diagnostics.ts` | `desktop-services::paste` transaction/restore and multi-copy orchestration; `desktop-platform` supplies effects. | Same named TS files; `src/shared/{paste-contracts,multi-paste,quick-paste}.ts`. |
| `src-electron/paste/adapters/paste-target-adapter.ts`, `windows-keystroke-adapter.ts` | `desktop-platform::PastePort` and Windows injection adapter; keep a mockable interface for deterministic Rust tests. | Same named TS files; `tests/unit/electron/windows-keystroke-adapter.test.ts`. |
| `src-electron/renderer/tooltip-entry.tsx`, `DesktopTooltipShell.tsx`, `armory-entry.tsx`, `QuickSettingsDrawer.tsx`, `electron-surface-client.ts`, `electron-armory-client.ts`, `desktop-overlay.css`, `css-inline.d.ts`, `tsconfig.json` | Keep/reuse in Preact webviews; only client transport changes to `window.clipboardDesktop` implemented by the Tauri bridge. | Same files; `src-bex/history-panel/*`, `src-bex/quick-armory/*`; no Rust duplicate of presentation. |
| `src-electron/repository/types.ts`, `file-layout.ts`, `atomic-file.ts`, `recovery.ts`, `encryption-migration.ts`, `desktop-history-repository.ts` | `desktop-store::{types,layout,atomic,recovery,migration,repository}`. This is the Rust system of record; no legacy TypeScript backend remains after complete cutover. | Same named files; `desktop-history-repository.ts:2349-2553,3965-3998`; `file-layout.ts:45-212`; `atomic-file.ts:22-105`. |
| `src-electron/runtime/app-runtime.ts` | Replace with `desktop-services` composition plus `src-tauri/src/{lib,windows,events,ipc}.rs`; own lifecycle/ordering in Rust, never reproduce Electron in another TS main process. | `app-runtime.ts:2320-2443`, `electron-main.ts:34-154`; current component composition in `app-runtime.ts`. |
| `src-electron/sync/desktop-endpoint.ts`, `local-ipc-server.ts`, `desktop-link.ts`, `desktop-sync-service.ts` | `desktop-sync::{endpoint,local_link,service}`; retain exact endpoint derivation, frame byte order, HMAC proof and message schema. | Same named TS files; `src/shared/native-protocol.ts`, `sync-contracts.ts`. |
| `src-electron/sync/mailbox.ts` | Mailbox admission/storage in `desktop-store::mailbox`; `desktop-sync` owns delivery/ack policy; native host reuses the same crate. | `mailbox.ts`; `src-electron/sync/mailbox-seal.ts`; `src/shared/sync-contracts.ts`. |
| `src-electron/sync/mailbox-seal.ts` | `desktop-crypto::mailbox_seal`, shared by desktop and host. | `mailbox-seal.ts:23-171`. |
| `src-electron/testing/e2e-target-adapter.ts` | Rust test-only `FakePastePort`/target adapter in crate tests; production binary cannot select it from an untrusted request. | `e2e-target-adapter.ts`; `tests/e2e-electron/*`. |
| `src-electron/tray/tray-controller.ts` | Keep menu state/policy in `desktop-services::tray`, adapt to built-in Tauri tray icon/menu. | `tray-controller.ts`; `src/shared/surface-client.ts`. |
| `src-electron/windows/tooltip-window.ts`, `armory-window.ts`, `settings-window.ts`, `overlay-toggle.ts` | Port pure placement/controller rules to `desktop-platform::window_geometry` and app `windows.rs`; Tauri owns actual windows/events. | Same named files; detailed bounds in `tooltip-window.ts:50-117,198-263`, `armory-window.ts:21-105,140-198`, `settings-window.ts:1-142`. |
| `src-electron/icons/icon.png`, `.ico`, `.icns` | Bundle existing assets through Tauri config; not Rust modules. | Same binary assets and existing application icon configuration. |

### Main-process `src/shared` and `src-bex` parity map

The exact main-process shared set and the three BEX imports are enumerated in `local://tauri-map.md:143-173`. These are ports/contracts, not imports from Rust; the TS files remain the golden behavior while the extension/webview continues using them.

| TS parity source | Rust target/disposition |
|---|---|
| `src/shared/types.ts`, `history-repository.ts`, `history-query.ts` | `desktop-contracts::history`; serde DTOs exactly mirror summary/payload/thumbnail/query/page fields. |
| `src/shared/data-contracts.ts`, `history-engine.ts` | `desktop-contracts::history::{validation,normalization}`; canonical content, retention and import rules. |
| `src/shared/clip-identity.ts` | `desktop-crypto::clip_id`; HKDF/HMAC details in §3. |
| `src/shared/desktop-settings.ts` | `desktop-contracts::settings` defaults/normalization plus `desktop-services::settings` serialized persistence/update behavior. |
| `src/shared/quick-slots.ts`, `quick-armory.ts`, `quick-paste.ts` | `desktop-contracts::{quick_slots,armory}` and `desktop-services::quick_paste`; UI layout may remain TS, slot/paste decisions are authoritative in Rust. |
| `src/shared/category-engine.ts`, `category-rule.ts` | `desktop-contracts::category` validation and matching on capture/import. |
| `src/shared/passphrase-policy.ts` | `desktop-crypto::passphrase_policy`; preserve exact normalization, errors and accepted limits. |
| `src/shared/crypto-envelope.ts`, `key-handoff.ts` | `desktop-crypto::{repository_envelope,handoff}`; wire-critical parity. |
| `src/shared/sync-contracts.ts`, `sync-merge.ts` | `desktop-contracts::sync::{types,hlc,merge}`; store and sync share one reducer. |
| `src/shared/native-protocol.ts`, `pairing-contracts.ts` | `desktop-contracts::{native_protocol,pairing}`; Rust native host and desktop compile against these. |
| `src/shared/surface-client.ts` | `desktop-contracts::surface_events` plus webview-side surface clients remain TS. |
| `src/shared/paste-contracts.ts`, `desktop-overlay.ts`, `multi-paste.ts` | `desktop-contracts::{paste,overlay,multi_paste}` with native effects in `desktop-platform`. |
| `src/shared/derived-image.ts`, `link-preview.ts`, `image-dimensions.ts` | `desktop-contracts::derived_image` validation; `desktop-platform::{link_preview,images}` for network/decode. |
| `src/shared/ocr-queue.ts` | `desktop-services::ocr_queue`; queue lifecycle is Rust, recognition worker is hidden local webview. |
| `src/shared/version.ts` | Build-time Rust package version for diagnostics/protocol metadata. |
| `src/shared/history-date.ts` | Keep in webview only; renderer formatting has no main-process trust boundary. |
| `src-bex/history-query-service.ts` | `desktop-store::query`; preserve catalog caching, query normalization, stale-revision reset, filters/facets, pages and response. |
| `src-bex/history-search-engine.ts` | `desktop-store::search::corpus`; preserve metadata corpus, NFKC + locale-lowercase normalization, stable document ordering. |
| `src-bex/history-search-trigram.ts` | `desktop-store::search::trigram`; preserve persisted engine version `trigram-v2`, query ranking and derived-index behavior. Do not switch to unselected Fuse/hybrid alternatives. |

`src/shared/history-date.ts` and renderer-only BEX modules (`history-panel`, `tooltip`, `quick-armory`, `ui`) stay in the webview; the inventory identifies them as presentation, not Rust inputs (`local://tauri-map.md:161,173`).

The query port must also carry over the **transitive** helpers actually imported by `history-query-service.ts:1-15`: `src/shared/history-view.ts` category/filter matching and `executable-identity.ts` normalization, plus `category-engine.ts`'s `code-detector.ts` language inference (`category-engine.ts:1-3`). Do not port the unused Fuse/hybrid search alternatives merely because `history-view.ts` also exposes browser-only helpers.

## 3. Byte and behavioral compatibility rules

### JSON bytes and field order

Parity is byte-level; equal parsed JSON is insufficient. There are **three distinct JSON formatting paths**. `writeAtomicJson` is compact plus one UTF-8 LF (`src-electron/repository/atomic-file.ts:95-105`); `ProfileCryptoService.encode`/`encodeRepositoryEnvelope` is also compact plus LF (`profile-crypto.ts:473-488`; `src/shared/crypto-envelope.ts:226-230`). But the repository's private `encodeJson` is **indent-2 pretty JSON plus LF** (`desktop-history-repository.ts:4452-4453`): it is used by legacy/no-codec plain envelopes (`:858-876`), plain transaction journals (`:2351-2379`) and the `documentsDigest` input (`:3806-3809`). Native-host plain incoming mailbox records and sealed records are compact with **no LF** (`sync/mailbox.ts:106-124`; `mailbox-seal.ts:76-84`). AAD/transcripts are compact with no LF. `CURRENT` is generation text plus LF (`desktop-history-repository.ts:2431-2436`). Implement named compact/pretty/raw encoders and fixture every callsite; never normalize an existing envelope before verifying its stored digest.

`manifest.json` order is `createManifest`'s `schemaVersion,profileId,committedGeneration,revisionVector,cipherSuite,kdf,keyVersion,wrappingSlots[,mailboxKey]` (`desktop-history-repository.ts:3965-3998`). Generation catalog order is constructed at `:1218-1230` and typed at `repository/types.ts:182-201`; snapshot order is `schemaVersion,revision,mediaRevision,entries` (`:4004-4010`); each entry is `createHistoryCatalogEntry` order (`src/shared/history-repository.ts:101-128`). `COMMITTED` order is `schemaVersion,generation,previousGeneration,revision,files,counts` (`desktop-history-repository.ts:2525-2542`); digest entries are `sha256,byteLength` (`:4435-4436`) over actual stored envelope bytes. Search index order is `version,revision,documents,documentsDigest` (`:3794-3809`), with SHA-256 of **pretty JSON+LF** documents. Plain/encrypted envelope and AAD field order is `crypto-envelope.ts:21-54,152-170`. Optional `undefined` fields are omitted, explicit null remains null; numeric array-index object keys sort first numerically, then ordinary keys retain insertion order.

Use `serde_json` `preserve_order`/`IndexMap` for model values, but always pass wire/persistence bytes through the native-host codec (`native/host/src/json.rs:1-4,8-60,84-88`). It already uses `ryu-js` for JavaScript Number formatting (`1.0`→`1`, `-0`→`0`, fixed/exponent thresholds), numeric-key ordering and JSON escaping. Add the indent-2 style to that shared writer in Slice 1; reuse its escaping/number logic instead of serde's pretty formatter. Its internal U+FDD0 escape convention preserves unpaired UTF-16 code units; actual U+FDD0 is doubled and the marker **must never leak** to disk/IPC. Contract constructors encode native Unicode exactly once, and string length/ordering/hash helpers consume `json::utf16`, not Rust byte length or raw marker text. Do not use `BTreeMap` or plain `serde_json::to_string` for persisted/authenticated bytes. Preserve TS numeric acceptance: raw query fields/HLC wallTime may be finite f64; only fields whose TS parser demands integers/safe integers get those checks. Locally created counters must stay safe integers. Include numeric formatting, literal U+FDD0, lone surrogates, astral characters and optional/null vectors.

The repository's legacy plain manifest is accepted in its four-field form (`schemaVersion`, `profileId`, `committedGeneration`, `revisionVector`); keep parsing it as plain instead of rewriting or quarantining a valid existing profile (`desktop-history-repository.ts:147-162,3852-3866`). Host registration manifests are a distinct format: Chromium/Firefox registration JSON is pretty-printed (2 spaces) with LF (`install/native-host-registration.ts:112-122`). Endpoint descriptor JSON is also pretty-printed with LF (`sync/desktop-endpoint.ts:100-102`); do not reuse compact profile encoders for these.

| Durable artifact | Exact location / format and parity source |
|---|---|
| Legacy app root | Continue the existing Electron `userData` root selected by product name `ClipBoard Manager` (`package.json:2-5`, `runtime/app-runtime.ts:1730-1734`), not Tauri's new bundle-identifier directory. Resolve and fixture the installed Windows `%APPDATA%/ClipBoard Manager` path and explicit test profile override before opening a store. Never silently initialize an empty profile beside an existing one. |
| Profile + local settings | Repository is `<userData>/profile`; surface-local settings are `<userData>/settings/desktop.json`, compact+LF, default/object order from `src/shared/desktop-settings.ts:112-136`. Shared settings remain generation envelopes and sync operations. `DesktopSettingsService` preserves nested shortcut merge, registration gate and rollback when file write fails (`app-runtime.ts:884-902,996-1088`). |
| Onboarding | `<userData>/onboarding.json` ordered `{version,completedAt,browserPairing}`, compact+LF; persisted before Phase-A manifest so an interrupted create still resumes Phase B (`install/first-run.ts:20-32,48-79,110-116`). No onboarding file means a pre-onboarding profile, not a mandatory reset. |
| Pairing | `<userData>/pairing/pairing.json` (`app-runtime.ts:1617-1619`); ordered `{schemaVersion,generation,identity,pairings}`, identity `{id,publicKey,wrappedPrivateKey}`. Protected PKCS#8 purpose is `clipboard-manager/pairing/desktop-identity/{id}`; preserve browser identity public keys, fingerprints, timestamps and revoke-generation semantics (`crypto/pairing-service.ts:37-70,129-168`). |
| Endpoint config | `CLIPBOARD_NATIVE_HOST_CONFIG_DIR` override; otherwise Windows `%LOCALAPPDATA%/ClipBoardManager/native-host`, other platforms `~/.clipboard-manager/native-host` (`sync/desktop-endpoint.ts:15-33`). `desktop-endpoint.json` is indent-2+LF, ordered `schemaVersion,profileId,profileRoot,profileMode,endpoint[,mailboxPublicKey],mailboxQuotaBytes` (`:35-102`). |
| Socket + secret | SHA-256 of Node-style resolved absolute profileRoot, hex first 16 chars; Windows pipe path is `\\.\pipe\clipboard-manager-{id}` (literal path, not a JS-escaped string), Unix `desktop-{first8}.sock` in config dir (`desktop-endpoint.ts:48-56`). `desktop-link.secret` is protected/raw **bytes**, not JSON/base64; 32-byte per-start secret, distinct DPAPI entropy below (`:115-193`; `local-ipc-server.ts`). Preserve path spelling/case resolution: symlink canonicalization/case changes can change the endpoint. |
| Mailbox | Host plain incoming `<safe(actorId)>/<safe(operationId)>.json`, compact/no LF. Encrypted name is base64url of SHA-256 over UTF-8 of these four lines joined by one LF, **no final LF**: `clipboard-manager/mailbox-name/v1`, profileId, actorId, operationId; append `.sealed`. Desktop `.envelope`/outgoing `.json` formats remain separate. `.admission.lock` contains decimal PID; wait 5s, stale 30s, retry 20ms, never steal from live owner; quota 512 MiB (`mailbox.ts:48-82,106-146`; `desktop-endpoint.ts:18`). |

The local link and native messaging use four-byte **little-endian UTF-8 byte lengths**, compact JSON with no LF, not JS character lengths. Link auth nonce is 32 random bytes/base64url, auth deadline 5s; frame cap is `MAX_TRANSFER_BYTES + 64 KiB` (`desktop-link.ts:23-59,148-155`). Reuse `native/host/src/protocol.rs` frame/chunk parser/serializer, `endpoint::Descriptor` and link proof logic, while keeping the frozen `src/shared/native-protocol.ts` message/error/chunk rules as the cross-language oracle.

### Crypto byte formats and parameters

| Protocol / TS source | Rust MUST match |
|---|---|
| Profile metadata / `src-electron/crypto/profile-crypto.ts:51-56,176-284,748-790,1030-1099` | Master/mailbox key 32 bytes each. New KDF: PBKDF2-HMAC-SHA-256, random salt 16 bytes, 210,000 iterations, 32-byte output. Read persisted iteration count after existing validation, never assume all old profiles used the new default. AES-GCM wrapping nonce 12/tag 16; slot bytes are nonce, then ciphertext, then tag, encoded base64url. AAD is `clipboard-manager/profile/{profileId}/key/{kind}/{slotId}` UTF-8. Preserve passphrase/recovery/windows-dpapi slot order, separate protected mailbox key, key version and errors. Passphrase creation policy is 8–1024 Unicode code points with nonblank content, distinct from IPC's 4096 UTF-16-unit raw cap (`passphrase-policy.ts:1-36`). Recovery key is 40 symbols grouped 8×5 (`install/first-run.ts:81-95`); normalization uppercases/removes whitespace/dashes and groups five symbols, with the existing raw-secret fallback during recovery unlock. |
| Repository envelopes / `src/shared/crypto-envelope.ts:4-6,21-54,85-170,173-244`; `profile-crypto.ts:803-915,1120-1153` | Schema 1; plain `{schemaVersion,mode:"none",authentication,body}`; encrypted `{schemaVersion,mode:"aes-256-gcm",keyVersion,nonce,ciphertext,aad}`. AES-GCM 32-byte key/12-byte nonce/16-byte appended tag. AAD order `profileId,recordType,recordId,objectRevision,keyVersion,schemaVersion`; encrypted recordId is **base64url(SHA-256(UTF16LE(recordType + NUL + originalId)))**. Encrypt ordered inner `{recordType,recordId:<original>,objectRevision,body}`, not only body. Verify outer hash and inner original identity/type/revision, profile and key version. |
| Key handoff / `src/shared/key-handoff.ts:16-28,87-110,159-207,209-336` | Version `clipboard-manager/key-handoff/v1`; P-256 ECDSA/SHA-256 identity, P-256 ECDH ephemeral, SPKI public/PKCS#8 private DER, P1363 signature. Request transcript array `[version,"request",profileId,pairingId,browserEphemeralKey,nonce]`; reply exact nine-element array at `:165-178`, compact JSON. Nonce 16 bytes, TTL 5min. HKDF-SHA-256 salt decoded nonce; info is UTF-8 of version/profileId/pairingId/nonce joined by LF with **no final LF**, output 32 bytes. AES-GCM IV12/tag16, transcript AAD, wrapped IV+ciphertext+tag. Sign reply transcript then LF then wrappedKey text. Fingerprint first 80 SPKI SHA-256 bits, Crockford 4×4. Enforce signature/profile/replay/expiry and constant-time code comparison. |
| X25519 mailbox sealing / `src-electron/sync/mailbox-seal.ts:23-32,39-45,48-84,90-170` | Format `clipboard-manager-sealed-mailbox`, version 1. Recipient private key = HKDF-SHA-256(mailboxKey, empty salt, info `clipboard-manager/mailbox-seal/v1/x25519`, 32 bytes). Ephemeral X25519; content key = HKDF-SHA-256(shared, salt concatenating ephemeralPublic then recipientPublic, info `clipboard-manager/mailbox-seal/v1/aes-256-gcm`, 32 bytes). AAD UTF-8 `{format}/{version}/{profileId}`. Nonce 12/tag 16 appended to ciphertext. Ordered JSON fields `format,version,profileId,ephemeralKey,nonce,ciphertext`, compact/no LF, unpadded base64url. Reject extra/missing fields/mismatched profile/tampering. Reuse host `seal_record`; crypto implements recipient derivation/open. |
| Clip IDs and local link / `src/shared/clip-identity.ts:20-50`, `src-electron/sync/desktop-link.ts:47` | Encrypted clip ID key = HKDF-SHA-256(master, empty salt, info `clipboard-manager/clip-id/v1`, 32 bytes); plain key literal is `clipboard-manager/clip-id/v1/plain-profile`. ID = `c-` + base64url-no-pad of first 16 bytes HMAC-SHA-256(key, UTF-8 `${type}\n${normalizeContent(content,type)}`). Link proof = HMAC-SHA-256(secret, UTF-8 `${role}\n${serverNonce}\n${clientNonce}`), base64url. Preserve constant-time proof comparison. |
| Windows key protection / `src-electron/crypto/windows-key-store.ts:78-143` | The JSON plaintext is `{v:1,purpose,key:<standard padded base64>}`; validate version and purpose. **Electron SafeStorage is not a raw DPAPI blob.** Its Windows `v10` wrapper and `Local State` key are specified immediately below. `native-dpapi` unwraps that AES key; never pass the complete `v10` value directly to raw DPAPI. Other platforms remain fail-closed, with fixture-only key stores for Linux tests. |
| Sync bodies and locked mailbox / `profile-crypto.ts:534-594,622-707` | Sync encrypted body is `{mode,keyVersion,nonce,ciphertext,aad}` without outer schemaVersion; AAD is `profileId,recordType,recordId:<targetId>,schemaVersion`, with **no objectRevision** and no hashed target ID. Encrypt only compact JSON body. Record type is clip/quick-slot/shared-setting as mapped at `:1102-1117`. Locked at-rest desktop mailbox envelopes instead use the separate protected mailbox key and the repository inner-record format; do not confuse these with host `.sealed` X25519 files. |

**Legacy SafeStorage compatibility implementation.** The repository uses Electron `^39.2.7` (`package.json:69`). Its [safe-storage binding](https://github.com/electron/electron/blob/v39.2.7/shell/browser/api/electron_api_safe_storage.cc) calls `OSCrypt::EncryptString`; [Electron preference initialization](https://github.com/electron/electron/blob/v39.2.7/shell/browser/browser_process_impl.cc) reads session-data `Local State`. The corresponding [Chromium Windows implementation](https://github.com/chromium/chromium/blob/142.0.7444.59/components/os_crypt/sync/os_crypt_win.cc) stores `os_crypt.encrypted_key` as standard base64 of ASCII `DPAPI` followed by a CurrentUser-DPAPI-protected random 32-byte AES key (no entropy); `EncryptString` writes ASCII `v10`, 12-byte nonce, AES-256-GCM ciphertext/tag with **empty AAD**. Implement this outer layer around the existing `{v,purpose,key}` JSON. Preserve/reuse the existing `Local State` key; missing/corrupt key with existing v10 secrets fails closed rather than generating a replacement that orphans mailbox/identity keys. New profiles may create that same legacy-compatible key entry. Keep Tauri webview session data in a separate directory so WebView2/WebKit does not overwrite legacy Local State. On Windows, cross-read existing Electron ciphertext and Rust ciphertext with the old binary under the same OS user.

Do not apply that wrapper to `desktop-link.secret`: `createSecretProtector` uses **raw** CurrentUser DPAPI with entropy UTF-8 `clipboard-manager/desktop-link/v1` (`sync/desktop-endpoint.ts:124-157`), while non-Windows development uses raw 32-byte secret plus private file permissions. Profile rotation/reset rewraps the same master key and changes manifest metadata without re-encrypting object files; locking increments a generation token and invalidates in-flight key operations.

Rust `p256` must encode WebCrypto signatures in fixed 64-byte P1363 form, not DER; test import/export SPKI/PKCS#8 bytes and cross-verify TS↔Rust signatures. AES-GCM failure is fail-closed and never returns partial plaintext. Never log passphrases, recovery keys, keys, plaintext records, decrypted mailbox bytes, or clipboard contents.

Writers always emit unpadded base64url, but readers must mirror the TS decoder rather than blindly using the strictest Rust default: `sync-contracts.ts:170-195` accepts optional trailing padding and does not reject nonzero unused trailing bits. Configure the base64 engine compatibly and fixture those cases. `key-handoff.ts`'s decoder and raw standard-base64 SafeStorage paths are separate contracts.

### Paths, atomic publication, HLC and merge

`src-electron/repository/file-layout.ts:50-117,119-212` is the path oracle. Implement `safe_segment` byte-for-byte: empty→`%00`; UTF-8 percent-encode every byte except lowercase ASCII letters, digits, `-._`; uppercase ASCII is encoded to avoid Windows case-fold collisions; percent hex is uppercase; encode trailing Windows space/dot; escape `.` and `..`; encode reserved Windows device stems (`CON`, `PRN`, `AUX`, `NUL`, `COM1..9`, `LPT1..9`); unpaired UTF-16 surrogates use `%UXXXX`; if encoded length exceeds 120 chars replace with `%H` + SHA-256 hex of the original UTF-16LE code units. Do not replace this with `Path::components`, lossy Unicode conversion, or percent-encoding library defaults. Directory/file layout names are also fixed: `manifest.json`, `CURRENT`, `generations/<segment>/{catalog.envelope,shared-settings.envelope,quick-slots.envelope,COMMITTED}`, `objects/{clips,thumbnails,link-previews}`, `derived/search`, `transactions`, `mailbox/{incoming,outgoing,ack,dead-letter}`, `recovery`.

For encrypted object directories use **hex** SHA-256 of UTF16LE(`recordType + NUL + originalId`) before `safeSegment`, while AAD uses base64url of the same digest (`profile-crypto.ts:1120-1153`; repository `objectSegment` at `desktop-history-repository.ts:2844-2849`). This hides clip IDs in `objects/clips`, `thumbnails`, and `link-previews`; hashing UTF-8 instead breaks existing encrypted paths.

Atomic profile writes follow `src-electron/repository/atomic-file.ts:22-105`: create private directories mode 0700, write an exclusive sibling temp file mode 0600, write+fsync file, rename over destination, then fsync parent; clean temp on failure. Directory fsync only ignores the TS-listed unsupported errors. `CURRENT` publication is the commit boundary. `desktop-history-repository.ts:2349-2481,2483-2553` writes journal → operations/objects → generation records/search → manifest → `COMMITTED` marker → `CURRENT` → journal cleanup/retention. Recovery on open validates manifest/current/marker/digests and repairs to the newest valid previous generation; port crash points, not only happy-path file writes. Use Windows replace semantics that are atomic for the target FS; test process-kill at every existing failpoint.

Encryption migration is the deliberate exception to the normal `CURRENT` commit boundary: `.encryption-stage` and `encryption-migration.json` stage `{targetGeneration,originalFiles,encryptedFiles}`, and **manifest publication** is its sole cutover. `recoverEncryptionMigration` decides which old/staged files to delete from manifest cipherSuite+generation, repairs CURRENT only after committed encryption, and removes staging/journal durably (`repository/encryption-migration.ts:5-12,39-70`; repository `:669-733`). Run it before crypto profile composition (`app-runtime.ts:1786-1817`). Fixtures cover both sides of that publication boundary and orphaned staging, not only normal transactions.

HLC and sync reducer are authoritative in `src/shared/sync-contracts.ts:3-7,104-131` and `src/shared/sync-merge.ts:82-90,102-133,170-217,328-497`; repository export/sort uses `desktop-history-repository.ts:609-645,852-856`. Rules: compare by wallTime, then counter, then ordinal actorId; a register accepts only a strictly newer clock (`>`), equal clocks do not overwrite. Revision vectors track each actor's max wallTime/counter. Local `nextLocalClock` chooses max(now,max wall); counter is zero when wall advances, otherwise max counter at that wall + 1 (`sync-merge.ts:374-389`). Per-clip content, delete, pin, language, OCR, snippet, setting, slot and replacement lineage have independent registers. A content upsert/replacement is blocked by newer content/delete clocks and carries forward newer metadata registers. `clip-replace` is one lineage operation, not delete+upsert; superseded lineage heads disappear independent of delivery order. Snippet tags are unique among live text-like clips: greatest HLC wins, tie chooses smaller clip ID; losers retain registers and can regain the tag when winner is deleted/replaced (`sync-merge.ts:287-347`). Quick slots sort by descending clock then slot number and enforce one item per slot set (`:391-410`). Operation IDs are deduplicated; export page order is HLC order; invalid shared-setting operations reject the whole desktop commit (the pure reducer skips the operation). Preserve operation body validation, decryption-before-merge, tombstone compaction only after all acknowledgements, and deterministic changed-ID order.

Actor-ID ordering is JavaScript string order; implement/test UTF-16 code-unit comparison if non-ASCII actor IDs are admitted (Rust UTF-8 byte ordering is not generally the same). Search uses normalized query and corpus NFKC + locale lowercase, exact-only queries below four normalized code points, `trigram-v2`, filters before ranking, revision mismatch resets offset to zero, stable tie-break is pinned desc/timestamp desc/document insertion order (`src-bex/history-query-service.ts:55-113`, `history-query.ts:12-85`, `history-search-engine.ts:52-115`, `history-search-trigram.ts:15-54`). Retain trigram index version; a search-engine swap is a storage migration, not a harmless optimization.

## 4. Golden fixtures and parity tests

Add `scripts/rust-fixtures/generate.ts` with `profile.ts`, `search.ts`, `merge.ts`, `envelope.ts`, `handoff.ts`, `ipc.ts`, `settings.ts`, `category.ts` producers. Run `npm exec tsx -- scripts/rust-fixtures/generate.ts --write` against the current TS implementation; import real source functions, never reimplement expected results. Commit output under `src-tauri/fixtures/` with provenance manifest (source revision, Node/Unicode/default locale, fixture schema and SHA-256 per file). Rust consumes static bytes without Node. `--check` byte-regenerates deterministic vectors and semantically verifies deliberately frozen random crypto vectors; ordinary checks do not refresh randomized signatures/DPAPI files.

| Fixture group | Produced by TS source | Required contents / Rust assertions |
|---|---|---|
| `plain-profile/` | `FileDesktopHistoryRepository`, `ProfileCryptoService.createPlain`, `atomic-file` | Real multi-generation profile with all clip types, deletes/pins/Undo, thumbnails/link previews, settings/slots/operations and a staged crash journal. Include compact codec-generated envelopes **and** legacy no-codec indent-2 envelopes/journals, legacy four-field manifest and exact COMMITTED/search digests. Copy fixtures to temp before mutations; assert unchanged file bytes. |
| `encrypted-profile/` | `ProfileCryptoService` + `FileDesktopHistoryRepository` with fixed entropy/time/IDs and fixture-only KeyStore | Plaintext crypto manifest metadata, encrypted objects/catalog/index, passphrase/recovery/windows slots, locked desktop mailbox envelope and host sealed operation. Only synthetic secrets. Commit portable AES/mock-KeyStore vectors; real Windows DPAPI interoperability is generated **per CI run under the same user**, not treated as a cross-machine decryptable golden blob. |
| `envelopes/` | `encodeRepositoryEnvelope`, `serializeRepositoryAad`, `ProfileCryptoService` | Plain/encrypted envelope bytes, exact AAD bytes, UTF-8/non-ASCII/control characters, optional/missing/null fields, wrong profile/type/id/revision/key version, bad nonce/tag/ciphertext. Compare exact raw bytes and reject cases. |
| `key-handoff/` | `src/shared/key-handoff.ts` | A checked-in valid P-256 request/reply with identity keys, exact transcripts, expiry and wrapped 32-byte key. Rust verifies/open; TS verifies Rust-generated reply. Randomized ECDSA/ephemeral output is verified semantically rather than expected to reproduce the same random signature; regenerate the golden file deliberately, not in ordinary test mode. |
| `sealed-mailbox/` | `src-electron/sync/mailbox-seal.ts` and `mailbox.ts` | Plain and encrypted mailbox file names, sealed record bytes, dedup/resend behavior, quotas, wrong profile and tampering. Assert exact JSON field order, no LF, path names and open result. |
| `searches/` | `HistoryQueryService` + `TrigramHistorySearchEngine` | Fixed repository snapshots/corpus, query, filters/category, offset/limit, expected revision, expected item IDs/pages/facets/reset/hasMore. Cover exact/fuzzy boundary, NFKC/case, Unicode, pinned/timestamp/document-order ties, deletion, stale index and `trigram-v2`. |
| `sync-merge/` | `mergeOperations`, `compareHybridLogicalClock`, repository operation export | Same operation set in forward/reverse/permuted delivery order and duplicates, equal wall/counter with actor ties, delete/upsert races, replacement chains and late upserts, metadata registers, snippet collision/deletion, quick-slot collisions, shared-setting validation, ack/tombstone compaction; assert normalized final replica state, revision vectors and sorted changed IDs. |
| `path-json/` | `safeSegment`, `writeAtomicJson`, repository serializer | Path vectors for uppercase/lowercase, separators, `%`, traversal, trailing dot/space, reserved Windows names, astral/unpaired surrogate, >120-char hash; JSON key order/newline/omission/null/numeric-looking keys and safe-number edge cases. |
| `ipc-settings-category/` | Actual `ipc/validate.ts`, settings/category normalizers and command allowlist | All 61 request/reply parser mappings, valid null/void/malformed/unknown keys, resource bounds, numeric normalization, settings nested merges/defaults/shortcuts, category regex flags/lookbehind/backreferences/Unicode properties and invalid patterns. Rust must preserve accept/reject/normalize outcomes, not only successful DTO parses. |

Use existing `DesktopHistoryRepositoryOptions` seams (`now`, `createId`, `cryptoProfile`, failpoints, `repository/types.ts:126-139`) and `ProfileCryptoServiceOptions.randomBytes` (`profile-crypto.ts:102-106`). Fixture KeyStore uses a fixed test wrapping key/nonce; never real user keys. Handoff production ephemeral keys are non-extractable: a fixture-process-only WebCrypto adapter supplies pre-imported fixed ECDH fixture keys to `generateKey`, while the real TS handoff functions still construct/sign/wrap/open. Save those fixture private inputs plus authentic output for Rust opening/TS reverse-opening; do not add production extractability flags. For real SafeStorage testing the TS generator launches an Electron test process with a private userData root; Electron writes Local State/v10 data, Rust opens/reprotects it, then that same Electron process/user reads Rust output. This Windows test is regenerated each run because DPAPI is user/machine-bound.

Rust unit suites consume committed fixtures without launching Node: `cargo test -p desktop-contracts`, `desktop-crypto`, `desktop-store`, `desktop-sync`, `desktop-platform`, `desktop-services`, then `cargo test --workspace`. For reverse interoperability, `cargo test -p desktop-store --test ts_interop -- --ignored` writes new/mutated plain+encrypted repositories to a named output path and invokes the TS reader or preserves that path for `npm exec tsx -- scripts/rust-fixtures/read-rust-output.ts -- <path>`. That reader opens **FileDesktopHistoryRepository** and checks IDs, pages, operations, exported JSON, recovery and crypto status with fixture keys. Rust consumes TS writes, TS consumes Rust writes, and unchanged files/digests compare raw bytes. Keep static vectors and a reproducible generator after cutover; retire only the old TS runtime dependency after preserving its expected outputs/provenance, never leave compatibility coverage as throwaway scaffolding.

## 5. IPC, capabilities and the `window.clipboardDesktop` bridge

### Transport and authorization

Map every existing channel to one fixed snake-case Tauri command. Each receives a native `WebviewWindow` plus `request_json: String`, **not** a caller-supplied channel: the bridge invokes `invoke<string>(fixedCommand, {requestJson: JSON.stringify(validatedRequest)})`. The JSON-text envelope lets the Rust lossless codec preserve JS lone surrogates; Tauri's ordinary serde JSON decoding cannot. Derive surface from immutable window label, verify the registered current window handle/generation and trusted document/role route, authorize before service work, parse/validate inner JSON, call the typed service, validate result, and return compatibility-encoded JSON text. The bridge JSON-parses and validates that text before resolving. For void commands Rust returns the fixed null representation and the bridge normalizes to `undefined`. Never expose generic invoke, filesystem, process or shell. `overlay:get-state` additionally enforces caller's own surface; setup commands additionally require active Phase A. Rust remains authoritative even if hostile JS bypasses the bridge.

Implement exact-label capability files and explicitly list them in `tauri.conf.json` (no wildcard/default capability). In `build.rs`, use `tauri_build::AppManifest::commands` for every fixed app command, generating app permissions; each surface capability grants exactly the `allow-<hyphenated Rust command>` IDs corresponding to its rows below. Setup grants only its two IDs; OCR grants only private `allow-ocr-complete`. Regular surfaces get `core:event:allow-listen`/`allow-unlisten`, **not `core:event:default`** (it also enables emit/emit-to); never grant event emission, general filesystem/shell/clipboard/dialog, shortcut or tray APIs to JS. Native Rust uses the plugins internally behind authorized commands. Overlay headers may get only `core:window:allow-start-dragging` when using `data-tauri-drag-region`. Rust label/route authorization remains a second mandatory check. Deny foreign navigation/popups with builder `on_navigation`/`on_new_window`, matching `app-runtime.ts:1882-1916`. See [Tauri capabilities and AppManifest commands](https://v2.tauri.app/security/capabilities/) and [core event permissions](https://v2.tauri.app/reference/acl/core-permissions/).

Mirror `src-electron/ipc/validate.ts` on Rust's trust boundary, not only in TS: exact request keys, enums, nullable/void cases, request and response shapes, serialized-input bound, plus existing per-channel parsers. Relevant concrete caps are `MAX_IPC_REQUEST_CHARS = 1 MiB` and JavaScript `.length` characters (`validate.ts:203-215`), `MAX_OPAQUE_ID_CHARS = 256`, passphrase 4096 and recovery key 256 (`:135-136,203-222`), link-preview `itemId` up to 512 (`:236-244`), bulk copy 500 (`src/shared/paste-contracts.ts:74-75`), history transfer 64 MiB characters (`validate.ts:592-599`), derived-image data URL 16 MiB (`src/shared/derived-image.ts:1-7`), app-icon PNG data URL 64 KiB (`validate.ts:400-409`). For normal invoke requests, count JSON UTF-16 code units after JS-compatible compact stringification (not UTF-8 bytes); history import uses its separate bound. `history:add-derived-image` has the separate image limit plus data-URL prefix (`register-handlers.ts:672-676`). Validate reply DTOs and events as strictly as requests. Preserve valid `null` versus void/`undefined` semantics; the bridge ignores the Tauri return for void commands. Stable error codes remain `INVALID_IPC_PAYLOAD` and existing domain codes.

Additional exact validator rules must be ported, not generalized into stricter serde integers: history query requires all seven keys plus optional expectedRevision; filter object requires date/pin/source/language/app/format, app length ≤4096 and format ≤32 with no NUL; raw token/offset/limit are finite numbers, then existing query normalization truncates/clamps limit 1–100 (`validate.ts:446-510`; `history-query.ts:63-85`). IDs ≤256 need nonblank content; image-drag and bulk IDs reject NUL. Bulk list is nonempty and ≤500; separator/source enums remain exact. OCR is ≤20,000; files ≤100, path/executable ≤4096, filename 255, extension/snippet tag 32, app name 160, window title 512 (`data-contracts.ts:204-264`). Pairing IDs match `[A-Za-z0-9_-]{8,64}` (`validate.ts:672-688`). Do not add `deny_unknown_fields` to legacy disk parsers that currently tolerate fields; apply it only where the corresponding TS parser uses exact keys. Test every parser's accept/reject/normalize result with TS-generated vectors.

### One Rust command per current channel

**Count correction:** the inventory says 58+2, but the actual `DESKTOP_IPC_CHANNELS` object at `src-electron/ipc/channels.ts:12-70` contains **59** regular channels, plus the two setup channels at `:78-79`: **61 public commands**. All are mapped below; none is dropped to force the stale count. The private OCR completion adapter is separate and is not part of the frozen desktop facade. Surface legend: T Tooltip, A Armory, S Settings, 1st active Phase-A setup; authorization source is `app-runtime.ts:2324-2424`.

| TS channel | Rust command | Request → response | Allowed label(s) |
|---|---|---|---|
| `history:query` | `history_query` | `HistoryQuery → HistoryPage` | T,S |
| `history:get-payload` | `history_get_payload` | `{id} → HistoryPayloadResponse` | T |
| `history:get-link-preview` | `history_get_link_preview` | `{itemId} → LinkPreview or null` | T,A |
| `history:get-thumbnail` | `history_get_thumbnail` | `{id} → HistoryThumbnailResponse` | T,A |
| `history:start-image-drag` | `history_start_image_drag` | `{id} → void` | T |
| `history:delete-items` | `history_delete_items` | `{ids} → HistoryMutation` | T |
| `history:restore-delete` | `history_restore_delete` | `{undoToken} → HistoryMutation` | T,S |
| `history:set-pinned` | `history_set_pinned` | `{id,isPinned} → HistoryMutation` | T |
| `history:update-language` | `history_update_language` | `{id,language} → HistoryMutation` | T |
| `history:set-ocr-text` | `history_set_ocr_text` | `{id,text} → HistoryMutation` | T |
| `history:replace-content` | `history_replace_content` | `{id,content} → HistoryMutation` | T |
| `history:add-derived-image` | `history_add_derived_image` | `{dataUrl} → HistoryMutation` | T |
| `history:set-snippet-tag` | `history_set_snippet_tag` | `{id,tag: string or null} → HistoryMutation` | T |
| `history:get-by-snippet-tag` | `history_get_by_snippet_tag` | `{tag} → ClipboardItem or null` | T |
| `history:get-app-icon` | `history_get_app_icon` | `{executable} → PNG data URL or null` | T,A |
| `history:get-file-availability` | `history_get_file_availability` | `{id} → boolean` | T,A |
| `history:get-quick-slots` | `history_get_quick_slots` | `{}` → `QuickSlotView[]` | T,S |
| `history:assign-quick-slot` | `history_assign_quick_slot` | `{slot,itemId,replace} → QuickSlotMutationResult` | T,S |
| `history:remove-quick-slot` | `history_remove_quick_slot` | `{slot} → QuickSlotMutationResult` | T,S |
| `history:get-armory-session` | `history_get_armory_session` | `{}` → `QuickArmorySession` | A |
| `settings:get-shared` | `settings_get_shared` | `{}` → `SharedSettings` | T,A,S |
| `settings:update-shared` | `settings_update_shared` | `Partial<SharedSettings> → SharedSettings` | T,S |
| `settings:get-desktop` | `settings_get_desktop` | `{}` → `DesktopSurfaceSettings` | T,S |
| `settings:update-desktop` | `settings_update_desktop` | `DesktopSettingsPatch → DesktopSurfaceSettings` | T,S |
| `settings:pick-ignored-app-executable` | `settings_pick_ignored_app_executable` | `{}` → absolute executable or null | S |
| `settings:get-ignored-app-icon` | `settings_get_ignored_app_icon` | `{executable} → PNG data URL or null` | S |
| `paste:execute` | `paste_execute` | `PasteExecuteRequest → PasteResult` | T,A |
| `clipboard:copy-item` | `clipboard_copy_item` | `PasteExecuteRequest → PasteResult` (copy only) | T |
| `clipboard:copy-items` | `clipboard_copy_items` | `CopyItemsRequest → PasteResult` | T |
| `clipboard:paste-items` | `clipboard_paste_items` | `CopyItemsRequest → PasteResult` | T |
| `shell:open-link` | `shell_open_link` | `{itemId} → {success,error?}` | T |
| `overlay:hide-tooltip` | `overlay_hide_tooltip` | `{}` → void | T |
| `tooltip:set-preview-open` | `tooltip_set_preview_open` | `{open} → void` | T |
| `overlay:hide-armory` | `overlay_hide_armory` | `{}` → void | A |
| `overlay:get-state` | `overlay_get_state` | `{surface} → OverlayState` | T,A (own surface only) |
| `overlay:open-settings` | `overlay_open_settings` | `{}` → void | T |
| `crypto:get-status` | `crypto_get_status` | `{}` → `{mode,locked,keyVersion}` | T,S |
| `crypto:unlock` | `crypto_unlock` | `{passphrase} → UnlockOutcome` | T,S |
| `crypto:lock` | `crypto_lock` | `{}` → void | S |
| `crypto:unlock-recovery` | `crypto_unlock_recovery` | `{recoveryKey} → UnlockOutcome` | S |
| `crypto:rotate-passphrase` | `crypto_rotate_passphrase` | `{currentPassphrase,nextPassphrase} → CryptoActionResult` | S |
| `crypto:prepare-encryption` | `crypto_prepare_encryption` | `{}` → recovery-key string | S |
| `crypto:enable-encryption` | `crypto_enable_encryption` | `{passphrase,recoveryConfirmation} → CryptoActionResult` | S |
| `crypto:reset-passphrase` | `crypto_reset_passphrase` | `{recoveryKey,nextPassphrase} → CryptoActionResult` | S |
| `settings:reset` | `settings_reset` | `{}` → void | S |
| `history:clear` | `history_clear` | `{}` → HistoryMutation | S |
| `history:export` | `history_export` | `{}` → JSON text | S |
| `history:import` | `history_import` | `{json} → {imported,skipped}` | S |
| `diagnostics:get` | `diagnostics_get` | `{}` → redacted record | S |
| `diagnostics:export` | `diagnostics_export` | `{}` → redacted export text | S |
| `sync:get-status` | `sync_get_status` | `{}` → `SurfaceSyncStatus` | T,A,S |
| `pairing:get-state` | `pairing_get_state` | `{}` → `DesktopPairingState` | S |
| `pairing:start` | `pairing_start` | `{}` → `{code,expiresAt}` | S |
| `pairing:cancel` | `pairing_cancel` | `{}` → void | S |
| `pairing:approve` | `pairing_approve` | `{pairingId} → DesktopPairingState` | S |
| `pairing:reject` | `pairing_reject` | `{pairingId} → DesktopPairingState` | S |
| `pairing:revoke` | `pairing_revoke` | `{pairingId} → DesktopPairingState` | S |
| `onboarding:get-state` | `onboarding_get_state` | `{}` → `DesktopOnboardingState` | S |
| `onboarding:complete` | `onboarding_complete` | `{browserPairing} → void` | S |
| `setup:generate-recovery-key` | `setup_generate_recovery_key` | `{}` → recovery-key string | 1st |
| `setup:create-profile` | `setup_create_profile` | `{mode:"plain"}` or `{mode:"encrypted",passphrase,recoveryConfirmation}` → `{success,error?}` | 1st |

`src-tauri/src/ipc.rs` owns the single fixed command registry; fixture tests compare it to all 61 source channels and to generated capabilities. `clipboard:copy-item` must never inject keystrokes. Static Tauri handlers for setup remain registered but fail authorization outside active Phase A; `ocr_complete` accepts only the current worker window and pending-job IDs.

### The seven events

Rust defines fixed `DesktopEvent` variants and validates before emit. Preserve the seven names/payloads from `app-runtime.ts:302-325` and the **current** event parsers at `src-electron/ipc/validate.ts:1360-1426` (the inventory's older line range has shifted). Tauri event payloads are compatibility-encoded JSON strings; `src/desktop-bridge/tauri.ts` decodes them to the exact original objects and runs the TS event parser before callbacks. No renderer emit permission is granted.

| Tauri event name | Payload | Consumer / rule |
|---|---|---|
| `history:invalidated` | `{type:"history-invalidated",revision:number}` | History commit; Tooltip and Armory refresh. |
| `quick-armory:invalidated` | `{type:"quick-armory-invalidated"}` | Slot/history changes; Tooltip, Armory and Settings slot refresh. |
| `settings:invalidated` | `{type:"settings-invalidated",namespace:"shared" or "surface"}` | Settings commit; regular surfaces reload relevant settings. |
| `lock-state:changed` | `{type:"lock-state-changed",locked:boolean}` | Crypto lock/unlock; all regular surface listeners. |
| `sync-status:changed` | `{type:"sync-status-changed",status:SurfaceSyncStatus}` | Sync status; all regular surface listeners. |
| `overlay-state:changed` | `{type:"overlay-state-changed",state:OverlayState}` | Overlay visibility/lease changes; each overlay filters its own surface. |
| `pairing:changed` | `{type:"pairing-changed"}` | Settings pairing card reloads pairing state. |

Broadcast to the same live regular windows as current `broadcast()`; do not send to setup/OCR windows. No arbitrary event name registration or listener injection.

### `src/desktop-bridge/tauri.ts`

Implement exactly `ClipboardDesktopApi` (`src/types/electron.d.ts:92-207`) and install it once before Preact mounts. Import only `invoke` and `listen`; expose none of them. Move existing pure TS channel/validator definitions to `src/desktop-bridge/{channels,validation}.ts` on cutover. A literal method/channel/command/parser table performs request validation, JSON-text transport, result parsing/validation and stable error normalization. Keep all methods, including `generateRecoveryKey/createProfile`, present for facade parity; only Rust's setup label/state gate authorizes them. Inject read-only `imageDragSupported` from Rust's actual native adapter, not `navigator` guessing. Each synchronous `on...` method returns a disposer immediately even though `listen()` resolves asynchronously: retain a disposed flag and call late `unlisten` if disposal raced registration; never deliver after disposal, and drain subscriptions on unload. UI clients retain the same Promise/method/event semantics. Bridge tests cover all 61 mappings, seven events, void/null, malformed replies, subscribe/dispose races, and absence of generic invoke from `window.clipboardDesktop`; backend tests still try direct unauthorized invokes.

## 6. Windows, overlays, tray and process behavior

Use Tauri `WebviewWindowBuilder` per role with a fixed trusted local route. Base webview security is no Node access, local-only CSP/assets, deny external navigation and new windows. `Window` lifecycle callbacks—not JS timers alone—drive focus/blur/close; Rust owns target leases and focus restoration.

| Window | Tauri options / exact behavior to preserve |
|---|---|
| Tooltip (`tooltip`, `#/tooltip`) | `inner_size(720,560)`, minimum 360×280, `visible(false)`, `focused(false)`, `decorations(false)`, `resizable(true)`, `skip_taskbar(true)`, `always_on_top(true)`, opaque `#11131a`. Lease monitor then cursor/first fallback; last-position per display, near-caret below/above, otherwise center; clamp to work area. Blur hides unless pinned/drag active/refocused during async check. Save bounds after 250ms. Preview expands up to 960×760 and restores bounds. Preserve sources `app-runtime.ts:1966-2011`, `tooltip-window.ts:50-117,198-335`; Rust owns timing, with supported webview background-throttling policy disabled. |
| Armory (`armory`, `#/armory`) | `800×360` standard / `1200×420` large, `visible(false)`, `decorations(false)`, `resizable(false)`, `skip_taskbar(true)`, `always_on_top(true)`, `transparent(true)`, `background_color(transparent)`. Bottom-center 20 px above **work-area** bottom by default; screen-center and near-caret supported; missing caret falls back to bottom-center; lease monitor then display fallback. On blur hide. Set opacity 0 before hiding and restore opacity 1 before show to avoid stale/black layered Windows frame. Sources: `app-runtime.ts:2013-2043`, `windows/armory-window.ts:21-105,140-198`. |
| Settings (`settings`, `#/desktop-settings`, `/onboarding`) | `900×760`, content-size behavior, framed/resizable/focusable/opaque defaults, initially hidden, title unchanged, no topmost/skip-taskbar/transparency. Prepare hidden after runtime start; reveal/focus only explicitly; restore minimized first. Closing destroys the renderer (sensitive form values must not stay in hidden DOM); after 300 ms prepare again; readiness timeout 15 s and explicit open can retry. Focus suspends all shortcuts; blur/close resumes. Tray-first process remains running when Settings closes. Sources: `app-runtime.ts:1931-1964,2188-2260`, `windows/settings-window.ts:1-142`. |
| Profile setup (`profile-setup`, `#/first-run`) | One 620×720 non-resizable setup window, menu hidden, title/theme colors from `electron-main.ts:112-139`; only active during first run. Closing before durable profile commit cancels startup; wait for create operation to settle before closing. After commit close setup and start normal runtime. `/onboarding` is a Settings route, not a fifth window. |
| OCR worker (`ocr-runtime`, local worker route) | Hidden, no taskbar, no decorations, not focusable, never shown; only the narrow OCR broker message path. It cannot invoke history, clipboard, filesystem, shell or pairing commands. |

Use Tauri 2.12 [`Monitor::work_area()`](https://docs.rs/tauri/latest/tauri/window/struct.Monitor.html), not `size()` as work area; on Windows validate it against `GetMonitorInfoW.rcWork` through `WorkAreaProvider`. Store/geometry coordinates remain Electron-style DIPs while target lease/caret identity remains physical: mirror `overlayDisplaysFor` and `leaseForPlacement` (`app-runtime.ts:1423-1468`) and convert through the selected monitor's DPI transform before Tauri physical position/size calls. Do not blindly divide all virtual-desktop coordinates by one scale factor. Preserve lease display IDs and existing saved bounds; fixture negative origins, mixed 100/125/150/200% DPI, taskbars, disconnected displays, caret fallback and tiny work areas. Native focused dismissal restores target focus; user blur never steals focus back (`app-runtime.ts:1659-1671`).

Tauri does **not** expose Electron's `setOpacity` as a portable WebviewWindow method. Provide `NativeWindowEffects::set_opacity`: Win32 HWND layered-window alpha through `raw-window-handle`/Win32 API, GTK native-window opacity on Linux; test the 0→hide and 1→show order on actual Windows layered windows. Tooltip drag-gesture blur suppression reads only the fixed boolean `[data-clip-drag-active="true"]` query with `WebviewWindow::eval_with_callback`, not clipboard content; recheck native focus afterward (`app-runtime.ts:1993-1998`, `src-bex/tooltip/ItemCard.tsx:298-315`). See [Tauri WebviewWindow interface](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindow.html). Settings readiness uses native `on_page_load(Finished)` plus the existing 15s timeout; destroy on close, do not hide sensitive DOM.

Native image drag is file/OLE drag, **not** Tauri `start_dragging` (window movement). Windows adapter uses `IDataObject`/`IDropSource`/`DoDragDrop`; Linux uses native GTK drag URI/image data and completion callback. Keep the private temporary original image alive until actual native drag completion, then wipe/clean it; shutdown waits for active drag. `image-drag-service.ts:24-36,78-105` and `ItemCard.tsx:298-315` require the command Promise to settle on native completion, not acknowledgment. Unsupported targets report `imageDragSupported:false` and fail closed, never fake a completed drag.

Tray behavior is tray-first: built-in `TrayIconBuilder`, menu state from `tray-controller.ts`, close Settings does not quit; tray quit drains services in reverse dependency order and flushes store. `tauri-plugin-single-instance` is installed before opening windows; the callback routes second launch to `settings.open()` (source: `electron-main.ts:34-70`). `tauri-plugin-global-shortcut` owns configured accelerators and conflict reporting; preserve `createGlobalShortcutManager` apply/suspend semantics; Settings focus calls suspend, blur/close resumes (`app-runtime.ts:2188-2260`).

Autostart is **packaged Windows only**: `launchAtLogin:true` default (`desktop-settings.ts:112-116`), fixed `ClipBoard Manager` Run value (`app-runtime.ts:2168-2176,2252-2259`). Choose direct narrow Windows registry code, not an additional autostart plugin, to preserve exact value name/quoted executable and installer-uninstall cleanup (`build/installer.nsh`). Bundle/release configuration gates this; dev/test must never register the bare executable. Startup host registration is a separate packaged Windows task.

## 7. Parallel implementation slices and dependencies

Each Rust slice owns its listed crate directories, consumes only the interfaces above, and has an isolated unit/parity suite runnable by `cargo test -p <crate>`. Order is explicit; after the contracts crate lands, crypto, platform and TS bridge fixture preparation can proceed concurrently. Do not let repository import `desktop-sync`; mailbox storage is a store seam.

| Slice / owner | Crate dirs/files owned | Consumes → provides | Order and independent test |
|---|---|---|---|
| 1. Contracts / contract owner | `crates/contracts/**`; initial workspace manifests; `scripts/rust-fixtures/generate.ts` plus IPC/settings/category/merge producers; shared `native/host/src/{json,mailbox}.rs` interface additions coordinated with native owner | Consumes frozen TS and existing native library → provides common DTOs/ports including `KeyStore`, exact validators/HLC reducer, indent-2 codec style, public shared admission-lock wrapper and fixture schema. | **First shared interface landing**; no desktop runtime prerequisite for TS fixture generation. `cargo test -p desktop-contracts` exercises every parser and reducer vector. |
| 2. Crypto / crypto owner | `crates/crypto/**`; crypto envelope/handoff fixture producers/data | Contracts `KeyStore`/entropy/protocol types + host JSON/sealer → `ProfileCrypto`, codec, P-256 handoff, recipient mailbox derivation/open, clip IDs. | After 1; parallel with 5 and shell/bridge work. `cargo test -p desktop-crypto` runs raw-byte crypto fixtures and lock-generation races. |
| 3. Durable store / storage owner | `crates/store/**`; profile/search fixture producers/data | Contracts+crypto+host lock/path helpers → concrete `FileHistoryStore`, byte layout/atomic writes/recovery/migration/mailbox and trigram-v2. | After 1+2 interfaces land. `cargo test -p desktop-store` runs all plain/encrypted, digest and crash scenarios, not narrowed smoke tests. |
| 4. Sync / sync owner | `crates/sync/**`; endpoint/link/mailbox fixture data | Contracts+crypto+store; reuse native host framing/descriptor/proof → pairing state, sync/acks, admission/delivery orchestration. | After 1+2+3 interfaces. `cargo test -p desktop-sync` runs framing/proof/replay, pairing/revoke and mailbox tests. |
| 5. Platform / native owner | `crates/platform/**`; target-specific shared `native/win-helper` adapter | Contracts ports + `native-dpapi` → clipboard/files, target/paste/drag, icons/images, preview fetch, legacy SafeStorage and native window effects. No crypto concrete dependency. | After 1; independently parallel with 2–4. `cargo test -p desktop-platform` uses mock OS ports; target-gated real Windows tests validate DPAPI/focus/clipboard. |
| 6. Services / integration owner | `crates/services/**` | Contracts + concrete crypto/store/sync + platform ports → typed command use cases, capture/OCR/paste/settings/diagnostics composition, orderly stop. | After 2–5. `cargo test -p desktop-services` tests complete use-case modules with mock effects and repository fixtures. |
| 7. Tauri shell + bridge / app owner | root `src-tauri/{src,capabilities,tauri.conf.json}`; `src/desktop-bridge/tauri.ts`; hidden worker route; Tauri E2E harness | Services/common ports → all 61 public command adapters, private OCR completion, label/route/capability gates, seven events, windows/tray/shortcuts/single-instance/dialog/autostart and bridge. | Interface-based shell/bridge work begins after 1; runtime integration after 6. `cargo test -p clipboard-desktop`, bridge Vitest and real Tauri WebDriver suite. |

The native-host libraries are **prerequisites**, not consumers of desktop crates; keep that arrow direction and reuse their codecs. Publish the contracts and small shared native interface additions once before parallel implementations. Each slice owns its fixture subdirectory/producer; the contract owner owns the generator/provenance manifest. The app owner may write capabilities/bridge against the frozen table while services build. Main integrator alone runs whole-workspace verification after slices land; workers run no shared build/lint/test/formatter mid-flight. Do not delete TS parity source until both read directions and all migrated module suites pass.

## 8. Test migration map and desktop E2E choice

### Unit and security suites

The current inventory counts 54 `tests/unit/electron` files, 3 `tests/security`, 2 `tests/integration/electron` files and 13 `tests/e2e-electron` specs (`local://tauri-map.md:228-246`). Migrate behavior, not Electron mocks. Pure UI tests remain TS/Preact; filesystem/crypto/IPC/native authority tests become Rust unit/integration tests as mapped below.

| Existing TS tests | New home |
|---|---|
| Store/format: `atomic-file.test.ts`, `atomic-file-durability.test.ts`, `desktop-history-repository.test.ts`, `desktop-history-repository-crypto.test.ts`, `encryption-migration.test.ts`, `recovery.test.ts`, `profile-migration.test.ts`, `history-export.test.ts` | `crates/store/tests/{atomic,repository,crypto_repository,migration,recovery,export}_*.rs` + plain/encrypted fixture consumption; test crash points and previous-generation repair. |
| Crypto/sync: `profile-crypto.test.ts`, `windows-key-store.test.ts`, `pairing-service.test.ts`, `mailbox.test.ts`, `desktop-sync-service.test.ts` | `crates/crypto/tests`, `crates/sync/tests`, `crates/platform/tests/windows_key_store.rs` (the legacy SafeStorage `KeyStore`, its fixture DPAPI port and the Windows cross-read live in `desktop-platform`; `desktop-crypto` keeps only the fail-closed `UnavailableKeyStore`); byte/protocol fixture comparisons. |
| Clipboard/native/image: `write-suppression.test.ts`, `windows-clipboard-reader.test.ts`, `file-clipboard.test.ts`, `file-capture.test.ts`, `clipboard-watcher.test.ts`, `clipboard-runtime-composition.test.ts`, `source-app.test.ts`, `thumbnail-generator.test.ts`, `desktop-recapture.test.ts`, `app-icon-service.test.ts`, `image-drag-service.test.ts`, `link-preview-service.test.ts`, `link-preview-ipc.test.ts`, `ocr-recognizer.test.ts`, `ocr-worker.test.ts` | `crates/platform/tests` with mock clipboard/window/network/OCR ports; Windows clipboard/drag/icon/DPAPI cases target Windows CI. `link-preview` tests include redirect/DNS/response-size SSRF regressions. Hidden webview worker exercised in Tauri E2E. |
| Paste/overlay: `windows-keystroke-adapter.test.ts`, `target-capture-service.test.ts`, `paste-transaction-service.test.ts`, `paste-transaction-restore-type.test.ts`, `paste-runtime-composition.test.ts`, `paste-runtime-fallbacks.test.ts`, `paste-runtime-lifecycle.test.ts`, `multi-paste-validation.test.ts`, `file-paste.test.ts`, `overlay-lease-coordinator.test.ts`, `overlay-toggle.test.ts` | `crates/platform/tests` for target/paste/geometry/lease + `crates/services/tests` for transaction lifecycle; Win32 injection tests on Windows; deterministic mock target for ordinary `cargo test`. |
| Diagnostics: `diagnostics-service.test.ts` | `crates/services/tests/diagnostics.rs`; preserve allowlist/redaction/bounds and snapshot/export formatting, plus security log audit. |
| IPC/app/tray: `ipc-validation.test.ts`, `preload-api.test.ts`, `app-runtime.test.ts`, `first-run.test.ts`, `native-host-registration.test.ts`, `global-shortcuts.test.ts`, `tray-controller.test.ts`, `settings-window.test.ts`, `tooltip-window.test.ts`, `armory-window.test.ts`, `electron-surface-client.test.ts` | `desktop-contracts` validation, `clipboard-desktop` auth/window/controller tests, `desktop-platform` native registration tests. Preload/surface-client tests become bridge Vitest, not Rust DOM tests. |
| Renderer: `desktop-tooltip-feedback.test.tsx`, `desktop-armory-shell.test.tsx`, `desktop-armory-coverage.test.tsx` | Keep as Preact component tests; update only fixtures/bridge mock if signatures change. |
| Security `tests/security/ipc-boundary.test.ts` | Rust command integration exercises wrong labels, setup-only calls, cross-overlay `overlay:get-state`, unknown keys, invalid response and event scoping. Keep a Tauri bridge/webview test for front-side rejection too. |
| Security `tests/security/plaintext-scan.test.ts`, `log-audit.test.ts` | Adapt scanners to plain+encrypted fixture/temp profiles and Rust tracing output; assert encrypted content/key/passphrase never appears in filenames, manifests, logs, diagnostics or event payloads. |
| Integration `tests/integration/electron/crash-recovery.test.ts` (+ `crash-child.ts`, `fixtures/overlay-focus-main.cjs`) | Rust store process-kill integration test at each journal/publication failpoint; add one Tauri launch/restart test for shutdown/reopen. Remove Electron child fixture only after equivalent assertions exist. |
| Integration `tests/integration/electron/windows-paste-smoke.test.ts` | Windows-only Tauri/native-host integration against `native/win-helper`; verify target capture, clipboard restore and keystroke injection. |

Shared tests under `tests/unit/shared/` stay for the extension/webview TS contract and become the fixture producer/source of truth for all Rust ports. For every migrated contract add a corresponding Rust test; do not remove TS parity source/tests until Rust consumes its fixtures and the bidirectional check is green. BEX-only tests and extension E2E remain browser tests; only the three Electron-imported BEX search modules get Rust parity (`local://tauri-map.md:165-173`).

### Tauri UI end-to-end harness: use `tauri-driver` + WebDriver on Linux/WebKitGTK

Choose `tauri-driver` + WebDriverIO against the real binary, not an HTTP invoke shim: only the real path proves WebKitGTK invoke/listen/capabilities/window behavior and packaged OCR assets. Configure external/native driver mode (not embedded command-mocking plugins), WebKitWebDriver under Xvfb on Linux, and matching Edge WebDriver on Windows; [official Tauri WebDriver docs](https://v2.tauri.app/develop/tests/webdriver/) cover supported routes. Keep Playwright for Chromium extension/browser surfaces. Actual tray clicks/global shortcuts/native focus and Windows CF_HDROP/DPAPI are supplemented by Windows native integration, not claimed from Linux WebDriver alone. Test-only target/clipboard controls compile behind an `e2e` feature and are excluded from production command/capability tables.

| Existing `tests/e2e-electron` spec | Tauri E2E/Rust coverage |
|---|---|
| `passphrase.spec.ts`, `onboarding.spec.ts` | First-run setup-only auth, profile creation, encrypted unlock/recovery, Settings onboarding route and pairing UI; Rust crypto/setup tests cover exact persistence. |
| `desktop-tooltip.spec.ts`, `desktop-settings.spec.ts`, `desktop-scale.spec.ts`, `desktop-quick-armory.spec.ts` | Real WebviewWindow commands/events, role access, show/focus/blur, query/pagination and transparent overlay positioning; include monitor/scale geometry unit tests. |
| `desktop-paste-warmup.spec.ts`, `desktop-files.spec.ts` | Tauri E2E for actual request path; Windows native integration for file-drop/paste/focus restore; test all with clipboard/target mock when hardware is unavailable. |
| `desktop-crash.spec.ts` | Rust crash-failpoint suite plus Tauri process kill/relaunch and recovery assertion. |
| `desktop-performance.spec.ts`, `desktop-coverage.spec.ts` | Recreate startup/query/paste coverage on actual Tauri binary; keep performance thresholds separate from deterministic Cargo unit tests. |
| `browser-desktop-sync.spec.ts`, `browser-desktop-link.spec.ts` | Combined browser extension + Tauri desktop + native-host test; use the existing browser helper logic but launch Tauri via WebDriver. |

The four helper/spec-support files `paths.ts`, `global-setup.ts`, `electron-app.ts`, `browser-link.ts` become a Tauri/WebDriver launcher, isolated profile fixture and browser-link helper. Acceptance after implementation: regenerate/check all deterministic fixtures, `cargo test --workspace`, full module suites for every changed crate (not just expected-to-flip cases), TS↔Rust repository interop, bridge Vitest, then Linux/WebKitGTK and Windows native Tauri E2E. Rust unit tests need neither Node nor WebDriver. This is a design-only deliverable: no executable file was edited and no build/test/formatter was run while writing it.
