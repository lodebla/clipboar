//! Legacy history migration: ports `tests/unit/electron/profile-migration.test.ts` and the
//! legacy-migration wiring (`runLegacyMigration`, `pendingLegacyHome`) of `app-runtime.ts`.
mod settings_support;

use async_trait::async_trait;
use desktop_contracts::{
    ClipboardItem, DesktopError, DesktopEvent, DesktopResult,
    ports::{Clock, HistoryStore},
};
use desktop_crypto::UnlockSecret;
use desktop_services::{
    crypto::UnlockListener,
    migration::{
        LegacyImporter, MigrationDeps, MigrationFailure, MigrationOutcome, MigrationRun,
        MigrationService, StoreLegacyImporter, legacy_history_path, migrate_legacy_history,
    },
};
use settings_support::{Fixture, PASSPHRASE, TestClock};
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};

const LEGACY: &str = r#"[
  {"id":"a","type":"text","content":"first legacy clip","timestamp":1700000000000,"isPinned":true,"source":"extension"},
  {"id":"b","type":"link","content":"https://example.com/legacy","timestamp":1700000001000,"isPinned":false}
]"#;

/// 2026-09-28T10:00:00.123Z.
const NOW_MS: u64 = 1_790_589_600_123;

enum Mode {
    CommitAll,
    Commit(usize),
    Fail,
}

struct ScriptedImporter {
    mode: Mode,
    received: Mutex<Vec<ClipboardItem>>,
    calls: AtomicUsize,
}

impl ScriptedImporter {
    fn new(mode: Mode) -> Self {
        Self {
            mode,
            received: Mutex::new(Vec::new()),
            calls: AtomicUsize::new(0),
        }
    }
}

#[async_trait]
impl LegacyImporter for ScriptedImporter {
    async fn import_items(&self, items: Vec<ClipboardItem>) -> DesktopResult<usize> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let count = items.len();
        self.received.lock().unwrap().extend(items);
        // Lets a concurrent caller observe the attempt in flight.
        tokio::task::yield_now().await;
        match self.mode {
            Mode::CommitAll => Ok(count),
            Mode::Commit(committed) => Ok(committed),
            Mode::Fail => Err(DesktopError::new("IO", "import failed")),
        }
    }
}

fn write_legacy(home: &Path, contents: &str) -> PathBuf {
    let file = legacy_history_path(home);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, contents).unwrap();
    file
}

fn home() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    (dir, home)
}

// "does nothing without a legacy file"
#[tokio::test]
async fn nothing_to_do_without_a_legacy_file() {
    let (_dir, home) = home();
    let importer = ScriptedImporter::new(Mode::CommitAll);
    let clock = TestClock::new(NOW_MS);
    assert_eq!(
        migrate_legacy_history(&home, &importer, &clock).await,
        MigrationOutcome::None
    );
    assert_eq!(importer.calls.load(Ordering::SeqCst), 0);
}

// "imports every clip, then keeps the legacy file as a timestamped backup, once"
#[tokio::test]
async fn imports_every_clip_then_keeps_a_timestamped_backup_once() {
    let (_dir, home) = home();
    let file = write_legacy(&home, LEGACY);
    let importer = ScriptedImporter::new(Mode::CommitAll);
    let clock = TestClock::new(NOW_MS);
    let outcome = migrate_legacy_history(&home, &importer, &clock).await;
    let backup = file
        .parent()
        .unwrap()
        .join("history.json.migrated-2026-09-28T10-00-00-123Z");
    assert_eq!(
        outcome,
        MigrationOutcome::Migrated {
            imported: 2,
            backup: backup.clone()
        }
    );
    assert!(!file.exists());
    assert_eq!(std::fs::read_to_string(&backup).unwrap(), LEGACY);
    {
        let received = importer.received.lock().unwrap();
        assert_eq!(received[0].content, "first legacy clip");
        assert!(received[0].is_pinned);
        assert_eq!(received[0].source, "extension");
        assert_eq!(received[1].content, "https://example.com/legacy");
        assert!(!received[1].is_pinned);
        assert_eq!(received[1].source, "desktop");
    }
    // A second start finds nothing left to migrate.
    assert_eq!(
        migrate_legacy_history(&home, &importer, &clock).await,
        MigrationOutcome::None
    );
    assert_eq!(importer.calls.load(Ordering::SeqCst), 1);
}

