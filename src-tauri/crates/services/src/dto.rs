//! Response DTOs not covered by `desktop-contracts`. They serialize to the exact
//! wire JSON that `Channel::parse_response` validates (camelCase, optional
//! members omitted when absent).
use desktop_contracts::{
    Commit, HistoryPayload, HistoryThumbnail, QuickSlotView, Replacement,
};
use serde::{Deserialize, Serialize};

/// Which overlay a renderer addresses with `overlay:get-state`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum OverlaySurface {
    #[serde(rename = "tooltip")]
    Tooltip,
    #[serde(rename = "quick-armory")]
    QuickArmory,
}

impl OverlaySurface {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Tooltip => "tooltip",
            Self::QuickArmory => "quick-armory",
        }
    }
}

/// The result every history mutation resolves with (`HistoryMutation` in TS).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMutation {
    pub revision: f64,
    pub reason: String,
    pub ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retention_dropped_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement: Option<Replacement>,
}

impl From<&Commit> for HistoryMutation {
    fn from(commit: &Commit) -> Self {
        Self {
            revision: commit.revision,
            reason: commit.reason.clone(),
            ids: commit.ids.clone(),
            undo_token: commit.undo_token.clone(),
            expires_at: commit.expires_at,
            retention_dropped_ids: commit.retention_dropped_ids.clone(),
            replacement: commit.replacement.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HistoryPayloadResponse {
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<HistoryPayload>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct HistoryThumbnailResponse {
    pub success: bool,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail: Option<HistoryThumbnail>,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct QuickSlotMutationResult {
    pub success: bool,
    pub slots: Vec<QuickSlotView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict: Option<QuickSlotView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CryptoMode {
    Plain,
    Encrypted,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CryptoStatus {
    pub mode: CryptoMode,
    pub locked: bool,
    pub key_version: u32,
}

/// `crypto:unlock` / `crypto:unlock-recovery` response (`success` discriminates).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockResponse {
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<CryptoMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Result of a crypto settings action; `error` is one of the `CryptoActionError` codes.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CryptoActionResult {
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct OpenLinkResult {
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowserPairingStatus {
    Pending,
    Paired,
    Postponed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingShortcuts {
    pub toggle_tooltip: String,
    pub toggle_armory: String,
    pub pause_watcher: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnboardingStateResponse {
    pub active: bool,
    pub completed_at: Option<f64>,
    pub browser_pairing: BrowserPairingStatus,
    pub profile_mode: CryptoMode,
    pub launch_at_login: bool,
    pub shortcuts: OnboardingShortcuts,
    pub shortcut_conflicts: Vec<String>,
    pub direct_paste: bool,
}

/// The profile type chosen on the first-run screen (`setup:create-profile`).
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum ProfileChoice {
    Plain,
    #[serde(rename_all = "camelCase")]
    Encrypted {
        passphrase: String,
        recovery_confirmation: String,
    },
}

impl std::fmt::Debug for ProfileChoice {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Plain => formatter.write_str("ProfileChoice::Plain"),
            Self::Encrypted { .. } => formatter.write_str("ProfileChoice::Encrypted(<redacted>)"),
        }
    }
}
