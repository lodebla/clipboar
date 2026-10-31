//! Pairing controller, sync status controller, the remote-apply decorator and the sync
//! component (`createSyncComponent` and the pairing/sync controllers of `app-runtime.ts`).
mod settings_support;

use async_trait::async_trait;
use desktop_contracts::{DesktopResult, SurfaceSyncStatus, SyncOperation, ports::HistoryStore};
use desktop_services::{
    controllers::{PairingController, SyncController},
    deps::RemoteOperationApplier,
    pairing::{
        PairingControllerService, PairingDeps, RemoteApplyStore, SyncComponent, SyncComponentDeps,
        SyncStatusService, create_pairing_service,
    },
};
use desktop_sync::{PairingService, endpoint::NativeSecretProtector};
use settings_support::Fixture;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

fn pairing_service(fixture: &Fixture) -> Arc<PairingService> {
    create_pairing_service(PairingDeps {
        directory: fixture.temp.path().join("pairing"),
        key_store: fixture.key_store.clone(),
        crypto: fixture.crypto.clone(),
        clock: fixture.clock.clone(),
        entropy: fixture.entropy.clone(),
        ids: fixture.ids.clone(),
        hub: fixture.hub.clone(),
    })
}

#[derive(Default)]
struct RecordingApplier(Mutex<Vec<usize>>);

#[async_trait]
impl RemoteOperationApplier for RecordingApplier {
    async fn apply_remote_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<()> {
        self.0.lock().unwrap().push(operations.len());
        Ok(())
    }
}

// The pairing controller serves the service's state, a code and its cancellation.
#[tokio::test]
async fn pairing_controller_serves_state_codes_and_cancellation() {
    let fixture = Fixture::plain().await;
    let controller = PairingControllerService::new(pairing_service(&fixture));
    let state = controller.get_state().await.unwrap();
    assert!(state.paired.is_empty());
    assert!(state.pending.is_empty());
    assert!(state.code.is_none());
    let code = controller.start().await.unwrap();
    assert!(!code.code.is_empty());
    assert!(code.expires_at > 1_000_000.0);
    assert_eq!(controller.get_state().await.unwrap().code, Some(code));
    controller.cancel().await.unwrap();
    assert!(controller.get_state().await.unwrap().code.is_none());
}

// getSyncStatus: offline until the live sync service is installed on the hub.
#[tokio::test]
async fn sync_status_is_offline_without_a_live_service() {
    let fixture = Fixture::plain().await;
    let status = SyncStatusService::new(fixture.hub.clone());
    assert_eq!(
        status.get_status().await.unwrap(),
        SurfaceSyncStatus::Offline
    );
}

// SyncOptions has no apply hook: remote operations are routed to the history slice's applier.
#[tokio::test]
async fn remote_apply_store_routes_operations_to_the_applier() {
    let fixture = Fixture::plain().await;
    let applier = Arc::new(RecordingApplier::default());
    let store = RemoteApplyStore::new(fixture.store.clone(), applier.clone());
    let commit = store.apply_operations(Vec::new()).await.unwrap();
    assert_eq!(commit.reason, "native-sync");
    assert_eq!(*applier.0.lock().unwrap(), vec![0]);
    // Everything else reaches the real store.
    assert_eq!(
        store.get_shared_settings().await.unwrap().link_previews,
        fixture
            .store
            .get_shared_settings()
            .await
            .unwrap()
            .link_previews
    );
    assert!(store.export_history().await.unwrap().contains("items"));
}

// createSyncComponent: starting never blocks, the live service lands on the hub, stopping clears it.
#[tokio::test]
async fn sync_component_publishes_the_service_and_stop_clears_it() {
    let fixture = Fixture::plain().await;
    let config_dir = fixture.temp.path().join("cfg");
    let component = SyncComponent::new(SyncComponentDeps {
        profile_root: fixture.profile_root.clone(),
        config_dir: config_dir.clone(),
        store: fixture.store.clone(),
        crypto: fixture.crypto.clone(),
        pairing: pairing_service(&fixture),
        protector: Arc::new(NativeSecretProtector),
        clock: fixture.clock.clone(),
        entropy: fixture.entropy.clone(),
        ids: fixture.ids.clone(),
        applier: Arc::new(RecordingApplier::default()),
        hub: fixture.hub.clone(),
        drain_interval: Duration::from_secs(60),
    });
    assert!(fixture.hub.sync().is_none());
    component.start();
    component.start();
    for _ in 0..400 {
        if fixture.hub.sync().is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(fixture.hub.sync().is_some(), "sync did not come up");
    assert!(std::fs::read_dir(&config_dir).unwrap().count() > 0);
    component.stop().await.unwrap();
    assert!(fixture.hub.sync().is_none());
    // Stopping twice is harmless.
    component.stop().await.unwrap();
}
