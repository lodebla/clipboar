//! Browser pairing controller and the sync component.
//!
//! Ports `ensurePairing`, the pairing controller of the IPC component,
//! `syncStatusController` and `defaultSyncComponent` from
//! `src-electron/runtime/app-runtime.ts`.
use crate::controllers::{ControllerResult, PairingController, SyncController};
use crate::deps::RemoteOperationApplier;
use crate::hub::Hub;
use async_trait::async_trait;
use desktop_contracts::{
    Commit, DesktopError, DesktopPairingState, DesktopResult, HistoryCatalogSnapshot,
    HistoryCommand,
    HistoryPage, HistoryPayload, HistoryQuery, HistoryThumbnail, ImportResult, PairingCode,
    QuickSlot, RevisionVector, SharedSettings, SurfaceSyncStatus, SyncOperation,
    ports::{Clock, CryptoEntropy, HistoryStore, IdSource, KeyStore},
};
use desktop_crypto::ProfileCrypto;
use desktop_store::{FileHistoryStore, mailbox::DeadLetterReason};
use desktop_sync::{
    DesktopSync, PairingOptions, PairingService, SyncOptions, endpoint::SecretProtector,
};
use serde_json::json;
use std::{
    future::Future,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::Mutex;

/// Actor id of the desktop app in sync operations (`ACTOR_ID` in the TypeScript runtime).
pub const ACTOR_ID: &str = "desktop-app";

/// How often the offline mailbox written by the native host is drained.
pub const DEFAULT_DRAIN_INTERVAL: Duration = Duration::from_secs(15);

/// Dependencies of [`create_pairing_service`].
pub struct PairingDeps {
    /// Directory of `pairing.json` (`<userData>/pairing`).
    pub directory: PathBuf,
    /// Protects the desktop identity key.
    pub key_store: Arc<dyn KeyStore>,
    /// The profile whose master key is handed to a paired browser.
    pub crypto: Arc<ProfileCrypto>,
    /// Pairing expiry clock.
    pub clock: Arc<dyn Clock>,
    /// Randomness for pairing codes and identities.
    pub entropy: Arc<dyn CryptoEntropy>,
    /// Pairing ids.
    pub ids: Arc<dyn IdSource>,
    /// Receives `pairing-changed` and revocations for connected browsers.
    pub hub: Arc<Hub>,
}

/// Creates the pairing service: a change announces `pairing-changed` to every
/// window, and a revocation drops that browser's live sync session.
pub fn create_pairing_service(deps: PairingDeps) -> Arc<PairingService> {
    let changed = deps.hub.clone();
    let revoked = deps.hub;
    Arc::new(PairingService::new(PairingOptions {
        directory: deps.directory,
        key_store: deps.key_store,
        crypto: deps.crypto,
        clock: deps.clock,
        entropy: deps.entropy,
        ids: deps.ids,
        on_changed: Some(Arc::new(move || changed.pairing_changed())),
        on_revoked: Some(Arc::new(move |pairing_id: &str| {
            if let Some(sync) = revoked.sync() {
                sync.notify_pairing_revoked(pairing_id);
            }
        })),
    }))
}

/// Implements [`PairingController`] over the sync crate's pairing service.
pub struct PairingControllerService {
    pairing: Arc<PairingService>,
}

impl PairingControllerService {
    /// Wraps the pairing service shared with the sync component.
    pub fn new(pairing: Arc<PairingService>) -> Arc<Self> {
        Arc::new(Self { pairing })
    }
}

#[async_trait]
impl PairingController for PairingControllerService {
    async fn get_state(&self) -> ControllerResult<DesktopPairingState> {
        self.pairing.state().await
    }

    async fn start(&self) -> ControllerResult<PairingCode> {
        self.pairing.start().await
    }

    async fn cancel(&self) -> ControllerResult<()> {
        self.pairing.cancel().await;
        Ok(())
    }

    async fn approve(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        self.pairing.approve(pairing_id).await?;
        self.pairing.state().await
    }

    async fn reject(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        self.pairing.reject(pairing_id).await?;
        self.pairing.state().await
    }

    async fn revoke(&self, pairing_id: &str) -> ControllerResult<DesktopPairingState> {
        self.pairing.revoke(pairing_id).await?;
        self.pairing.state().await
    }
}

/// Implements [`SyncController`]: the status of whichever sync service is live,
/// `offline` while none runs (it is registered before the sync component starts).
pub struct SyncStatusService {
    hub: Arc<Hub>,
}

impl SyncStatusService {
    /// Reads the live service through the hub.
    pub fn new(hub: Arc<Hub>) -> Arc<Self> {
        Arc::new(Self { hub })
    }
}

#[async_trait]
impl SyncController for SyncStatusService {
    async fn get_status(&self) -> ControllerResult<SurfaceSyncStatus> {
        Ok(self
            .hub
            .sync()
            .map_or(SurfaceSyncStatus::Offline, |sync| sync.status()))
    }
}

/// `desktop_sync` applies remote operations itself (`HistoryStore::apply_operations`)
/// and has no apply hook. This decorator forwards every call to the real store
/// except `apply_operations`, which is handed to the history slice's
/// [`RemoteOperationApplier`]: it snapshots, commits to the real store, prefetches
/// and announces, exactly once.
///
/// The applier owns the commit, so the returned [`Commit`] carries only the reason
/// `native-sync`; the sync composition installs no `on_remote_commit` observer
/// that would read it.
pub struct RemoteApplyStore {
    inner: Arc<dyn HistoryStore>,
    applier: Arc<dyn RemoteOperationApplier>,
}

impl RemoteApplyStore {
    /// `inner` must be the real store the applier commits to.
    pub fn new(inner: Arc<dyn HistoryStore>, applier: Arc<dyn RemoteOperationApplier>) -> Self {
        Self { inner, applier }
    }
}

#[async_trait]
impl HistoryStore for RemoteApplyStore {
    async fn open(&self) -> DesktopResult<()> {
        self.inner.open().await
    }

    async fn query_history(&self, query: HistoryQuery) -> DesktopResult<HistoryPage> {
        self.inner.query_history(query).await
    }

    async fn get_payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.inner.get_payload(id).await
    }

    async fn get_thumbnail(&self, id: &str) -> DesktopResult<Option<HistoryThumbnail>> {
        self.inner.get_thumbnail(id).await
    }

    async fn get_catalog(&self) -> DesktopResult<HistoryCatalogSnapshot> {
        self.inner.get_catalog().await
    }

    async fn get_shared_settings(&self) -> DesktopResult<SharedSettings> {
        self.inner.get_shared_settings().await
    }

    async fn get_quick_slots(&self) -> DesktopResult<Vec<QuickSlot>> {
        self.inner.get_quick_slots().await
    }

    async fn transact(&self, commands: Vec<HistoryCommand>) -> DesktopResult<Commit> {
        self.inner.transact(commands).await
    }

    async fn export_history(&self) -> DesktopResult<String> {
        self.inner.export_history().await
    }

    async fn import_history(&self, json: &str) -> DesktopResult<ImportResult> {
        self.inner.import_history(json).await
    }

    async fn export_operations(
        &self,
        after: RevisionVector,
        limit: Option<usize>,
    ) -> DesktopResult<Vec<SyncOperation>> {
        self.inner.export_operations(after, limit).await
    }

    async fn apply_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<Commit> {
        self.applier.apply_remote_operations(operations).await?;
        Ok(Commit {
            reason: "native-sync".to_owned(),
            ..Commit::default()
        })
    }

    async fn close(&self) -> DesktopResult<()> {
        self.inner.close().await
    }
}