// "leaves the legacy file in place when it is unreadable or the import is incomplete"
#[tokio::test]
async fn failures_leave_the_legacy_file_in_place() {
    let clock = TestClock::new(NOW_MS);
    let importer = ScriptedImporter::new(Mode::CommitAll);

    let (_dir, home_dir) = home();
    let file = write_legacy(&home_dir, "not json");
    assert_eq!(
        migrate_legacy_history(&home_dir, &importer, &clock).await,
        MigrationOutcome::Failed(MigrationFailure::LegacyUnreadable)
    );
    assert!(file.is_file());

    let invalid_documents = [
        "{}",
        "[1]",
        r#"[{"type":"text"}]"#,
        r#"[{"type":"audio","content":"x","timestamp":1}]"#,
        r#"[{"type":"text","content":"","timestamp":1}]"#,
        // One bad record makes the whole file invalid: the migration is lossless or nothing.
        r#"[{"type":"text","content":"ok","timestamp":1},{"type":"text","content":"no timestamp"}]"#,
    ];
    for document in invalid_documents {
        std::fs::write(&file, document).unwrap();
        assert_eq!(
            migrate_legacy_history(&home_dir, &importer, &clock).await,
            MigrationOutcome::Failed(MigrationFailure::LegacyInvalid),
            "{document}"
        );
        assert!(file.is_file());
    }
    assert_eq!(importer.calls.load(Ordering::SeqCst), 0);

    std::fs::write(&file, LEGACY).unwrap();
    let partial = ScriptedImporter::new(Mode::Commit(1));
    assert_eq!(
        migrate_legacy_history(&home_dir, &partial, &clock).await,
        MigrationOutcome::Failed(MigrationFailure::VerifyFailed)
    );
    let failing = ScriptedImporter::new(Mode::Fail);
    assert_eq!(
        migrate_legacy_history(&home_dir, &failing, &clock).await,
        MigrationOutcome::Failed(MigrationFailure::ImportFailed)
    );
    assert!(file.is_file());

    // The backup name is taken by a non-empty directory: the rename fails after the import.
    let backup = file
        .parent()
        .unwrap()
        .join("history.json.migrated-2026-09-28T10-00-00-123Z");
    std::fs::create_dir_all(&backup).unwrap();
    std::fs::write(backup.join("occupied"), b"x").unwrap();
    assert_eq!(
        migrate_legacy_history(&home_dir, &importer, &clock).await,
        MigrationOutcome::Failed(MigrationFailure::BackupFailed)
    );
    assert!(file.is_file());
}

#[tokio::test]
async fn an_unreadable_legacy_path_is_a_read_failure() {
    let (_dir, home_dir) = home();
    std::fs::create_dir_all(legacy_history_path(&home_dir)).unwrap();
    let importer = ScriptedImporter::new(Mode::CommitAll);
    let clock = TestClock::new(NOW_MS);
    assert_eq!(
        migrate_legacy_history(&home_dir, &importer, &clock).await,
        MigrationOutcome::Failed(MigrationFailure::LegacyReadFailed)
    );
}

// importClips: content ids, one transaction per clip, each commit announced.
#[tokio::test]
async fn store_importer_commits_clips_and_announces_each_commit() {
    let fixture = Fixture::plain().await;
    let (_dir, home_dir) = home();
    write_legacy(&home_dir, LEGACY);
    let importer = StoreLegacyImporter::new(
        fixture.store.clone(),
        fixture.crypto.clone(),
        fixture.hub.clone(),
    );
    let clock: &dyn Clock = &*fixture.clock;
    let outcome = migrate_legacy_history(&home_dir, &importer, clock).await;
    assert!(matches!(
        outcome,
        MigrationOutcome::Migrated { imported: 2, .. }
    ));
    let exported = fixture.store.export_history().await.unwrap();
    assert!(exported.contains("first legacy clip"));
    assert!(exported.contains("https://example.com/legacy"));
    let announced = fixture
        .events
        .all()
        .iter()
        .filter(|event| matches!(event, DesktopEvent::HistoryInvalidated { .. }))
        .count();
    assert_eq!(announced, 2);
}

