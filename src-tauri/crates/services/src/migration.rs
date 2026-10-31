//! Upgrade from the pre-desktop app: its history lived in
//! `~/.clipboard-manager/history.json`, a clip array rewritten on every change.
//!
//! Ports `src-electron/install/profile-migration.ts` and the legacy-migration
//! wiring of `src-electron/runtime/app-runtime.ts` (`runLegacyMigration`,
//! `pendingLegacyHome`, `importClips`). The profile itself keeps the existing
//! `ClipBoard Manager` user-data root, so only the history needs migrating.
//!
//! At startup the clips are imported through the regular import path (content
//! ids, one transaction per clip, so deduplication and retention apply), every
//! clip must have been committed (retention may then drop old ones, as it would
//! have in the old app), and only then the legacy file is renamed to a
//! timestamped backup. Any failure leaves the legacy file in place so the next
//! start retries.
use crate::crypto::UnlockListener;
use crate::hub::Hub;
use async_trait::async_trait;
use desktop_contracts::{
    ClipboardItem, DesktopResult, HistoryCommand,
    ports::{Clock, HistoryStore},
    trim_js,
    validation::{normalize_snippet_tag, parse_sync_clip_item},
};
use desktop_crypto::ProfileCrypto;
use serde_json::{Map, Value, json};
use std::{
    ffi::OsString,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::sync::watch;

/// Location of the pre-desktop history below the user's home directory.
pub fn legacy_history_path(home_dir: &Path) -> PathBuf {
    home_dir.join(".clipboard-manager").join("history.json")
}

/// Why a migration attempt left the legacy file in place.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MigrationFailure {
    /// The file exists but cannot be read.
    LegacyReadFailed,
    /// The file is not valid JSON.
    LegacyUnreadable,
    /// The JSON is not a lossless list of clips (the file is retired only if every record is a clip).
    LegacyInvalid,
    /// The importer failed.
    ImportFailed,
    /// Fewer clips were committed than the file holds.
    VerifyFailed,
    /// The clips were imported but the file could not be renamed (a retry merges the
    /// same clips again, which content ids make idempotent).
    BackupFailed,
}

impl MigrationFailure {
    /// Stable code, as used in diagnostics (`LEGACY_HISTORY_<code>`).
    pub const fn code(self) -> &'static str {
        match self {
            Self::LegacyReadFailed => "LEGACY_READ_FAILED",
            Self::LegacyUnreadable => "LEGACY_UNREADABLE",
            Self::LegacyInvalid => "LEGACY_INVALID",
            Self::ImportFailed => "IMPORT_FAILED",
            Self::VerifyFailed => "VERIFY_FAILED",
            Self::BackupFailed => "BACKUP_FAILED",
        }
    }
}

/// Result of one migration attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MigrationOutcome {
    /// No legacy file exists.
    None,
    /// Every clip was imported and the legacy file renamed to `backup`.
    Migrated {
        /// Number of clips in the legacy file.
        imported: usize,
        /// The timestamped backup the legacy file was renamed to.
        backup: PathBuf,
    },
    /// The legacy file is untouched.
    Failed(MigrationFailure),
}

/// Imports legacy clips into the profile.
#[async_trait]
pub trait LegacyImporter: Send + Sync {
    /// Imports the clips; resolves with how many were committed.
    async fn import_items(&self, items: Vec<ClipboardItem>) -> DesktopResult<usize>;
}

/// `new Date(ms).toISOString()` with `:` and `.` replaced by `-`.
fn backup_stamp(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(86_400_000);
    let millis = epoch_ms.rem_euclid(86_400_000);
    // Civil date from days since 1970-01-01 (proleptic Gregorian).
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}-{:02}-{:02}-{:03}Z",
        millis / 3_600_000,
        millis / 60_000 % 60,
        millis / 1_000 % 60,
        millis % 1_000,
    )
}

