//! First-run onboarding (Phase B) state and controller.
//!
//! Ports the onboarding half of `src-electron/install/first-run.ts` and the
//! onboarding controller of the IPC component in
//! `src-electron/runtime/app-runtime.ts`.
//!
//! Phase A (the profile choice) is [`crate::setup`]. Phase B runs in Settings once
//! the runtime is up: launch at login, browser pairing or an explicit postpone,
//! shortcut and paste checks. `onboarding.json` records its progress and exists
//! only for profiles created through Phase A, so profiles that predate onboarding
//! are never interrupted.
use crate::controllers::{ControllerResult, OnboardingController, PairingController};
use crate::deps::{DirectPasteProbe, SettingsView, ShortcutStatus};
use crate::dto::{BrowserPairingStatus, CryptoMode, OnboardingShortcuts, OnboardingStateResponse};
use crate::ports::BuildInfo;
use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult, ports::Clock};
use desktop_crypto::ProfileCrypto;
use desktop_store::atomic::write_atomic_json;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

/// File name of the onboarding progress document, directly below the user-data root.
pub const ONBOARDING_FILE: &str = "onboarding.json";

/// Environment switch that enables first run in development and E2E builds.
pub const ONBOARDING_ENV: &str = "CLIPBOARD_DESKTOP_ONBOARDING";

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// First run is enabled in installed builds; development and the E2E harness opt
/// in with `CLIPBOARD_DESKTOP_ONBOARDING=1`. `env` looks up one variable.
pub fn first_run_enabled(build: &BuildInfo, env: impl Fn(&str) -> Option<String>) -> bool {
    build.packaged || env(ONBOARDING_ENV).as_deref() == Some("1")
}

/// Persisted Phase B progress (`version` is always 1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OnboardingState {
    /// Completion time in epoch milliseconds, `None` while Phase B is active.
    pub completed_at: Option<i64>,
    /// How the browser pairing step ended.
    pub browser_pairing: BrowserPairingStatus,
}

fn pairing_name(status: BrowserPairingStatus) -> &'static str {
    match status {
        BrowserPairingStatus::Pending => "pending",
        BrowserPairingStatus::Paired => "paired",
        BrowserPairingStatus::Postponed => "postponed",
    }
}

fn parse_pairing(name: &str) -> Option<BrowserPairingStatus> {
    match name {
        "pending" => Some(BrowserPairingStatus::Pending),
        "paired" => Some(BrowserPairingStatus::Paired),
        "postponed" => Some(BrowserPairingStatus::Postponed),
        _ => None,
    }
}

/// `Number.isSafeInteger` for a JSON number.
fn safe_integer(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER).then_some(number as i64)
}

/// Reads `<user_data>/onboarding.json`. A missing, unreadable or invalid file is
/// `None`: the profile predates onboarding or is not in Phase B.
pub fn read_onboarding_state(user_data: &Path) -> Option<OnboardingState> {
    let bytes = std::fs::read(user_data.join(ONBOARDING_FILE)).ok()?;
    let value = clipboard_manager_host::json::parse(&bytes).ok()?;
    if value.get("version").and_then(Value::as_f64) != Some(1.0) {
        return None;
    }
    let completed_at = match value.get("completedAt")? {
        Value::Null => None,
        other => Some(safe_integer(other)?),
    };
    let browser_pairing = parse_pairing(value.get("browserPairing")?.as_str()?)?;
    Some(OnboardingState {
        completed_at,
        browser_pairing,
    })
}

/// Atomically writes `<user_data>/onboarding.json` (compact JSON, trailing LF).
pub fn write_onboarding_state(user_data: &Path, state: &OnboardingState) -> DesktopResult<()> {
    write_atomic_json(
        &user_data.join(ONBOARDING_FILE),
        &json!({
            "version": 1,
            "completedAt": state.completed_at,
            "browserPairing": pairing_name(state.browser_pairing),
        }),
    )
}

/// Constructor dependencies of [`OnboardingService`].
pub struct OnboardingDeps {
    /// The user-data root that holds `onboarding.json`.
    pub user_data_root: PathBuf,
    /// Counts paired browsers.
    pub pairing: Arc<dyn PairingController>,
    /// Source of `launchAtLogin` and the three onboarding shortcuts.
    pub settings: Arc<dyn SettingsView>,
    /// The profile whose mode is reported.
    pub crypto: Arc<ProfileCrypto>,
    /// Shortcut registration state; `None` while the shortcuts component is not running.
    pub shortcuts: Option<Arc<dyn ShortcutStatus>>,
    /// Whether direct paste into the previous app is available.
    pub direct_paste: Arc<dyn DirectPasteProbe>,
    /// Completion timestamp.
    pub clock: Arc<dyn Clock>,
}

/// Implements [`OnboardingController`].
pub struct OnboardingService {
    deps: OnboardingDeps,
}

impl OnboardingService {
    /// Builds the controller; the progress file is read per request.
    pub fn new(deps: OnboardingDeps) -> Arc<Self> {
        Arc::new(Self { deps })
    }

    async fn paired_browsers(&self) -> DesktopResult<usize> {
        Ok(self.deps.pairing.get_state().await?.paired.len())
    }
}

#[async_trait]
impl OnboardingController for OnboardingService {
    async fn get_state(&self) -> ControllerResult<OnboardingStateResponse> {
        let root = &self.deps.user_data_root;
        let mut state = read_onboarding_state(root);
        // A browser paired later (from Settings) completes a postponed pairing.
        if let Some(current) = &mut state
            && current.browser_pairing == BrowserPairingStatus::Postponed
            && self.paired_browsers().await? > 0
        {
            current.browser_pairing = BrowserPairingStatus::Paired;
            write_onboarding_state(root, current)?;
        }
        let desktop = self.deps.settings.desktop().await?;
        let shortcut = |action: &str| desktop.shortcuts.get(action).cloned().unwrap_or_default();
        let conflicts = self
            .deps
            .shortcuts
            .as_ref()
            .map(|shortcuts| shortcuts.conflicts())
            .unwrap_or_default();
        Ok(OnboardingStateResponse {
            // Phase B runs for profiles created by first-run setup until completed.
            active: state.is_some_and(|state| state.completed_at.is_none()),
            completed_at: state
                .and_then(|state| state.completed_at)
                .map(|at| at as f64),
            browser_pairing: state
                .map_or(BrowserPairingStatus::Pending, |state| state.browser_pairing),
            profile_mode: if self.deps.crypto.is_encrypted() {
                CryptoMode::Encrypted
            } else {
                CryptoMode::Plain
            },
            launch_at_login: desktop.launch_at_login,
            shortcuts: OnboardingShortcuts {
                toggle_tooltip: shortcut("toggleTooltip"),
                toggle_armory: shortcut("toggleArmory"),
                pause_watcher: shortcut("pauseWatcher"),
            },
            shortcut_conflicts: conflicts
                .into_iter()
                .map(|conflict| conflict.action)
                .collect(),
            direct_paste: self.deps.direct_paste.direct_paste_available().await,
        })
    }

    async fn complete(&self, browser_pairing: BrowserPairingStatus) -> ControllerResult<()> {
        // The renderer cannot claim a pairing that does not exist.
        if browser_pairing == BrowserPairingStatus::Paired && self.paired_browsers().await? == 0 {
            return Err(DesktopError::new("NOT_PAIRED", "NOT_PAIRED"));
        }
        write_onboarding_state(
            &self.deps.user_data_root,
            &OnboardingState {
                completed_at: Some(self.deps.clock.now_ms() as i64),
                browser_pairing,
            },
        )?;
        Ok(())
    }
}
