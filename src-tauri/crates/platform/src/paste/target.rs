#[cfg(windows)]
use super::AdapterReadiness;
use super::{InjectionResult, TargetAdapter};
use async_trait::async_trait;
use desktop_contracts::ports::{ClipboardPort, PastePort};
use desktop_contracts::{ClipboardItem, DesktopError, DesktopResult, PasteOutcome, TargetLease};
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::time::Duration;

pub struct TargetCaptureService {
    adapter: Arc<dyn TargetAdapter>,
    excluded_processes: Vec<u32>,
    identity: Mutex<(u64, f64)>,
}
impl TargetCaptureService {
    pub fn new(adapter: Arc<dyn TargetAdapter>, mut excluded_processes: Vec<u32>) -> Self {
        let own_process = std::process::id();
        if !excluded_processes.contains(&own_process) {
            excluded_processes.push(own_process);
        }
        Self {
            adapter,
            excluded_processes,
            identity: Mutex::new((0, -1.0)),
        }
    }
    pub async fn capture_at(&self, now: f64) -> Option<TargetLease> {
        let mut lease = self.adapter.capture().await.ok()??;
        if !now.is_finite()
            || now < 0.0
            || !valid_lease_target(&lease)
            || self
                .excluded_processes
                .iter()
                .any(|id| f64::from(*id) == lease.process_id)
        {
            return None;
        }
        let mut identity = self.identity.lock().expect("capture identity mutex");
        lease.id = uuid::Uuid::new_v4().to_string();
        lease.generation = identity.0 as f64;
        lease.captured_at = now.max(identity.1 + 1.0);
        identity.0 += 1;
        identity.1 = lease.captured_at;
        Some(lease)
    }
    pub fn adapter(&self) -> &Arc<dyn TargetAdapter> {
        &self.adapter
    }
}

fn valid_lease_target(lease: &TargetLease) -> bool {
    !lease.platform.trim().is_empty()
        && !lease.window_id.trim().is_empty()
        && !lease.display_id.trim().is_empty()
        && lease.process_id.is_finite()
        && lease.process_id > 0.0
        && lease.process_id.fract() == 0.0
        && lease.process_id <= 2_147_483_647.0
        && matches!(
            lease.adapter.as_str(),
            "window-keystroke" | "powershell-uia" | "dotnet-helper"
        )
        && [lease.caret_bounds.as_ref(), lease.display_bounds.as_ref()]
            .into_iter()
            .flatten()
            .all(|bounds| {
                [bounds.x, bounds.y, bounds.width, bounds.height]
                    .into_iter()
                    .all(f64::is_finite)
                    && bounds.width >= 0.0
                    && bounds.height >= 0.0
            })
}

/// Low-level shared PastePort adapter. The transaction service supplies restore,
/// suppression and overlay policy; this adapter owns only native target effects.
pub struct NativePastePort {
    capture: TargetCaptureService,
    clipboard: Arc<dyn ClipboardPort>,
}
impl NativePastePort {
    pub fn new(
        adapter: Arc<dyn TargetAdapter>,
        clipboard: Arc<dyn ClipboardPort>,
        excluded: Vec<u32>,
    ) -> Self {
        Self {
            capture: TargetCaptureService::new(adapter, excluded),
            clipboard,
        }
    }
}
#[async_trait]
impl PastePort for NativePastePort {
    async fn capture_target(&self) -> DesktopResult<TargetLease> {
        self.capture
            .capture_at(crate::clipboard::now_ms() as f64)
            .await
            .ok_or_else(|| {
                DesktopError::new("TARGET_UNAVAILABLE", "No external target is available")
            })
    }
    async fn inject(
        &self,
        lease: &TargetLease,
        items: &[ClipboardItem],
    ) -> DesktopResult<PasteOutcome> {
        self.clipboard.write_items(items)?;
        let adapter = self.capture.adapter();
        if !adapter.is_valid(lease).await? {
            return Ok(super::result(
                &lease.adapter,
                "target-stale",
                true,
                false,
                Some("target.stale"),
            ));
        }
        if !adapter.reactivate(lease).await? {
            return Ok(super::result(
                &lease.adapter,
                "permission-denied",
                true,
                false,
                Some("target.reactivation-failed"),
            ));
        }
        let injection = adapter.inject_paste(lease).await?;
        Ok(match injection {
            InjectionResult::Confirmed => {
                super::result(&lease.adapter, "confirmed", true, true, None)
            }
            InjectionResult::Unverified => {
                super::result(&lease.adapter, "injected-unverified", true, true, None)
            }
            InjectionResult::Failed => super::result(
                &lease.adapter,
                "copied-only",
                true,
                false,
                Some("paste.injection-rejected"),
            ),
        })
    }
    async fn restore_focus(&self, lease: &TargetLease) -> DesktopResult<()> {
        if self.capture.adapter().reactivate(lease).await? {
            Ok(())
        } else {
            Err(DesktopError::new(
                "TARGET_UNAVAILABLE",
                "The target could not be restored",
            ))
        }
    }
}

