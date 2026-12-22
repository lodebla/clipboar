use serde::{Deserialize, Serialize};
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SurfaceSyncStatus {
    Offline,
    Connecting,
    Live,
    Error,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverlayTargetSummary {
    pub label: String,
    pub adapter: String,
    pub captured_at: f64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggested_ids: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OverlayState {
    pub surface: String,
    pub visible: bool,
    pub target: Option<OverlayTargetSummary>,
    pub paste_warmup: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum DesktopEvent {
    #[serde(rename = "history-invalidated")]
    HistoryInvalidated { revision: f64 },
    #[serde(rename = "quick-armory-invalidated")]
    QuickArmoryInvalidated,
    #[serde(rename = "settings-invalidated")]
    SettingsInvalidated { namespace: String },
    #[serde(rename = "lock-state-changed")]
    LockStateChanged { locked: bool },
    #[serde(rename = "sync-status-changed")]
    SyncStatusChanged { status: SurfaceSyncStatus },
    #[serde(rename = "overlay-state-changed")]
    OverlayStateChanged { state: OverlayState },
    #[serde(rename = "pairing-changed")]
    PairingChanged,
}
