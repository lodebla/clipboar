use super::{AdapterReadiness, TargetCaptureService};
use async_trait::async_trait;
use desktop_contracts::{DesktopResult, TargetLease};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OverlaySource {
    Tooltip,
    QuickArmory,
}
impl OverlaySource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tooltip => "tooltip",
            Self::QuickArmory => "quick-armory",
        }
    }
    fn index(self) -> usize {
        match self {
            Self::Tooltip => 0,
            Self::QuickArmory => 1,
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PasteWarmup {
    Starting,
    ReadyNextOpen,
}

#[async_trait]
pub trait OverlayUi: Send + Sync {
    async fn show(&self, source: OverlaySource) -> DesktopResult<()>;
    async fn hide(&self, source: OverlaySource) -> DesktopResult<()>;
    fn is_visible(&self, source: OverlaySource) -> bool;
    fn inherit_from(&self, _: OverlaySource) -> Option<OverlaySource> {
        None
    }
    fn warmup_changed(&self, _: OverlaySource) {}
}
#[derive(Clone, Copy, PartialEq)]
enum Phase {
    Idle,
    Capturing,
    Showing,
}
struct PendingOpen {
    source: OverlaySource,
    revision: u64,
    done: tokio::sync::oneshot::Sender<DesktopResult<()>>,
}
struct OverlayState {
    leases: [Option<TargetLease>; 2],
    warmup: [Option<PasteWarmup>; 2],
    revisions: [u64; 2],
    pending: VecDeque<PendingOpen>,
    phase: Phase,
    closed: bool,
}
pub struct OverlayLeaseCoordinator {
    capture: Arc<TargetCaptureService>,
    ui: Arc<dyn OverlayUi>,
    state: Mutex<OverlayState>,
}
impl OverlayLeaseCoordinator {
    pub fn new(capture: Arc<TargetCaptureService>, ui: Arc<dyn OverlayUi>) -> Self {
        Self {
            capture,
            ui,
            state: Mutex::new(OverlayState {
                leases: [None, None],
                warmup: [None, None],
                revisions: [0, 0],
                pending: VecDeque::new(),
                phase: Phase::Idle,
                closed: false,
            }),
        }
    }
    pub async fn open(self: &Arc<Self>, source: OverlaySource) -> DesktopResult<()> {
        let (done, wait) = tokio::sync::oneshot::channel();
        let launch = {
            let mut state = self.state.lock().expect("overlay mutex");
            if state.closed || state.phase == Phase::Showing {
                return Ok(());
            }
            state.revisions[source.index()] += 1;
            let revision = state.revisions[source.index()];
            state.pending.push_back(PendingOpen {
                source,
                revision,
                done,
            });
            let launch = state.phase == Phase::Idle;
            if launch {
                state.phase = Phase::Capturing;
            }
            launch
        };
        if launch {
            let coordinator = self.clone();
            tokio::spawn(async move {
                coordinator.drain().await;
            });
        }
        wait.await.unwrap_or_else(|_| {
            Err(desktop_contracts::DesktopError::new(
                "OVERLAY_OPEN_FAILED",
                "The overlay could not be opened",
            ))
        })
    }
    async fn drain(&self) {
        let mut batch = Vec::new();
        loop {
            let next = {
                let mut state = self.state.lock().expect("overlay mutex");
                let next = state.pending.pop_front();
                if next.is_none() {
                    state.phase = Phase::Showing;
                }
                next
            };
            let Some(next) = next else {
                break;
            };
            let mut lease = self
                .capture
                .capture_at(crate::clipboard::now_ms() as f64)
                .await;
            if lease.is_none()
                && let Some(donor) = self
                    .ui
                    .inherit_from(next.source)
                    .filter(|donor| *donor != next.source)
            {
                lease = self.lease_for(donor);
            }
            batch.push((next, lease));
            // Shortcut callbacks already queued by capture continuations must
            // capture before a shown overlay can steal foreground focus.
            tokio::task::yield_now().await;
        }
        for (next, lease) in batch {
            let show = {
                let mut state = self.state.lock().expect("overlay mutex");
                let index = next.source.index();
                if state.closed || state.revisions[index] != next.revision {
                    false
                } else {
                    state.warmup[index] = (lease.is_none()
                        && self.capture.adapter().readiness() == AdapterReadiness::Starting)
                        .then_some(PasteWarmup::Starting);
                    state.leases[index] = lease;
                    true
                }
            };
            let result = if show {
                self.ui.show(next.source).await
            } else {
                Ok(())
            };
            let _ = next.done.send(result);
        }
        self.state.lock().expect("overlay mutex").phase = Phase::Idle;
    }
    pub fn lease_for(&self, source: OverlaySource) -> Option<TargetLease> {
        self.state.lock().expect("overlay mutex").leases[source.index()].clone()
    }
    pub fn paste_warmup_for(&self, source: OverlaySource) -> Option<PasteWarmup> {
        self.state.lock().expect("overlay mutex").warmup[source.index()]
    }
    pub fn update_readiness(&self, readiness: AdapterReadiness) {
        if readiness == AdapterReadiness::Starting {
            return;
        }
        let changed = {
            let mut state = self.state.lock().expect("overlay mutex");
            [OverlaySource::Tooltip, OverlaySource::QuickArmory]
                .into_iter()
                .filter(|source| {
                    let warmup = &mut state.warmup[source.index()];
                    if warmup.is_none()
                        || (readiness == AdapterReadiness::Ready
                            && *warmup != Some(PasteWarmup::Starting))
                    {
                        false
                    } else {
                        *warmup = (readiness == AdapterReadiness::Ready)
                            .then_some(PasteWarmup::ReadyNextOpen);
                        true
                    }
                })
                .collect::<Vec<_>>()
        };
        for source in changed {
            self.ui.warmup_changed(source);
        }
    }
    pub async fn hide_for(&self, source: OverlaySource) -> DesktopResult<()> {
        self.ui.hide(source).await
    }
    pub fn close(&self) {
        self.state.lock().expect("overlay mutex").closed = true;
    }
}

struct ToggleIntent {
    started: u64,
    cancelled: bool,
}
pub struct OverlayToggle {
    source: OverlaySource,
    coordinator: Arc<OverlayLeaseCoordinator>,
    ui: Arc<dyn OverlayUi>,
    pending: Mutex<Option<ToggleIntent>>,
}
impl OverlayToggle {
    pub fn new(
        source: OverlaySource,
        coordinator: Arc<OverlayLeaseCoordinator>,
        ui: Arc<dyn OverlayUi>,
    ) -> Self {
        Self {
            source,
            coordinator,
            ui,
            pending: Mutex::new(None),
        }
    }
    pub async fn toggle_at(&self, now: u64) -> DesktopResult<()> {
        let visible = {
            let mut pending = self.pending.lock().expect("toggle mutex");
            if let Some(intent) = pending.as_mut() {
                if now.saturating_sub(intent.started) <= 500 {
                    intent.cancelled = true;
                }
                return Ok(());
            }
            let visible = self.ui.is_visible(self.source);
            if !visible {
                *pending = Some(ToggleIntent {
                    started: now,
                    cancelled: false,
                });
            }
            visible
        };
        if visible {
            return self.ui.hide(self.source).await;
        }
        let opened = self.coordinator.open(self.source).await;
        let cancelled = self
            .pending
            .lock()
            .expect("toggle mutex")
            .take()
            .is_some_and(|intent| intent.cancelled);
        opened?;
        if cancelled {
            self.ui.hide(self.source).await?;
        }
        Ok(())
    }
}
