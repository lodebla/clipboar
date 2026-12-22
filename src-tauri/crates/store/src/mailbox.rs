//! Durable mailbox admission is shared with native-host; delivery/ack policy is injected by sync.
use crate::{
    atomic::{ensure_durable_directory, parse_json, remove_file},
    layout::FileLayout,
    search::TextRules,
};
use async_trait::async_trait;
use desktop_contracts::{
    DesktopError, DesktopResult, MailboxDrainResult, RevisionVector, SyncOperation,
    sync::{Revision, compare_hybrid_logical_clock},
};
use indexmap::IndexMap;
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};

pub const MAILBOX_QUOTA_BYTES: u64 = 512 * 1024 * 1024;
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MailboxNamespace {
    Incoming,
    Outgoing,
    Ack,
    DeadLetter,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IncomingRecordKind {
    Sealed,
    Envelope,
    Plain,
}
#[derive(Clone, Debug)]
pub struct IncomingRecord {
    pub file: PathBuf,
    pub name: String,
    pub kind: IncomingRecordKind,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DeadLetterReason {
    Unreadable,
    InvalidOperation,
    UnsupportedSchema,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DrainPoint {
    AfterApply,
    AfterAck,
    MidBatch,
}
#[async_trait]
pub trait MailboxStorage: Send + Sync {
    async fn persist_mailbox_operation(
        &self,
        operation: &SyncOperation,
        namespace: MailboxNamespace,
    ) -> DesktopResult<String>;
    async fn persist_mailbox_acknowledgement(
        &self,
        actor_id: &str,
        vector: &RevisionVector,
    ) -> DesktopResult<String>;
    async fn current_revision_vector(&self) -> DesktopResult<RevisionVector>;
}
#[async_trait]
pub trait MailboxDrainTarget: Send + Sync {
    async fn decode_envelope(&self, bytes: &[u8], storage_id: &str) -> DesktopResult<Value>;
    async fn open_sealed(&self, bytes: &[u8]) -> DesktopResult<Value>;
    async fn apply(&self, operations: Vec<SyncOperation>) -> DesktopResult<()>;
    async fn acknowledge(&self, actor_id: &str, vector: RevisionVector) -> DesktopResult<()>;
    fn is_record_failure(&self, _error: &DesktopError) -> bool {
        true
    }
    fn on_dead_letter(&self, _reason: DeadLetterReason) {}
    fn on_drain_point(&self, _point: DrainPoint) {}
}
pub(crate) fn mailbox_error(error: clipboard_manager_host::mailbox::MailboxError) -> DesktopError {
    use clipboard_manager_host::mailbox::MailboxError;
    match error {
        MailboxError::Full => DesktopError::new("MAILBOX_FULL", "MAILBOX_FULL"),
        MailboxError::Busy => DesktopError::new("MAILBOX_BUSY", "MAILBOX_BUSY"),
        MailboxError::Io => DesktopError::new("IO", "Mailbox I/O failed"),
    }
}
/// The only lock is the host's PID/staleness-aware cross-process admission lock.
pub fn with_admission_lock<T>(
    mailbox: &Path,
    work: impl FnOnce() -> DesktopResult<T>,
) -> DesktopResult<T> {
    clipboard_manager_host::mailbox::with_admission_lock(mailbox, || Ok(work()))
        .map_err(mailbox_error)?
}
/// Reuses host names, codec, dedup, quota and stale-plain-descriptor rejection.
pub fn write_incoming_operations(
    descriptor: &clipboard_manager_host::endpoint::Descriptor,
    operations: &[SyncOperation],
) -> DesktopResult<()> {
    let operations = operations
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()?;
    clipboard_manager_host::mailbox::write_operations(descriptor, &operations)
        .map_err(mailbox_error)
}
fn entries(directory: &Path) -> DesktopResult<Vec<fs::DirEntry>> {
    // TS mailbox enumeration is deliberately best effort, unlike authoritative profile reads.
    let Ok(entries) = fs::read_dir(directory) else {
        return Ok(vec![]);
    };
    entries.map(|entry| entry.map_err(Into::into)).collect()
}
pub fn list_incoming_records(profile_root: &Path) -> DesktopResult<Vec<IncomingRecord>> {
    let incoming = FileLayout::new(profile_root).mailbox_incoming;
    let mut records = Vec::new();
    for entry in entries(&incoming)? {
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| DesktopError::invalid("Non-Unicode mailbox name"))?;
        let kind = entry.file_type()?;
        if kind.is_dir() {
            for nested in entries(&entry.path())? {
                let nested_name = nested
                    .file_name()
                    .into_string()
                    .map_err(|_| DesktopError::invalid("Non-Unicode mailbox name"))?;
                if nested.file_type()?.is_file() && nested_name.ends_with(".json") {
                    records.push(IncomingRecord {
                        file: nested.path(),
                        name: format!("{name}/{nested_name}"),
                        kind: IncomingRecordKind::Plain,
                    });
                }
            }
        } else if kind.is_file() {
            let kind = if name.ends_with(".sealed") {
                Some(IncomingRecordKind::Sealed)
            } else if name.ends_with(".envelope") {
                Some(IncomingRecordKind::Envelope)
            } else {
                None
            };
            if let Some(kind) = kind {
                records.push(IncomingRecord {
                    file: entry.path(),
                    name,
                    kind,
                });
            }
        }
    }
    let rules = TextRules::new("en-US")?;
    records.sort_by(|a, b| rules.compare(&a.name, &b.name));
    Ok(records)
}
pub fn incoming_mailbox_bytes(profile_root: &Path) -> DesktopResult<u64> {
    directory_bytes(&FileLayout::new(profile_root).mailbox_incoming)
}
pub(crate) fn directory_bytes(directory: &Path) -> DesktopResult<u64> {
    let mut bytes = 0u64;
    for entry in entries(directory)? {
        let kind = entry.file_type()?;
        if kind.is_dir() {
            bytes = bytes.saturating_add(directory_bytes(&entry.path())?);
        } else if kind.is_file() {
            bytes = bytes.saturating_add(fs::symlink_metadata(entry.path())?.len());
        }
    }
    Ok(bytes)
}
pub fn acknowledgement_vectors(operations: &[SyncOperation]) -> IndexMap<String, RevisionVector> {
    let mut clocks: IndexMap<&str, &desktop_contracts::HybridLogicalClock> = IndexMap::new();
    for operation in operations {
        if clocks
            .get(operation.actor_id.as_str())
            .is_none_or(|c| compare_hybrid_logical_clock(c, &operation.clock).is_lt())
        {
            clocks.insert(&operation.actor_id, &operation.clock);
        }
    }
    clocks
        .into_iter()
        .map(|(actor, clock)| {
            (
                actor.into(),
                IndexMap::from([(
                    actor.into(),
                    Revision {
                        wall_time: clock.wall_time,
                        counter: clock.counter,
                    },
                )]),
            )
        })
        .collect()
}
fn dead_letter(
    layout: &FileLayout,
    record: &IncomingRecord,
    reason: DeadLetterReason,
    deps: &dyn MailboxDrainTarget,
) -> DesktopResult<()> {
    ensure_durable_directory(&layout.mailbox_dead_letter)?;
    let mut name = uuid::Uuid::new_v4().to_string();
    if let Some(extension) = record.file.extension() {
        name.push('.');
        name.push_str(
            extension
                .to_str()
                .ok_or_else(|| DesktopError::invalid("Non-Unicode mailbox extension"))?,
        );
    }
    fs::rename(&record.file, layout.mailbox_dead_letter.join(name))?;
    deps.on_dead_letter(reason);
    Ok(())
}
pub async fn drain_mailbox(
    profile_root: &Path,
    deps: &dyn MailboxDrainTarget,
    batch_size: usize,
) -> DesktopResult<MailboxDrainResult> {
    if batch_size == 0 {
        return Err(DesktopError::invalid("Mailbox batch size must be positive"));
    }
    let layout = FileLayout::new(profile_root);
    let mut valid = Vec::new();
    let mut rejected = 0;
    let mut unavailable = 0;
    for record in list_incoming_records(profile_root)? {
        let bytes = match fs::read(&record.file) {
            Ok(bytes) => bytes,
            Err(_) => {
                unavailable += 1;
                continue;
            }
        };
        let value = match record.kind {
            IncomingRecordKind::Sealed => deps.open_sealed(&bytes).await,
            IncomingRecordKind::Envelope => {
                let id = record
                    .file
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .ok_or_else(|| DesktopError::invalid("Invalid envelope filename"))?;
                deps.decode_envelope(&bytes, id).await
            }
            IncomingRecordKind::Plain => parse_json(&bytes),
        };
        let value = match value {
            Ok(value) => value,
            Err(error)
                if record.kind != IncomingRecordKind::Plain && !deps.is_record_failure(&error) =>
            {
                unavailable += 1;
                continue;
            }
            Err(_) => {
                dead_letter(&layout, &record, DeadLetterReason::Unreadable, deps)?;
                rejected += 1;
                continue;
            }
        };
        if value
            .get("schemaVersion")
            .and_then(Value::as_f64)
            .is_some_and(|v| v != 1.0)
        {
            dead_letter(&layout, &record, DeadLetterReason::UnsupportedSchema, deps)?;
            rejected += 1;
            continue;
        }
        let Some(operation) = SyncOperation::parse(value) else {
            dead_letter(&layout, &record, DeadLetterReason::InvalidOperation, deps)?;
            rejected += 1;
            continue;
        };
        valid.push((record, operation));
    }
    valid.sort_by(|(_, a), (_, b)| compare_hybrid_logical_clock(&a.clock, &b.clock));
    let valid_count = valid.len();
    let mut pending = valid.into_iter();
    let mut applied = 0;
    while pending.len() != 0 {
        let capacity = batch_size.min(pending.len());
        let mut records = Vec::with_capacity(capacity);
        let mut operations = Vec::with_capacity(capacity);
        for (record, operation) in pending.by_ref().take(batch_size) {
            records.push(record);
            operations.push(operation);
        }
        let batch_len = operations.len();
        let acknowledgements = acknowledgement_vectors(&operations);
        if deps.apply(operations).await.is_err() {
            return Ok(MailboxDrainResult {
                applied,
                rejected,
                deferred: valid_count - applied + unavailable,
            });
        }
        deps.on_drain_point(DrainPoint::AfterApply);
        for (actor, vector) in acknowledgements {
            if deps.acknowledge(&actor, vector).await.is_err() {
                return Ok(MailboxDrainResult {
                    applied,
                    rejected,
                    deferred: valid_count - applied + unavailable,
                });
            }
        }
        deps.on_drain_point(DrainPoint::AfterAck);
        for record in records {
            let _ = remove_file(&record.file);
        }
        applied += batch_len;
        if applied < valid_count {
            deps.on_drain_point(DrainPoint::MidBatch);
        }
    }
    Ok(MailboxDrainResult {
        applied,
        rejected,
        deferred: unavailable,
    })
}