/// Dependencies of [`SyncComponent`].
pub struct SyncComponentDeps {
    /// `<userData>/profile`.
    pub profile_root: PathBuf,
    /// Native-host config directory that receives the endpoint descriptor and link secret.
    pub config_dir: PathBuf,
    /// The real store: sync reads it, and the offline mailbox lives in it.
    pub store: Arc<FileHistoryStore>,
    /// The profile mode and keys the link serves.
    pub crypto: Arc<ProfileCrypto>,
    /// Authorizes browsers on encrypted profiles.
    pub pairing: Arc<PairingService>,
    /// Protects the link secret (`NativeSecretProtector` in production).
    pub protector: Arc<dyn SecretProtector>,
    /// Sync clock.
    pub clock: Arc<dyn Clock>,
    /// Sync randomness.
    pub entropy: Arc<dyn CryptoEntropy>,
    /// Sync ids.
    pub ids: Arc<dyn IdSource>,
    /// Applies and announces operations relayed by browsers or drained from the mailbox.
    pub applier: Arc<dyn RemoteOperationApplier>,
    /// Status, dead-letter diagnostics and the live-service handle.
    pub hub: Arc<Hub>,
    /// Mailbox drain period; [`DEFAULT_DRAIN_INTERVAL`] in production.
    pub drain_interval: Duration,
}

