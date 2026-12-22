mod overlay;
mod runtime;
mod target;
mod transaction;
pub use overlay::*;
pub use runtime::*;
pub use target::*;
pub use transaction::*;

#[cfg(any(test, feature = "e2e"))]
pub mod testing;

use async_trait::async_trait;
use desktop_contracts::{DesktopResult, TargetLease};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AdapterReadiness {
    Starting,
    Ready,
    Unavailable,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum InjectionResult {
    Confirmed,
    Unverified,
    Failed,
}

#[async_trait]
pub trait TargetAdapter: Send + Sync {
    fn readiness(&self) -> AdapterReadiness {
        AdapterReadiness::Ready
    }
    fn readiness_changes(&self) -> Option<tokio::sync::watch::Receiver<AdapterReadiness>> {
        None
    }
    async fn warm(&self) -> DesktopResult<()> {
        Ok(())
    }
    async fn dispose(&self) {}
    async fn capture(&self) -> DesktopResult<Option<TargetLease>>;
    async fn is_valid(&self, lease: &TargetLease) -> DesktopResult<bool>;
    async fn reactivate(&self, lease: &TargetLease) -> DesktopResult<bool>;
    async fn inject_paste(&self, lease: &TargetLease) -> DesktopResult<InjectionResult>;
}

pub struct CopyOnlyTargetAdapter;
#[async_trait]
impl TargetAdapter for CopyOnlyTargetAdapter {
    fn readiness(&self) -> AdapterReadiness {
        AdapterReadiness::Unavailable
    }
    async fn capture(&self) -> DesktopResult<Option<TargetLease>> {
        Ok(None)
    }
    async fn is_valid(&self, _: &TargetLease) -> DesktopResult<bool> {
        Ok(false)
    }
    async fn reactivate(&self, _: &TargetLease) -> DesktopResult<bool> {
        Ok(false)
    }
    async fn inject_paste(&self, _: &TargetLease) -> DesktopResult<InjectionResult> {
        Ok(InjectionResult::Failed)
    }
}