/// One legacy record as a store clip, or `None` when it is not a clip: text, link,
/// code or image with non-empty content and a finite, non-negative timestamp.
/// Optional fields the store would reject are dropped, as the oracle's
/// normalization did; the id is replaced by the content id at import.
fn legacy_item(record: &Map<String, Value>) -> Option<ClipboardItem> {
    let kind = record
        .get("type")?
        .as_str()
        .filter(|kind| ["text", "link", "code", "image"].contains(kind))?;
    let content = record
        .get("content")?
        .as_str()
        .filter(|content| !content.is_empty())?;
    let timestamp = record
        .get("timestamp")?
        .as_f64()
        .filter(|timestamp| timestamp.is_finite())?;
    let id = record
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !trim_js(id).is_empty())
        .unwrap_or("legacy");
    let mut candidate = json!({
        "id": id,
        "type": kind,
        "content": content,
        "timestamp": timestamp,
        "isPinned": record.get("isPinned") == Some(&Value::Bool(true)),
        "source": if record.get("source").and_then(Value::as_str) == Some("extension") {
            "extension"
        } else {
            "desktop"
        },
    });
    parse_sync_clip_item(&candidate)?;
    for field in [
        "language",
        "ocrText",
        "sourceApp",
        "snippetTag",
        "positionId",
    ] {
        let Some(value) = record.get(field) else {
            continue;
        };
        let value = if field == "snippetTag" {
            match value.as_str().and_then(normalize_snippet_tag) {
                Some(tag) => Value::String(tag),
                None => continue,
            }
        } else {
            value.clone()
        };
        let mut attempt = candidate.clone();
        attempt[field] = value;
        if parse_sync_clip_item(&attempt).is_some() {
            candidate = attempt;
        }
    }
    parse_sync_clip_item(&candidate)
}

/// Lossless or nothing: every element must be a clip record.
fn legacy_items(parsed: &Value) -> Option<Vec<ClipboardItem>> {
    parsed
        .as_array()?
        .iter()
        .map(|record| legacy_item(record.as_object()?))
        .collect()
}

/// Imports the legacy history once.
///
/// A missing file is [`MigrationOutcome::None`]. `clock` stamps the backup name
/// (`history.json.migrated-<ISO timestamp>` with `:` and `.` replaced by `-`).
pub async fn migrate_legacy_history(
    home_dir: &Path,
    importer: &dyn LegacyImporter,
    clock: &dyn Clock,
) -> MigrationOutcome {
    use MigrationFailure::*;
    let file = legacy_history_path(home_dir);
    let bytes = match tokio::fs::read(&file).await {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return MigrationOutcome::None;
        }
        Err(_) => return MigrationOutcome::Failed(LegacyReadFailed),
    };
    let Ok(parsed) =
        clipboard_manager_host::json::parse(String::from_utf8_lossy(&bytes).as_bytes())
    else {
        return MigrationOutcome::Failed(LegacyUnreadable);
    };
    let Some(items) = legacy_items(&parsed) else {
        return MigrationOutcome::Failed(LegacyInvalid);
    };
    let count = items.len();
    match importer.import_items(items).await {
        Err(_) => return MigrationOutcome::Failed(ImportFailed),
        Ok(committed) if committed != count => return MigrationOutcome::Failed(VerifyFailed),
        Ok(_) => {}
    }
    let mut backup = OsString::from(file.as_os_str());
    backup.push(format!(".migrated-{}", backup_stamp(clock.now_ms() as i64)));
    let backup = PathBuf::from(backup);
    if tokio::fs::rename(&file, &backup).await.is_err() {
        return MigrationOutcome::Failed(BackupFailed);
    }
    MigrationOutcome::Migrated {
        imported: count,
        backup,
    }
}

/// Imports clips through the capture path: content ids (the same content captured
/// in a browser gets the same id), one transaction per clip so that deduplication
/// and retention apply, each commit announced like any history mutation.
pub struct StoreLegacyImporter {
    store: Arc<dyn HistoryStore>,
    crypto: Arc<ProfileCrypto>,
    hub: Arc<Hub>,
}

impl StoreLegacyImporter {
    /// `store` and `crypto` must belong to the same profile.
    pub fn new(store: Arc<dyn HistoryStore>, crypto: Arc<ProfileCrypto>, hub: Arc<Hub>) -> Self {
        Self { store, crypto, hub }
    }
}

#[async_trait]
impl LegacyImporter for StoreLegacyImporter {
    async fn import_items(&self, items: Vec<ClipboardItem>) -> DesktopResult<usize> {
        let mut imported = 0;
        for mut item in items {
            // A clip that cannot be identified or committed is counted by the caller as not imported.
            let Ok(id) = self.crypto.clip_id(item.clip_type, &item.content).await else {
                continue;
            };
            item.id = id;
            if let Ok(commit) = self.store.transact(vec![HistoryCommand::Put(item)]).await {
                self.hub.history_changed(&commit, false);
                imported += 1;
            }
        }
        Ok(imported)
    }
}