fn service(fixture: &Fixture, importer: Arc<dyn LegacyImporter>) -> MigrationService {
    MigrationService::new(MigrationDeps {
        crypto: fixture.crypto.clone(),
        importer,
        clock: fixture.clock.clone(),
        hub: fixture.hub.clone(),
    })
}

// Single flight: concurrent calls share one attempt and its result; diagnostics record it once.
#[tokio::test]
async fn concurrent_migrations_share_one_attempt() {
    let fixture = Fixture::plain().await;
    let (_dir, home_dir) = home();
    write_legacy(&home_dir, LEGACY);
    let importer = Arc::new(ScriptedImporter::new(Mode::CommitAll));
    let migration = service(&fixture, importer.clone());
    let (first, second) = tokio::join!(migration.migrate(&home_dir), migration.migrate(&home_dir));
    assert_eq!(first, second);
    assert!(matches!(
        first,
        MigrationRun::Completed(MigrationOutcome::Migrated { imported: 2, .. })
    ));
    assert_eq!(importer.calls.load(Ordering::SeqCst), 1);
    let codes = fixture.recorded_codes().await;
    assert_eq!(
        codes
            .iter()
            .filter(|code| *code == "LEGACY_HISTORY_MIGRATED")
            .count(),
        1
    );
    assert_eq!(fixture.recorded().await[0]["count"], 2);
}

// A failed attempt is a diagnostic code only.
#[tokio::test]
async fn failures_are_recorded_as_diagnostic_codes() {
    let fixture = Fixture::plain().await;
    let (_dir, home_dir) = home();
    write_legacy(&home_dir, "not json");
    let migration = service(&fixture, Arc::new(ScriptedImporter::new(Mode::CommitAll)));
    assert_eq!(
        migration.migrate(&home_dir).await,
        MigrationRun::Completed(MigrationOutcome::Failed(MigrationFailure::LegacyUnreadable))
    );
    assert_eq!(
        fixture.recorded_codes().await,
        vec!["LEGACY_HISTORY_LEGACY_UNREADABLE".to_owned()]
    );
}

// pendingLegacyHome: deferred while the encrypted profile is locked, retried on unlock.
#[tokio::test]
async fn locked_profile_defers_the_migration_until_unlock() {
    let fixture = Fixture::encrypted().await;
    let (_dir, home_dir) = home();
    let file = write_legacy(&home_dir, LEGACY);
    let importer = Arc::new(StoreLegacyImporter::new(
        fixture.store.clone(),
        fixture.crypto.clone(),
        fixture.hub.clone(),
    ));
    let migration = service(&fixture, importer);
    fixture.crypto.lock();
    assert_eq!(migration.migrate(&home_dir).await, MigrationRun::Locked);
    assert_eq!(migration.pending_home(), Some(home_dir.clone()));
    assert!(file.is_file());

    assert!(
        fixture
            .crypto
            .unlock(UnlockSecret::Passphrase(PASSPHRASE))
            .await
            .is_success()
    );
    migration.profile_unlocked();
    for _ in 0..400 {
        if !file.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(
        !file.exists(),
        "the deferred migration did not run after the unlock"
    );
    for _ in 0..400 {
        if fixture
            .recorded_codes()
            .await
            .contains(&"LEGACY_HISTORY_MIGRATED".to_owned())
        {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(
        fixture
            .recorded_codes()
            .await
            .contains(&"LEGACY_HISTORY_MIGRATED".to_owned())
    );
    assert_eq!(migration.pending_home(), None);
    // The clips went into the encrypted profile through the unlocked store.
    let exported = fixture.store.export_history().await.unwrap();
    assert!(exported.contains("first legacy clip"));
    assert!(exported.contains("https://example.com/legacy"));
}