#[cfg(windows)]
struct WorkerState {
    worker: Option<Arc<crate::windows::StaThread>>,
    warming: bool,
    disposed: bool,
}
#[cfg(windows)]
pub struct WindowsTargetAdapter {
    state: Mutex<WorkerState>,
    readiness: tokio::sync::watch::Sender<AdapterReadiness>,
}
#[cfg(windows)]
impl Default for WindowsTargetAdapter {
    fn default() -> Self {
        Self::new()
    }
}
#[cfg(windows)]
impl WindowsTargetAdapter {
    pub fn new() -> Self {
        let (readiness, _) = tokio::sync::watch::channel(AdapterReadiness::Starting);
        Self {
            state: Mutex::new(WorkerState {
                worker: None,
                warming: false,
                disposed: false,
            }),
            readiness,
        }
    }
    fn worker(&self) -> DesktopResult<Arc<crate::windows::StaThread>> {
        self.state
            .lock()
            .map_err(|_| target_error())?
            .worker
            .as_ref()
            .cloned()
            .ok_or_else(target_error)
    }
    async fn operation<T: Send + 'static>(
        &self,
        timeout: Duration,
        work: impl FnOnce() -> DesktopResult<T> + Send + 'static,
    ) -> DesktopResult<T> {
        let worker = self.worker()?;
        tokio::task::spawn_blocking(move || worker.call_timeout(timeout, work))
            .await
            .map_err(|_| target_error())?
    }
}
#[cfg(windows)]
fn target_error() -> DesktopError {
    DesktopError::new(
        "NATIVE_ADAPTER_UNAVAILABLE",
        "The target adapter is unavailable",
    )
}
#[cfg(windows)]
fn handle(lease: &TargetLease) -> Option<(u64, u32)> {
    let value = lease
        .window_id
        .strip_prefix("0x")
        .or_else(|| lease.window_id.strip_prefix("0X"))?;
    if value.len() > 16
        || value.is_empty()
        || !lease.process_id.is_finite()
        || lease.process_id.fract() != 0.0
        || lease.process_id <= 0.0
        || lease.process_id > 2_147_483_647.0
    {
        return None;
    }
    let handle = u64::from_str_radix(value, 16).ok()?;
    (handle > 0 && handle <= 9_007_199_254_740_991).then_some((handle, lease.process_id as u32))
}
#[cfg(windows)]
#[async_trait]
impl TargetAdapter for WindowsTargetAdapter {
    fn readiness(&self) -> AdapterReadiness {
        *self.readiness.borrow()
    }
    fn readiness_changes(&self) -> Option<tokio::sync::watch::Receiver<AdapterReadiness>> {
        Some(self.readiness.subscribe())
    }
    async fn warm(&self) -> DesktopResult<()> {
        {
            let mut state = self.state.lock().map_err(|_| target_error())?;
            if state.disposed {
                return Err(target_error());
            }
            if state.warming || state.worker.is_some() {
                return Ok(());
            }
            state.warming = true;
        }
        let worker = tokio::task::spawn_blocking(|| crate::windows::StaThread::new("target"))
            .await
            .map_err(|_| target_error())
            .and_then(|result| result);
        let mut state = self.state.lock().map_err(|_| target_error())?;
        state.warming = false;
        if state.disposed {
            return Err(target_error());
        }
        match worker {
            Ok(worker) => {
                state.worker = Some(Arc::new(worker));
                self.readiness.send_replace(AdapterReadiness::Ready);
                Ok(())
            }
            Err(error) => {
                self.readiness.send_replace(AdapterReadiness::Unavailable);
                Err(error)
            }
        }
    }
    async fn dispose(&self) {
        let worker = {
            let mut state = self.state.lock().expect("target worker mutex");
            state.disposed = true;
            state.worker.take()
        };
        self.readiness.send_replace(AdapterReadiness::Unavailable);
        drop(worker);
    }
    async fn capture(&self) -> DesktopResult<Option<TargetLease>> {
        self.operation(Duration::from_millis(750), || {
            use clipboard_manager_host_helper::{paste, protocol::DesktopRect};
            let rect = |value: DesktopRect| desktop_contracts::DesktopRectangle {
                x: f64::from(value.x),
                y: f64::from(value.y),
                width: f64::from(value.width),
                height: f64::from(value.height),
            };
            let model = |value: String| {
                if value.contains('\u{fdd0}') {
                    desktop_contracts::native_string(&value)
                } else {
                    value
                }
            };
            Ok(paste::capture().map(|target| TargetLease {
                id: String::new(),
                generation: 0.0,
                captured_at: 0.0,
                platform: "win32".into(),
                window_id: target.window_id,
                process_id: f64::from(target.process_id),
                executable_name: Some(model(target.executable_name)),
                display_id: model(target.display_id),
                adapter: "window-keystroke".into(),
                caret_bounds: target.caret_bounds.map(rect),
                display_bounds: Some(rect(target.display_bounds)),
            }))
        })
        .await
    }
    async fn is_valid(&self, lease: &TargetLease) -> DesktopResult<bool> {
        let Some((handle, pid)) = handle(lease) else {
            return Ok(false);
        };
        self.operation(Duration::from_secs(3), move || {
            Ok(clipboard_manager_host_helper::paste::validate(handle, pid))
        })
        .await
    }
    async fn reactivate(&self, lease: &TargetLease) -> DesktopResult<bool> {
        let Some((handle, pid)) = handle(lease) else {
            return Ok(false);
        };
        self.operation(Duration::from_secs(3), move || {
            Ok(clipboard_manager_host_helper::paste::reactivate(
                handle, pid,
            ))
        })
        .await
    }
    async fn inject_paste(&self, lease: &TargetLease) -> DesktopResult<InjectionResult> {
        let Some((handle, pid)) = handle(lease) else {
            return Ok(InjectionResult::Failed);
        };
        self.operation(Duration::from_secs(3), move || {
            Ok(
                match clipboard_manager_host_helper::paste::paste(handle, pid) {
                    "confirmed" => InjectionResult::Confirmed,
                    "unverified" => InjectionResult::Unverified,
                    _ => InjectionResult::Failed,
                },
            )
        })
        .await
    }
}