/// Constructor dependencies of [`MigrationService`].
pub struct MigrationDeps {
    /// The profile; the migration waits while it is locked.
    pub crypto: Arc<ProfileCrypto>,
    /// Imports the legacy clips.
    pub importer: Arc<dyn LegacyImporter>,
    /// Stamps the backup name.
    pub clock: Arc<dyn Clock>,
    /// Receives the `LEGACY_HISTORY_*` diagnostics.
    pub hub: Arc<Hub>,
}

/// What one [`MigrationService::migrate`] call did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MigrationRun {
    /// The encrypted profile is locked: the home is remembered and retried after the next unlock.
    Locked,
    /// The attempt ran.
    Completed(MigrationOutcome),
}

struct Inner {
    deps: MigrationDeps,
    pending_home: Mutex<Option<PathBuf>>,
    running: Mutex<Option<watch::Receiver<Option<MigrationRun>>>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Clears the single-flight slot even when the leading call is cancelled.
struct Flight<'a>(&'a Inner);

impl Drop for Flight<'_> {
    fn drop(&mut self) {
        *lock(&self.0.running) = None;
    }
}

/// What a migration call does about the shared attempt.
enum Role {
    Leader(watch::Sender<Option<MigrationRun>>),
    Follower(watch::Receiver<Option<MigrationRun>>),
}

impl Inner {
    fn join_or_lead(&self) -> Role {
        let mut running = lock(&self.running);
        if let Some(receiver) = running.as_ref() {
            return Role::Follower(receiver.clone());
        }
        let (sender, receiver) = watch::channel(None);
        *running = Some(receiver);
        Role::Leader(sender)
    }

    async fn migrate(&self, home_dir: &Path) -> MigrationRun {
        loop {
            match self.join_or_lead() {
                Role::Leader(sender) => {
                    let _flight = Flight(self);
                    let run = self.execute(home_dir).await;
                    let _ = sender.send(Some(run.clone()));
                    return run;
                }
                Role::Follower(mut receiver) => {
                    // The leader ends without a result when its call was cancelled: lead instead.
                    if let Ok(run) = receiver.wait_for(Option::is_some).await
                        && let Some(run) = run.clone()
                    {
                        return run;
                    }
                }
            }
        }
    }

    async fn execute(&self, home_dir: &Path) -> MigrationRun {
        if self.deps.crypto.is_locked() {
            // Retried by the next successful unlock.
            *lock(&self.pending_home) = Some(home_dir.to_path_buf());
            return MigrationRun::Locked;
        }
        *lock(&self.pending_home) = None;
        let outcome =
            migrate_legacy_history(home_dir, &*self.deps.importer, &*self.deps.clock).await;
        match &outcome {
            MigrationOutcome::None => {}
            MigrationOutcome::Migrated { imported, .. } => self
                .deps
                .hub
                .record(json!({ "code": "LEGACY_HISTORY_MIGRATED", "count": imported })),
            MigrationOutcome::Failed(failure) => self.deps.hub.record(json!({
                "code": format!("LEGACY_HISTORY_{}", failure.code()),
            })),
        }
        MigrationRun::Completed(outcome)
    }
}

/// Runs the legacy-history migration single-flight and defers it while the
/// encrypted profile is locked.
#[derive(Clone)]
pub struct MigrationService {
    inner: Arc<Inner>,
}

impl MigrationService {
    /// Builds the service; nothing runs until [`MigrationService::migrate`].
    pub fn new(deps: MigrationDeps) -> Self {
        Self {
            inner: Arc::new(Inner {
                deps,
                pending_home: Mutex::new(None),
                running: Mutex::new(None),
            }),
        }
    }

    /// Migrates the history found below `home_dir`. Concurrent calls share one
    /// attempt and its result. While the encrypted profile is locked the home is
    /// remembered and [`MigrationRun::Locked`] returned; the next unlock retries.
    pub async fn migrate(&self, home_dir: &Path) -> MigrationRun {
        self.inner.migrate(home_dir).await
    }

    /// The home whose migration waits for an unlock, if any.
    pub fn pending_home(&self) -> Option<PathBuf> {
        lock(&self.inner.pending_home).clone()
    }
}

impl UnlockListener for MigrationService {
    /// Retries the deferred migration in the background. Needs a Tokio runtime.
    fn profile_unlocked(&self) {
        let Some(home) = self.pending_home() else {
            return;
        };
        let inner = self.inner.clone();
        tokio::spawn(async move {
            inner.migrate(&home).await;
        });
    }
}
