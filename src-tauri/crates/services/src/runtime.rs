//! Production composition and lifecycle for the desktop services.
//!
//! This is the only place that wires profile services together. The shell supplies
//! native ports; every history, settings, pairing, sync, paste, capture, OCR and
//! overlay operation below uses the same profile store and event hub.
use crate::{
    capture::{CaptureDeps, CaptureService},
    controllers::Controllers,
    invoke::Dispatcher,
    crypto::{CryptoService, CryptoServiceDeps, EncryptionBackend, UnlockListener},
    deps::{SettingsHooks, SettingsView, Subscription, WatcherPauseListener, WatcherStatusSource},
    diagnostics::DiagnosticsService,
    history::{HistoryDeps, HistoryService, LinkShell, StoreAdapter},
    hub::Hub,
    migration::{MigrationDeps, MigrationService, StoreLegacyImporter},
    onboarding::{OnboardingDeps, OnboardingService},
    ocr_queue::{OcrQueue, OcrQueueDeps, StoreOcrHost},
    overlays::{OverlayManager, OverlayManagerDeps},
    pairing::{PairingControllerService, PairingDeps, SyncComponent, SyncComponentDeps, SyncStatusService, create_pairing_service},
    paste::{PasteService, PasteServiceDeps, StoreHistory},
    ports::{Callback, GlobalShortcutPort, SystemShell, TrayFactory, TrayMenuItem, WindowFactory},
    settings::{SettingsDeps, SettingsService, diagnostics_sources::{DiagnosticsControllerService, RuntimeDiagnosticsSources}},
    shortcuts::{ShortcutService, ShortcutServiceDeps},
    tray::{TrayService, TrayServiceDeps},
};
use async_trait::async_trait;
use desktop_contracts::{
    DesktopError, DesktopResult,
    ports::{Clock, CryptoEntropy, EventSink, HistoryStore, IdSource, KeyStore, OcrEngine},
};
use desktop_platform::{
    app_icons::{AppIconLookup, AppIconService, MAX_APP_ICON_DATA_URL_CHARS},
    clipboard::{ClipboardObserver, ClipboardWatcher, Fingerprint, WatcherStatus, WriteSuppression, now_ms},
    drag::{DragPlatform, ImageDragService, NativeDragPort},
    images::DesktopThumbnailGenerator,
    link_preview::{LinkPreviewService, LinkPreviewServiceOptions},
    paste::{AdapterReadiness, PasteClipboard, SystemPasteTime, TargetAdapter},
};
use desktop_crypto::ProfileCrypto;
use desktop_store::{FileHistoryStore, StoreOptions, ThumbnailOptions};
use desktop_sync::endpoint::NativeSecretProtector;
use serde_json::json;
use std::{
    path::PathBuf,
    sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::task::JoinHandle;

/// All shell and environment boundaries needed to construct the real runtime.
pub struct RuntimeOptions {
    pub user_data_root: PathBuf,
    pub home_dir: PathBuf,
    pub native_host_config_dir: PathBuf,
    pub locale: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub key_store: Arc<dyn KeyStore>,
    pub entropy: Arc<dyn CryptoEntropy>,
    pub clock: Arc<dyn Clock>,
    pub ids: Arc<dyn IdSource>,
    pub events: Arc<dyn EventSink>,
    pub windows: Arc<dyn WindowFactory>,
    pub tray_factory: Arc<dyn TrayFactory>,
    pub shortcuts_port: Arc<dyn GlobalShortcutPort>,
    pub shell: Arc<dyn SystemShell>,
    pub clipboard_observer: Arc<dyn ClipboardObserver>,
    pub paste_clipboard: Arc<dyn PasteClipboard>,
    pub target_adapter: Arc<dyn TargetAdapter>,
    pub direct_paste: bool,
    pub icon_lookup: Arc<dyn AppIconLookup>,
    pub native_drag: Arc<dyn NativeDragPort>,
    pub ocr_engine: Arc<dyn OcrEngine>,
    pub shutdown_ocr: Callback,
    /// Publishes the dispatcher before any renderer starts; `None` revokes it on failure.
    pub publish_dispatcher: Arc<dyn Fn(Option<Arc<Dispatcher>>) -> DesktopResult<()> + Send + Sync>,
}

/// Fully composed desktop runtime. `shutdown` is idempotent and drains users of the
/// profile before closing its store.
pub struct DesktopRuntime {
    dispatcher: Arc<Dispatcher>,
    store: FileHistoryStore,
    crypto: Arc<ProfileCrypto>,
    overlays: Arc<OverlayManager>,
    paste: Arc<PasteService>,
    shortcuts: Arc<ShortcutService>,
    tray: Arc<TrayService>,
    watcher: Arc<ClipboardWatcher>,
    ocr_queue: OcrQueue,
    sync: Arc<SyncComponent>,
    image_drag: Arc<ImageDragService>,
    link_previews: LinkPreviewService,
    app_icons: Arc<AppIconService>,
    migration_work: Arc<MigrationWork>,
    subscriptions: Mutex<Vec<Subscription>>,
    shutdown_ocr: Callback,
    stopped: AtomicBool,
}

async fn close_store_on_error<T>(
    store: &FileHistoryStore,
    result: DesktopResult<T>,
) -> DesktopResult<T> {
    if result.is_err() {
        let _ = store.close().await;
    }
    result
}


impl DesktopRuntime {
    /// Composes and starts a real profile runtime. Startup is fail-closed: a failed
    /// profile open/migration or shell component is returned to the app lifecycle.
    pub async fn start(options: RuntimeOptions) -> DesktopResult<Arc<Self>> {
        let profile_root = options.user_data_root.join("profile");
        let diagnostics = DiagnosticsService::new(
            options.version.clone(),
            options.platform,
            options.arch,
            Arc::new(wall_clock_ms),
        );
        let hub = Hub::new(options.events.clone(), diagnostics.clone());
        let crypto = crate::crypto::compose_crypto_profile(
            &profile_root,
            options.key_store.clone(),
            options.entropy.clone(),
        )
        .await?;
        let store = FileHistoryStore::new(
            StoreOptions::new(
                profile_root.clone(),
                "desktop-app".to_owned(),
                crypto.clone(),
                Some(ThumbnailOptions {
                    generator: Arc::new(DesktopThumbnailGenerator::new()),
                    max_width: 640,
                    max_height: 480,
                    max_bytes: 256 * 1024,
                }),
                options.clock.clone(),
                options.ids.clone(),
            )
            .with_deduplicate_content(true)
            .with_locale(options.locale),
        )?;
        if !crypto.is_locked() {
            close_store_on_error(&store, store.open().await).await?;
        }

        let store_adapter = Arc::new(StoreAdapter::new(store.clone()));
        let link_previews = LinkPreviewService::new(LinkPreviewServiceOptions::production(
            store_adapter.clone(),
            store_adapter.clone(),
        ));
        let app_icons = Arc::new(AppIconService::new(
            store_adapter.clone(),
            options.icon_lookup.clone(),
            MAX_APP_ICON_DATA_URL_CHARS,
        ));
        let image_drag = Arc::new(ImageDragService::new(
            options.user_data_root.join("image-drag"),
            DragPlatform::current(),
            store_adapter,
            options.native_drag,
        ));
        close_store_on_error(&store, image_drag.initialize()).await?;

        let ocr_queue = OcrQueue::new(OcrQueueDeps {
            host: Arc::new(StoreOcrHost::new(store.clone(), hub.clone())),
            engine: options.ocr_engine,
            runtime: tokio::runtime::Handle::current(),
        });
        let settings = SettingsService::new(SettingsDeps {
            user_data_root: options.user_data_root.clone(),
            store: Arc::new(store.clone()),
            hub: hub.clone(),
            shell: options.shell.clone(),
            icon_lookup: options.icon_lookup.clone(),
            clear_link_preview_cache: {
                let previews = link_previews.clone();
                Arc::new(move || previews.clear_cache())
            },
            clear_ocr_queue: {
                let queue = ocr_queue.clone();
                Arc::new(move || queue.stop())
            },
        });
        close_store_on_error(&store, settings.apply_startup_launch_at_login().await).await?;
        let surface_settings = close_store_on_error(&store, settings.desktop().await).await?;
        hub.ranking.set_locked(crypto.is_locked());
        hub.ranking.configure(&surface_settings);

        // Startup shell order: overlays are constructed before paste attaches its runtime.
        let overlays = OverlayManager::new(OverlayManagerDeps {
            windows: options.windows.clone(),
            settings: settings.clone(),
            shell: options.shell.clone(),
            hub: hub.clone(),
            runtime: tokio::runtime::Handle::current(),
        });
        let suggestion_subscription = overlays.track_suggestions(settings.as_ref());
        let mut fingerprint_key = zeroize::Zeroizing::new([0_u8; 32]);
        close_store_on_error(&store, options.entropy.fill_bytes(&mut *fingerprint_key)).await?;
        let fingerprint = close_store_on_error(&store, Fingerprint::new(&*fingerprint_key)).await?;
        drop(fingerprint_key);
        let paste = PasteService::new(PasteServiceDeps {
            clipboard: options.paste_clipboard,
            adapter: options.target_adapter,
            direct_paste: options.direct_paste,
            overlays: overlays.clone(),
            history: Arc::new(StoreHistory::new(Arc::new(store.clone()))),
            settings: settings.clone(),
            hub: hub.clone(),
            fingerprint,
            suppression: Arc::new(WriteSuppression::default()),
            excluded_processes: vec![std::process::id()],
            time: Arc::new(SystemPasteTime),
            shell: options.shell.clone(),
        });
        let capture = Arc::new(CaptureService::new(CaptureDeps {
            store: store.clone(),
            hub: hub.clone(),
            settings: settings.clone(),
            link_previews: Arc::new(link_previews.clone()),
            ocr: ocr_queue.clone(),
        }));
        let watcher = paste
            .runtime()
            .create_watcher(options.clipboard_observer, capture.clone());
        watcher.prepare();
        let watcher_subscription = settings.subscribe_watcher_paused(Arc::new(WatcherPause {
            watcher: watcher.clone(),
        }));

        let pairing = create_pairing_service(PairingDeps {
            directory: options.user_data_root.join("pairing"),
            key_store: options.key_store.clone(),
            crypto: crypto.clone(),
            clock: options.clock.clone(),
            entropy: options.entropy.clone(),
            ids: options.ids.clone(),
            hub: hub.clone(),
        });
        let pairing_controller = PairingControllerService::new(pairing.clone());
        let sync = Arc::new(SyncComponent::new(SyncComponentDeps {
            profile_root: profile_root.clone(),
            config_dir: options.native_host_config_dir,
            store: Arc::new(store.clone()),
            crypto: crypto.clone(),
            pairing: pairing.clone(),
            protector: Arc::new(NativeSecretProtector),
            clock: options.clock.clone(),
            entropy: options.entropy.clone(),
            ids: options.ids.clone(),
            applier: capture.clone(),
            hub: hub.clone(),
            drain_interval: crate::pairing::DEFAULT_DRAIN_INTERVAL,
        }));
        let sync_controller = SyncStatusService::new(hub.clone());
        let migration_work = Arc::new(MigrationWork::new(
            MigrationService::new(MigrationDeps {
                crypto: crypto.clone(),
                importer: Arc::new(StoreLegacyImporter::new(
                    Arc::new(store.clone()),
                    crypto.clone(),
                    hub.clone(),
                )),
                clock: options.clock.clone(),
                hub: hub.clone(),
            }),
            sync.clone(),
            options.home_dir.clone(),
        ));
        if !crypto.is_locked() {
            migration_work.migrate().await;
        }

        let shortcuts = ShortcutService::new(ShortcutServiceDeps {
            port: options.shortcuts_port,
            settings: settings.clone(),
            hooks: settings.clone(),
            hub: hub.clone(),
            overlays: overlays.clone(),
            paste: paste.clone(),
            runtime: tokio::runtime::Handle::current(),
        });
        let crypto_controller = CryptoService::new(CryptoServiceDeps {
            crypto: crypto.clone(),
            backend: Arc::new(store.clone()) as Arc<dyn EncryptionBackend>,
            key_store: options.key_store,
            entropy: options.entropy.clone(),
            pairing: pairing_controller.clone(),
            hub: hub.clone(),
            clear_link_preview_cache: {
                let previews = link_previews.clone();
                Arc::new(move || previews.clear_cache())
            },
            clear_app_icon_cache: {
                let icons = app_icons.clone();
                Arc::new(move || icons.clear())
            },
            stop_ocr: {
                let queue = ocr_queue.clone();
                Arc::new(move || queue.stop())
            },
            unlock_listener: Some(migration_work.clone()),
            sync: Some(sync.clone()),
        });
        let history = Arc::new(HistoryService::new(HistoryDeps {
            store: store.clone(),
            hub: hub.clone(),
            clock: options.clock.clone(),
            ocr: ocr_queue.clone(),
            link_previews: Arc::new(link_previews.clone()),
            app_icons: app_icons.clone(),
            image_drag: image_drag.clone(),
        }));
        let link_shell = LinkShell::new(store.clone(), options.shell.clone());
        let onboarding = OnboardingService::new(OnboardingDeps {
            user_data_root: options.user_data_root.clone(),
            pairing: pairing_controller.clone(),
            settings: settings.clone(),
            crypto: crypto.clone(),
            shortcuts: Some(shortcuts.clone()),
            direct_paste: paste.clone(),
            clock: options.clock.clone(),
        });
        let dispatcher = Arc::new(Dispatcher::new(Controllers {
            history,
            settings: settings.clone(),
            paste: paste.controller(),
            overlays: overlays.clone(),
            shell: Arc::new(link_shell),
            crypto: crypto_controller.clone(),
            diagnostics: DiagnosticsControllerService::new(diagnostics.clone()),
            sync: sync_controller.clone(),
            pairing: pairing_controller,
            onboarding,
        }));
        diagnostics.set_sources(Arc::new(RuntimeDiagnosticsSources {
            watcher: Some(Arc::new(WatcherDiagnostics(watcher.clone()))),
            crypto: crypto_controller.clone(),
            sync: sync_controller.clone(),
            shortcuts: Some(shortcuts.clone()),
            settings: settings.clone(),
        }));
        let tray = TrayService::new(TrayServiceDeps {
            factory: options.tray_factory,
            settings: settings.clone(),
            hooks: settings.clone(),
            crypto: crypto_controller,
            sync: sync_controller,
            overlays: overlays.clone(),
            shell: options.shell,
            hub,
            runtime: tokio::runtime::Handle::current(),
        });

        // Roll back in reverse order if any shell component refuses startup.
        let started = async {
            (options.publish_dispatcher)(Some(dispatcher.clone()))?;
            watcher.start();
            watcher.notify_pause(surface_settings.watcher_paused, now_ms());
            shortcuts.start().await?;
            overlays.start()?;
            tray.start().await?;
            overlays.prepare_settings();
            Ok::<(), DesktopError>(())
        }
        .await;
        if let Err(error) = started {
            let _ = (options.publish_dispatcher)(None);
            tray.stop();
            overlays.stop();
            shortcuts.stop();
            watcher.stop();
            paste.stop().await;
            ocr_queue.stop();
            (options.shutdown_ocr)();
            let _ = image_drag.stop().await;
            let _ = store.close().await;
            return Err(error);
        }
        if !crypto.is_locked() {
            let _ = sync.start().await;
        }

        Ok(Arc::new(Self {
            dispatcher,
            store,
            crypto,
            overlays,
            paste,
            shortcuts,
            tray,
            watcher,
            ocr_queue,
            sync,
            image_drag,
            link_previews,
            app_icons,
            migration_work,
            subscriptions: Mutex::new(vec![watcher_subscription, suggestion_subscription]),
            shutdown_ocr: options.shutdown_ocr,
            stopped: AtomicBool::new(false),
        }))
    }

    pub fn dispatcher(&self) -> Arc<Dispatcher> { self.dispatcher.clone() }
    pub fn overlays(&self) -> &Arc<OverlayManager> { &self.overlays }
    pub fn tray_menu(&self) -> Vec<TrayMenuItem> { self.tray.current_menu() }
    pub fn target_readiness(&self) -> AdapterReadiness { self.paste.runtime().capture.adapter().readiness() }
    pub fn crypto(&self) -> &Arc<ProfileCrypto> { &self.crypto }

    /// Stops services in reverse dependency order, cancels unlock work, drains paste
    /// operations, waits for native drag completion, then closes the repository last.
    pub async fn shutdown(&self) -> DesktopResult<()> {
        if self.stopped.swap(true, Ordering::AcqRel) { return Ok(()); }
        self.migration_work.stop().await;
        let mut shutdown_error = self.sync.close().await.err();
        self.tray.stop();
        self.overlays.stop();
        self.shortcuts.stop();
        self.subscriptions.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clear();
        self.watcher.stop();
        self.paste.stop().await;
        self.ocr_queue.stop();
        (self.shutdown_ocr)();
        shutdown_error = shutdown_error.or(self.image_drag.stop().await.err());
        self.link_previews.clear_cache();
        self.app_icons.clear();
        shutdown_error = shutdown_error.or(self.store.close().await.err());
        shutdown_error.map_or(Ok(()), Err)
    }
}

struct WatcherPause { watcher: Arc<ClipboardWatcher> }
#[async_trait]
impl WatcherPauseListener for WatcherPause {
    async fn watcher_pause_changed(&self, paused: bool) {
        self.watcher.notify_pause(paused, now_ms());
    }
}
struct WatcherDiagnostics(Arc<ClipboardWatcher>);
impl WatcherStatusSource for WatcherDiagnostics {
    fn watcher_status(&self) -> Option<serde_json::Value> {
        let WatcherStatus { running, paused, cadence_ms, last_capture_at, last_error_code, source_lookups } = self.0.status();
        Some(json!({
            "running": running,
            "watcherPaused": paused,
            "cadenceMs": cadence_ms,
            "lastCaptureAt": last_capture_at,
            "lastErrorCode": last_error_code,
            "sourceAppLookups": {
                "ok": source_lookups[0],
                "timeout": source_lookups[1],
                "failed": source_lookups[2],
                "no-owner": source_lookups[3],
            }
        }))
    }
}

/// Owns unlock-triggered migrations and sync restarts; no detached worker can race the
/// runtime's repository close.
struct MigrationWork {
    migration: MigrationService,
    sync: Arc<SyncComponent>,
    home: PathBuf,
    stopped: Arc<AtomicBool>,
    task: Mutex<Option<JoinHandle<()>>>,
}
impl MigrationWork {
    fn new(migration: MigrationService, sync: Arc<SyncComponent>, home: PathBuf) -> Self {
        Self {
            migration,
            sync,
            home,
            stopped: Arc::new(AtomicBool::new(false)),
            task: Mutex::new(None),
        }
    }
    async fn migrate(&self) {
        let _ = self.migration.migrate(&self.home).await;
    }
    async fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        let task = self.task.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        if let Some(task) = task { let _ = task.await; }
    }
}
impl UnlockListener for MigrationWork {
    fn profile_unlocked(&self) {
        if self.stopped.load(Ordering::Acquire) { return; }
        let mut task = self.task.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if task.as_ref().is_some_and(|task| !task.is_finished()) { return; }
        let migration = self.migration.clone();
        let sync = self.sync.clone();
        let home = self.home.clone();
        let stopped = self.stopped.clone();
        *task = Some(tokio::spawn(async move {
            let _ = migration.migrate(&home).await;
            if stopped.load(Ordering::Acquire) { return; }
            let _ = sync.stop().await;
            if !stopped.load(Ordering::Acquire) { let _ = sync.start().await; }
        }));
    }
}

fn wall_clock_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as f64
}

/// Key-store implementation used when this platform has no SafeStorage/DPAPI key.
/// Encrypted profiles remain passphrase-unlocked; no existing user data is rewritten.
pub struct UnavailableKeyStore;
#[async_trait]
impl KeyStore for UnavailableKeyStore {
    fn available(&self) -> bool { false }
    async fn protect(&self, _: &str, _: &[u8]) -> DesktopResult<Vec<u8>> {
        Err(DesktopError::new("KEY_STORE_UNAVAILABLE", "Key store unavailable"))
    }
    async fn unprotect(&self, _: &str, _: &[u8]) -> DesktopResult<Vec<u8>> {
        Err(DesktopError::new("KEY_STORE_UNAVAILABLE", "Key store unavailable"))
    }
}
