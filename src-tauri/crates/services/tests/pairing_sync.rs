//! Pairing-code creation and explicit cancellation over the real pairing service.
mod settings_support;

use desktop_services::{
    controllers::PairingController,
    pairing::{PairingControllerService, PairingDeps, create_pairing_service},
};
use desktop_sync::PairingService;
use settings_support::Fixture;
use std::sync::Arc;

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