/// Publishes the desktop endpoint and owns every live sync session. One gate
/// serializes start/stop with profile-mode changes, including endpoint publication.
pub struct SyncComponent {
    deps: SyncComponentDeps,
    service: Mutex<Option<Arc<DesktopSync>>>,
    /// Set by [`SyncComponent::close`] under the service gate; no later start runs.
    closed: AtomicBool,
}

impl SyncComponent {
    /// Builds the component; nothing runs until [`SyncComponent::start`].
    pub fn new(deps: SyncComponentDeps) -> Self {
        Self {
            deps,
            service: Mutex::new(None),
            closed: AtomicBool::new(false),
        }
    }

    /// Returns only after the endpoint is published and the live service installed.
    pub async fn start(&self) -> DesktopResult<()> {
        let mut service = self.service.lock().await;
        self.start_locked(&mut service).await
    }

    async fn start_locked(&self, current: &mut Option<Arc<DesktopSync>>) -> DesktopResult<()> {
        if current.is_some() || self.closed.load(Ordering::Acquire) {
            return Ok(());
        }
        let service = Arc::new(DesktopSync::start(self.options()).await?);
        self.deps.hub.set_sync(Some(service.clone()));
        *current = Some(service);
        Ok(())
    }

    /// Drains existing sessions before returning and clears the hub handle.
    pub async fn stop(&self) -> DesktopResult<()> {
        let mut service = self.service.lock().await;
        self.stop_locked(&mut service).await
    }

    async fn stop_locked(&self, current: &mut Option<Arc<DesktopSync>>) -> DesktopResult<()> {
        self.deps.hub.set_sync(None);
        match current.take() {
            Some(service) => service.stop().await,
            None => Ok(()),
        }
    }

    /// Final stop at app shutdown: a mode change or unlock that finishes later
    /// must not republish an endpoint against a closing store.
    pub async fn close(&self) -> DesktopResult<()> {
        let mut service = self.service.lock().await;
        self.closed.store(true, Ordering::Release);
        self.stop_locked(&mut service).await
    }

    /// No old session or concurrent start may cross the mode transition. Resume
    /// the actual resulting profile mode even when migration fails; when the old
    /// service cannot stop, skip the change and resume the unchanged mode.
    pub async fn change_profile_mode<F>(&self, change: F) -> DesktopResult<()>
    where
        F: Future<Output = DesktopResult<()>> + Send,
    {
        let mut service = self.service.lock().await;
        if self.closed.load(Ordering::Acquire) {
            return Err(DesktopError::new("APP_SHUTTING_DOWN", "The app is shutting down"));
        }
        let result = match self.stop_locked(&mut service).await {
            Ok(()) => change.await,
            Err(error) => Err(error),
        };
        let restarted = self.start_locked(&mut service).await;
        result.and(restarted)
    }

    fn options(&self) -> SyncOptions {
        let deps = &self.deps;
        let status_hub = deps.hub.clone();
        let dead_letter_hub = deps.hub.clone();
        SyncOptions {
            profile_root: deps.profile_root.clone(),
            config_dir: deps.config_dir.clone(),
            actor_id: ACTOR_ID.to_owned(),
            store: Arc::new(RemoteApplyStore::new(
                deps.store.clone(),
                deps.applier.clone(),
            )),
            mailbox: deps.store.clone(),
            crypto: deps.crypto.clone(),
            pairing: Some(deps.pairing.clone()),
            protector: deps.protector.clone(),
            clock: deps.clock.clone(),
            entropy: deps.entropy.clone(),
            ids: deps.ids.clone(),
            drain_interval: deps.drain_interval,
            on_status: Some(Arc::new(move |status| {
                status_hub.sync_status_changed(status)
            })),
            on_remote_commit: None,
            on_dead_letter: Some(Arc::new(move |reason| {
                dead_letter_hub.record(json!({
                    "code": "SYNC_DEAD_LETTER",
                    "reason": dead_letter_reason(reason),
                }));
            })),
            on_push_committed: None,
        }
    }
}

fn dead_letter_reason(reason: DeadLetterReason) -> &'static str {
    match reason {
        DeadLetterReason::Unreadable => "UNREADABLE",
        DeadLetterReason::InvalidOperation => "INVALID_OPERATION",
        DeadLetterReason::UnsupportedSchema => "UNSUPPORTED_SCHEMA",
    }
}
