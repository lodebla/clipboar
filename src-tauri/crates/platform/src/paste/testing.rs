//! Deterministic target adapter for Rust tests and explicitly built E2E binaries.
//! Production request data cannot enable the `e2e` Cargo feature.
use super::{AdapterReadiness, InjectionResult, TargetAdapter};
use async_trait::async_trait;
use desktop_contracts::{DesktopResult, TargetLease};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

pub struct FakeTargetAdapter {
    clipboard: Arc<dyn Fn() -> String + Send + Sync>,
    focused: Arc<dyn Fn() -> bool + Send + Sync>,
    available: AtomicBool,
    readiness: tokio::sync::watch::Sender<AdapterReadiness>,
    result: Mutex<InjectionResult>,
    pub injections: Mutex<Vec<(String, String)>>,
    pub reactivations: Mutex<Vec<String>>,
}
impl FakeTargetAdapter {
    pub fn new(
        clipboard: Arc<dyn Fn() -> String + Send + Sync>,
        focused: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Self {
        let (readiness, _) = tokio::sync::watch::channel(AdapterReadiness::Ready);
        Self {
            clipboard,
            focused,
            available: AtomicBool::new(true),
            readiness,
            result: Mutex::new(InjectionResult::Confirmed),
            injections: Mutex::new(Vec::new()),
            reactivations: Mutex::new(Vec::new()),
        }
    }
    pub fn set_target_available(&self, available: bool) {
        self.available.store(available, Ordering::SeqCst);
    }
    pub fn set_readiness(&self, readiness: AdapterReadiness) {
        self.readiness.send_replace(readiness);
    }
    pub fn set_injection_result(&self, result: InjectionResult) {
        *self.result.lock().expect("fake result mutex") = result;
    }
}
#[async_trait]
impl TargetAdapter for FakeTargetAdapter {
    fn readiness(&self) -> AdapterReadiness {
        *self.readiness.borrow()
    }
    fn readiness_changes(&self) -> Option<tokio::sync::watch::Receiver<AdapterReadiness>> {
        Some(self.readiness.subscribe())
    }
    async fn dispose(&self) {
        self.set_readiness(AdapterReadiness::Unavailable);
    }
    async fn capture(&self) -> DesktopResult<Option<TargetLease>> {
        if !self.available.load(Ordering::SeqCst) || self.readiness() != AdapterReadiness::Ready {
            return Ok(None);
        }
        Ok(Some(TargetLease {
            id: "e2e-capture".into(),
            generation: 0.0,
            captured_at: 0.0,
            platform: "win32".into(),
            window_id: "0xE2E".into(),
            process_id: if (self.focused)() {
                f64::from(std::process::id())
            } else {
                424242.0
            },
            executable_name: Some("notepad.exe".into()),
            display_id: "e2e-display".into(),
            adapter: "window-keystroke".into(),
            caret_bounds: None,
            display_bounds: None,
        }))
    }
    async fn is_valid(&self, _: &TargetLease) -> DesktopResult<bool> {
        Ok(true)
    }
    async fn reactivate(&self, lease: &TargetLease) -> DesktopResult<bool> {
        self.reactivations
            .lock()
            .expect("fake reactivation mutex")
            .push(lease.window_id.clone());
        Ok(true)
    }
    async fn inject_paste(&self, lease: &TargetLease) -> DesktopResult<InjectionResult> {
        self.injections
            .lock()
            .expect("fake injection mutex")
            .push((lease.window_id.clone(), (self.clipboard)()));
        Ok(*self.result.lock().expect("fake result mutex"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn fake_records_clipboard_and_models_readiness_and_self_focus() {
        let adapter =
            FakeTargetAdapter::new(Arc::new(|| "captured text".into()), Arc::new(|| false));
        let lease = adapter.capture().await.unwrap().unwrap();
        adapter.reactivate(&lease).await.unwrap();
        assert_eq!(
            adapter.inject_paste(&lease).await.unwrap(),
            InjectionResult::Confirmed
        );
        assert_eq!(
            *adapter.injections.lock().unwrap(),
            [("0xE2E".into(), "captured text".into())]
        );
        assert_eq!(*adapter.reactivations.lock().unwrap(), ["0xE2E"]);
        adapter.set_readiness(AdapterReadiness::Starting);
        assert!(adapter.capture().await.unwrap().is_none());
        adapter.set_readiness(AdapterReadiness::Ready);
        adapter.set_target_available(false);
        assert!(adapter.capture().await.unwrap().is_none());
    }
}
