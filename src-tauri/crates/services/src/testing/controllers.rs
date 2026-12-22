//! Fake crypto and sync controllers for the tray tests.
use crate::controllers::{ControllerResult, CryptoController, SyncController};
use crate::dto::{CryptoActionResult, CryptoMode, CryptoStatus, UnlockResponse};
use crate::overlays::lock;
use async_trait::async_trait;
use desktop_contracts::{DesktopError, SurfaceSyncStatus};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

fn unscripted<T>(method: &str) -> ControllerResult<T> {
    Err(DesktopError::new(
        "FAKE_UNSCRIPTED",
        format!("FakeCryptoController does not script {method}"),
    ))
}

/// A crypto controller that reports a settable status and counts `lock` calls. Every other
/// operation fails with `FAKE_UNSCRIPTED`: the tray only reads the status and locks.
pub struct FakeCryptoController {
    status: Mutex<CryptoStatus>,
    locks: AtomicUsize,
}

impl FakeCryptoController {
    /// A plain, unlocked profile.
    pub fn plain() -> Arc<Self> {
        Self::with(CryptoMode::Plain, false)
    }

    /// A profile of the given mode and lock state.
    pub fn with(mode: CryptoMode, locked: bool) -> Arc<Self> {
        Arc::new(Self {
            status: Mutex::new(CryptoStatus {
                mode,
                locked,
                key_version: 1,
            }),
            locks: AtomicUsize::new(0),
        })
    }

    /// Changes the reported status.
    pub fn set(&self, mode: CryptoMode, locked: bool) {
        let mut status = lock(&self.status);
        status.mode = mode;
        status.locked = locked;
    }

    /// How many times `lock` was called.
    pub fn lock_count(&self) -> usize {
        self.locks.load(Ordering::SeqCst)
    }
}

#[async_trait]
impl CryptoController for FakeCryptoController {
    async fn get_status(&self) -> ControllerResult<CryptoStatus> {
        Ok(*lock(&self.status))
    }

    async fn unlock_with_passphrase(&self, _: &str) -> ControllerResult<UnlockResponse> {
        unscripted("unlock_with_passphrase")
    }

    async fn unlock_with_recovery_key(&self, _: &str) -> ControllerResult<UnlockResponse> {
        unscripted("unlock_with_recovery_key")
    }

    async fn rotate_passphrase(&self, _: &str, _: &str) -> ControllerResult<CryptoActionResult> {
        unscripted("rotate_passphrase")
    }

    async fn prepare_encryption(&self) -> ControllerResult<String> {
        unscripted("prepare_encryption")
    }

    async fn enable_encryption(&self, _: &str, _: &str) -> ControllerResult<CryptoActionResult> {
        unscripted("enable_encryption")
    }

    async fn reset_passphrase(&self, _: &str, _: &str) -> ControllerResult<CryptoActionResult> {
        unscripted("reset_passphrase")
    }

    async fn lock(&self) -> ControllerResult<()> {
        self.locks.fetch_add(1, Ordering::SeqCst);
        lock(&self.status).locked = true;
        Ok(())
    }
}

/// A sync controller that reports a settable status.
pub struct FakeSyncController {
    status: Mutex<SurfaceSyncStatus>,
}

impl FakeSyncController {
    /// A controller reporting `status`.
    pub fn with(status: SurfaceSyncStatus) -> Arc<Self> {
        Arc::new(Self {
            status: Mutex::new(status),
        })
    }

    /// Changes the reported status.
    pub fn set(&self, status: SurfaceSyncStatus) {
        *lock(&self.status) = status;
    }
}

#[async_trait]
impl SyncController for FakeSyncController {
    async fn get_status(&self) -> ControllerResult<SurfaceSyncStatus> {
        Ok(*lock(&self.status))
    }
}
