//! Durable records and strict readers of the existing schema (no schema upgrade on read).
use crate::{layout::is_generation_id, order::JsonOrder};
use desktop_contracts::{
    sync::{CryptoKdf, MailboxKeyMetadata, Revision, WrappingSlot},
    *,
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{cmp::Ordering, collections::HashSet, sync::Arc};

pub const SCHEMA_VERSION: u32 = 1;
pub const CATALOG_SCHEMA_VERSION: u32 = 2;
pub const UNDO_WINDOW_MS: f64 = 6_000.0;
pub const SEARCH_ENGINE_VERSION: &str = "trigram-v2";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FailPoint {
    AfterJournal,
    AfterOperations,
    AfterObject,
    AfterGeneration,
    BeforeCurrent,
    AfterCurrentPublication,
    JournalCleanup,
    AfterJournalCleanup,
    BeforeRetention,
    AfterRetention,
    RecoveryRepair,
    RotationBeforeWrap,
    RotationManifest,
    RotationAfterManifest,
    EncryptionAfterStage,
    EncryptionBeforeManifest,
    EncryptionAfterManifest,
    EncryptionAfterCleanup,
}
impl FailPoint {
    pub const ALL: [Self; 18] = [
        Self::AfterJournal,
        Self::AfterOperations,
        Self::AfterObject,
        Self::AfterGeneration,
        Self::BeforeCurrent,
        Self::AfterCurrentPublication,
        Self::JournalCleanup,
        Self::AfterJournalCleanup,
        Self::BeforeRetention,
        Self::AfterRetention,
        Self::RecoveryRepair,
        Self::RotationBeforeWrap,
        Self::RotationManifest,
        Self::RotationAfterManifest,
        Self::EncryptionAfterStage,
        Self::EncryptionBeforeManifest,
        Self::EncryptionAfterManifest,
        Self::EncryptionAfterCleanup,
    ];
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AfterJournal => "after-journal",
            Self::AfterOperations => "after-operations",
            Self::AfterObject => "after-object",
            Self::AfterGeneration => "after-generation",
            Self::BeforeCurrent => "before-current",
            Self::AfterCurrentPublication => "after-current-publication",
            Self::JournalCleanup => "journal-cleanup",
            Self::AfterJournalCleanup => "after-journal-cleanup",
            Self::BeforeRetention => "before-retention",
            Self::AfterRetention => "after-retention",
            Self::RecoveryRepair => "recovery-repair",
            Self::RotationBeforeWrap => "rotation-before-wrap",
            Self::RotationManifest => "rotation-manifest",
            Self::RotationAfterManifest => "rotation-after-manifest",
            Self::EncryptionAfterStage => "encryption-after-stage",
            Self::EncryptionBeforeManifest => "encryption-before-manifest",
            Self::EncryptionAfterManifest => "encryption-after-manifest",
            Self::EncryptionAfterCleanup => "encryption-after-cleanup",
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredUndoItem {
    pub entry: HistoryCatalogEntry,
    pub payload_revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_media_revision: Option<f64>,
    #[serde(skip)]
    pub(crate) entry_order: Arc<JsonOrder>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredUndoTombstone {
    pub token: String,
    pub expires_at: f64,
    pub items: Vec<StoredUndoItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement: Option<Replacement>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationReference {
    pub operation_id: String,
    pub actor_id: String,
    pub clock: HybridLogicalClock,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_id: Option<String>,
}
/// Catalog entries are immutable between revisions; editing one uses copy-on-write.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(transparent)]
pub struct SharedCatalogEntry(Arc<HistoryCatalogEntry>);
impl From<HistoryCatalogEntry> for SharedCatalogEntry {
    fn from(entry: HistoryCatalogEntry) -> Self {
        Self(Arc::new(entry))
    }
}
impl AsRef<HistoryCatalogEntry> for SharedCatalogEntry {
    fn as_ref(&self) -> &HistoryCatalogEntry {
        &self.0
    }
}
impl std::ops::Deref for SharedCatalogEntry {
    type Target = HistoryCatalogEntry;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
impl std::ops::DerefMut for SharedCatalogEntry {
    fn deref_mut(&mut self) -> &mut Self::Target {
        Arc::make_mut(&mut self.0)
    }
}
impl SharedCatalogEntry {
    pub(crate) fn shares_entry(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCatalogSnapshot {
    pub schema_version: u32,
    pub revision: f64,
    pub media_revision: f64,
    pub entries: Vec<SharedCatalogEntry>,
}
impl From<&StoredCatalogSnapshot> for HistoryCatalogSnapshot {
    fn from(snapshot: &StoredCatalogSnapshot) -> Self {
        Self {
            schema_version: snapshot.schema_version,
            revision: snapshot.revision,
            media_revision: snapshot.media_revision,
            entries: snapshot
                .entries
                .iter()
                .map(|e| e.as_ref().clone())
                .collect(),
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredGenerationCatalog {
    pub generation: String,
    pub previous_generation: Option<String>,
    pub snapshot: StoredCatalogSnapshot,
    pub payload_revisions: IndexMap<String, String>,
    pub thumbnail_revisions: IndexMap<String, String>,
    #[serde(default)]
    pub thumbnail_media_revisions: IndexMap<String, f64>,
    #[serde(default)]
    pub link_preview_revisions: IndexMap<String, String>,
    pub undo_tombstones: IndexMap<String, StoredUndoTombstone>,
    pub applied_operation_ids: Vec<String>,
    pub operation_log: Vec<OperationReference>,
    pub field_clocks: IndexMap<String, HybridLogicalClock>,
    #[serde(default)]
    pub field_values: IndexMap<String, Value>,
    #[serde(skip)]
    pub(crate) entry_orders: IndexMap<String, Arc<JsonOrder>>,
}
impl StoredGenerationCatalog {
    pub fn empty(generation: &str) -> Self {
        Self {
            generation: generation.into(),
            previous_generation: None,
            snapshot: StoredCatalogSnapshot {
                schema_version: CATALOG_SCHEMA_VERSION,
                revision: 0.0,
                media_revision: 0.0,
                entries: vec![],
            },
            payload_revisions: IndexMap::new(),
            thumbnail_revisions: IndexMap::new(),
            thumbnail_media_revisions: IndexMap::new(),
            link_preview_revisions: IndexMap::new(),
            undo_tombstones: IndexMap::new(),
            applied_operation_ids: vec![],
            operation_log: vec![],
            field_clocks: IndexMap::new(),
            field_values: IndexMap::new(),
            entry_orders: IndexMap::new(),
        }
    }
    pub(crate) fn touch_entry(&mut self, id: &str, field: &str) {
        if let Some(order) = self.entry_orders.get_mut(id) {
            Arc::make_mut(order).touch(field);
        }
    }
    #[cfg(test)]
    pub(crate) fn ordered_value(&self) -> DesktopResult<Value> {
        let mut body = serde_json::to_value(self)?;
        for entry in body["snapshot"]["entries"]
            .as_array_mut()
            .expect("typed catalog entries")
        {
            if let Some(order) = entry
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| self.entry_orders.get(id))
            {
                *entry = order.apply(std::mem::take(entry));
            }
        }
        for (token, tombstone) in &self.undo_tombstones {
            for (index, item) in tombstone.items.iter().enumerate() {
                let entry = &mut body["undoTombstones"][token]["items"][index]["entry"];
                *entry = item.entry_order.apply(std::mem::take(entry));
            }
        }
        Ok(body)
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSearchDocument {
    pub id: String,
    pub full_text: Arc<str>,
    pub metadata_text: Arc<str>,
    pub preview: Arc<str>,
    pub is_pinned: bool,
    pub timestamp: f64,
    pub order: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSearchIndex {
    pub version: String,
    pub revision: f64,
    pub documents: Vec<StoredSearchDocument>,
    pub documents_digest: String,
    #[serde(skip)]
    pub(crate) by_id: IndexMap<String, usize>,
}
impl StoredSearchIndex {
    pub fn new(revision: f64, documents: Vec<StoredSearchDocument>) -> Self {
        let documents_digest = Self::digest(&documents);
        let mut index = Self {
            version: SEARCH_ENGINE_VERSION.into(),
            revision,
            documents,
            documents_digest,
            by_id: IndexMap::new(),
        };
        index.rebuild_lookup();
        index
    }
    pub(crate) fn rebuild_lookup(&mut self) {
        self.by_id = self
            .documents
            .iter()
            .enumerate()
            .map(|(index, document)| (document.id.clone(), index))
            .collect();
    }
    pub fn digest(documents: &[StoredSearchDocument]) -> String {
        crate::serialization::documents_digest(documents)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryManifest {
    pub schema_version: u32,
    pub profile_id: String,
    pub committed_generation: String,
    pub revision_vector: RevisionVector,
    pub cipher_suite: String,
    pub kdf: Option<CryptoKdf>,
    pub key_version: f64,
    pub wrapping_slots: Vec<WrappingSlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mailbox_key: Option<MailboxKeyMetadata>,
}
impl RepositoryManifest {
    pub fn new(
        profile_id: &str,
        generation: &str,
        vector: RevisionVector,
        metadata: &CryptoProfileMetadata,
    ) -> Self {
        let encrypted = metadata.mode == "encrypted";
        Self {
            schema_version: 1,
            profile_id: profile_id.into(),
            committed_generation: generation.into(),
            revision_vector: vector,
            cipher_suite: if encrypted { "aes-256-gcm" } else { "none" }.into(),
            kdf: encrypted.then(|| metadata.kdf.clone()),
            key_version: if encrypted { metadata.key_version } else { 0.0 },
            wrapping_slots: if encrypted {
                metadata.wrapping_slots.clone()
            } else {
                vec![]
            },
            mailbox_key: if encrypted {
                metadata.mailbox_key.clone()
            } else {
                None
            },
        }
    }
    pub fn parse(value: &Value) -> Option<Self> {
        let map = value.as_object()?;
        if map.get("schemaVersion")?.as_f64()? != 1.0
            || !nonempty(map.get("profileId")?)
            || !is_generation_id(map.get("committedGeneration")?.as_str()?)
            || !valid_vector(map.get("revisionVector")?)
        {
            return None;
        }
        let basic = [
            "schemaVersion",
            "profileId",
            "committedGeneration",
            "revisionVector",
        ];
        if exact_keys(value, &basic) {
            return Some(Self {
                schema_version: 1,
                profile_id: map["profileId"].as_str()?.into(),
                committed_generation: map["committedGeneration"].as_str()?.into(),
                revision_vector: serde_json::from_value(map["revisionVector"].clone()).ok()?,
                cipher_suite: "none".into(),
                kdf: None,
                key_version: 0.0,
                wrapping_slots: vec![],
                mailbox_key: None,
            });
        }
        let keys = [
            "schemaVersion",
            "profileId",
            "committedGeneration",
            "revisionVector",
            "cipherSuite",
            "kdf",
            "keyVersion",
            "wrappingSlots",
        ];
        let mut encrypted_keys = keys.to_vec();
        encrypted_keys.push("mailboxKey");
        let plain = map.get("cipherSuite")?.as_str()? == "none";
        if plain {
            if !exact_keys(value, &keys)
                || !map.get("kdf")?.is_null()
                || map.get("keyVersion")?.as_f64()? != 0.0
                || !map.get("wrappingSlots")?.as_array()?.is_empty()
            {
                return None;
            }
        } else {
            if !exact_keys(value, &encrypted_keys)
                || map.get("cipherSuite")?.as_str()? != "aes-256-gcm"
                || !positive(map.get("keyVersion")?)
            {
                return None;
            }
            let kdf = map.get("kdf")?.as_object()?;
            if kdf.get("name")?.as_str()? != "PBKDF2-SHA-256"
                || kdf.get("salt")?.as_str()?.is_empty()
                || !positive(kdf.get("iterations")?)
            {
                return None;
            }
            for slot in map.get("wrappingSlots")?.as_array()? {
                if !nonempty(slot.get("id")?)
                    || !nonempty(slot.get("wrappedKey")?)
                    || !["passphrase", "recovery", "windows-dpapi"]
                        .contains(&slot.get("kind")?.as_str()?)
                {
                    return None;
                }
            }
            let key = map.get("mailboxKey")?;
            if !nonempty(key.get("id")?) || !nonempty(key.get("wrappedKey")?) {
                return None;
            }
        }
        serde_json::from_value(value.clone()).ok()
    }
}
pub fn load_crypto_profile_metadata_from_manifest(value: &Value) -> Option<CryptoProfileMetadata> {
    let manifest = RepositoryManifest::parse(value)?;
    let encrypted = manifest.cipher_suite != "none";
    if encrypted
        && (manifest
            .wrapping_slots
            .iter()
            .any(|s| clipboard_manager_host::protocol::decode_base64(&s.wrapped_key).is_none())
            || manifest.mailbox_key.as_ref().is_some_and(|k| {
                clipboard_manager_host::protocol::decode_base64(&k.wrapped_key).is_none()
            }))
    {
        return None;
    }
    Some(CryptoProfileMetadata {
        schema_version: 1,
        profile_id: manifest.profile_id,
        mode: if encrypted { "encrypted" } else { "plain" }.into(),
        key_version: manifest.key_version,
        kdf: manifest.kdf.unwrap_or(CryptoKdf {
            name: "PBKDF2-SHA-256".into(),
            salt: String::new(),
            iterations: 0.0,
        }),
        wrapping_slots: manifest.wrapping_slots,
        mailbox_key: manifest.mailbox_key,
    })
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationFileDigest {
    pub sha256: String,
    pub byte_length: usize,
}
impl GenerationFileDigest {
    pub fn new(bytes: &[u8]) -> Self {
        Self {
            sha256: hash(bytes),
            byte_length: bytes.len(),
        }
    }
    pub fn matches(&self, bytes: &[u8]) -> bool {
        self.byte_length == bytes.len() && self.sha256 == hash(bytes)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationFiles {
    pub catalog: GenerationFileDigest,
    pub shared_settings: GenerationFileDigest,
    pub quick_slots: GenerationFileDigest,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationCounts {
    pub entries: usize,
    pub payloads: usize,
    pub thumbnails: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_previews: Option<usize>,
    pub slots: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerationCommitMarker {
    pub schema_version: u32,
    pub generation: String,
    pub previous_generation: Option<String>,
    pub revision: f64,
    pub files: GenerationFiles,
    pub counts: GenerationCounts,
}
impl GenerationCommitMarker {
    pub fn parse(value: &Value, generation: &str) -> Option<Self> {
        let marker: Self = serde_json::from_value(value.clone()).ok()?;
        if marker.schema_version != 1
            || marker.generation != generation
            || marker
                .previous_generation
                .as_ref()
                .is_some_and(|g| !is_generation_id(g))
            || !integer(marker.revision)
        {
            return None;
        }
        for d in [
            &marker.files.catalog,
            &marker.files.shared_settings,
            &marker.files.quick_slots,
        ] {
            if d.sha256.len() != 64
                || !d
                    .sha256
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            {
                return None;
            }
        }
        Some(marker)
    }
}
#[derive(Clone)]
pub(crate) struct LoadedGeneration {
    pub catalog: StoredGenerationCatalog,
    pub shared_settings: SharedSettings,
    pub quick_slots: Vec<QuickSlot>,
    pub search_index: StoredSearchIndex,
    pub density_reset: Option<HybridLogicalClock>,
}
#[derive(Clone)]
pub(crate) struct RepositoryState {
    pub generation: String,
    pub profile_id: String,
    pub vector: RevisionVector,
    pub loaded: LoadedGeneration,
}

pub(crate) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(crate) fn integer(n: f64) -> bool {
    n.is_finite() && n >= 0.0 && n.fract() == 0.0
}
fn positive(v: &Value) -> bool {
    v.as_f64().is_some_and(|n| integer(n) && n > 0.0)
}
fn nonempty(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !trim_js(s).is_empty())
}
pub(crate) fn exact_keys(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|m| m.len() == keys.len() && keys.iter().all(|k| m.contains_key(*k)))
}
pub(crate) fn valid_vector(value: &Value) -> bool {
    value.as_object().is_some_and(|m| {
        m.values().all(|v| {
            v.get("wallTime")
                .and_then(Value::as_f64)
                .is_some_and(|n| n.is_finite() && n >= 0.0)
                && v.get("counter")
                    .and_then(Value::as_f64)
                    .is_some_and(integer)
        })
    })
}
pub(crate) fn vector_from_log(log: &[OperationReference]) -> RevisionVector {
    let mut vector = IndexMap::new();
    for reference in log {
        advance_vector(&mut vector, &reference.clock);
    }
    vector
}
pub(crate) fn advance_vector(vector: &mut RevisionVector, clock: &HybridLogicalClock) {
    if desktop_contracts::sync::is_operation_after(vector, clock) {
        vector.insert(
            clock.actor_id.clone(),
            Revision {
                wall_time: clock.wall_time,
                counter: clock.counter,
            },
        );
    }
}
pub(crate) fn compare_entries(a: &HistoryCatalogEntry, b: &HistoryCatalogEntry) -> Ordering {
    b.is_pinned
        .cmp(&a.is_pinned)
        .then_with(|| {
            b.timestamp
                .partial_cmp(&a.timestamp)
                .unwrap_or(Ordering::Equal)
        })
        .then_with(|| {
            compare_strings(
                a.position_id.as_deref().unwrap_or(&a.id),
                b.position_id.as_deref().unwrap_or(&b.id),
            )
        })
        .then_with(|| compare_strings(&a.id, &b.id))
}
pub(crate) fn parse_item(value: &Value) -> DesktopResult<ClipboardItem> {
    for name in [
        "positionId",
        "language",
        "searchableText",
        "ocrText",
        "files",
        "sourceApp",
        "snippetTag",
        "customCategory",
        "exclusiveCategory",
        "sourceContext",
    ] {
        if value.get(name).is_some_and(Value::is_null) {
            return Err(DesktopError::invalid("Invalid clipboard item"));
        }
    }
    let item = validation::parse_sync_clip_item(value)
        .ok_or_else(|| DesktopError::invalid("Invalid clipboard item"))?;
    Ok(item)
}
pub(crate) fn parse_entry(value: &Value) -> DesktopResult<HistoryCatalogEntry> {
    let entry: HistoryCatalogEntry = serde_json::from_value(value.clone())?;
    if !entry.timestamp.is_finite()
        || entry.timestamp < 0.0
        || trim_js(&entry.id).is_empty()
        || !["desktop", "extension"].contains(&entry.source.as_str())
        || !["missing", "pending", "ready", "failed"].contains(&entry.thumbnail_state.as_str())
        || entry
            .thumbnail_retry_at
            .is_some_and(|n| !n.is_finite() || n < 0.0)
    {
        return Err(DesktopError::invalid("Invalid catalog entry"));
    }
    let mut item = value.clone();
    let map = item
        .as_object_mut()
        .ok_or_else(|| DesktopError::invalid("Invalid catalog entry"))?;
    map.insert(
        "content".into(),
        if entry.clip_type == ClipboardType::File {
            json!(
                entry
                    .files
                    .as_ref()
                    .map(|f| f
                        .iter()
                        .map(|f| f.path.as_str())
                        .collect::<Vec<_>>()
                        .join("\n"))
                    .unwrap_or_default()
            )
        } else {
            json!("")
        },
    );
    parse_item(&item)?;
    Ok(entry)
}
pub(crate) fn parse_catalog(
    mut value: Value,
    generation: &str,
) -> DesktopResult<(StoredGenerationCatalog, Vec<SyncOperation>, bool)> {
    let missing_values = value.get("fieldValues").is_none();
    let references = value
        .get_mut("operationLog")
        .and_then(Value::as_array_mut)
        .ok_or_else(|| DesktopError::invalid("Invalid catalog operation log"))?;
    let mut embedded = Vec::new();
    for candidate in references {
        if let Some(operation) = SyncOperation::parse(candidate.clone()) {
            *candidate = json!({"operationId":operation.operation_id,"actorId":operation.actor_id,"clock":operation.clock});
            embedded.push(operation);
        }
    }
    let mut catalog: StoredGenerationCatalog = serde_json::from_value(value.clone())?;
    if catalog.generation != generation
        || catalog
            .previous_generation
            .as_ref()
            .is_some_and(|g| !is_generation_id(g))
        || catalog.snapshot.schema_version != CATALOG_SCHEMA_VERSION
        || !integer(catalog.snapshot.revision)
        || !integer(catalog.snapshot.media_revision)
    {
        return Err(DesktopError::invalid("Invalid catalog generation"));
    }
    let mut ids = HashSet::new();
    let mut tags = HashSet::new();
    for entry in value["snapshot"]["entries"]
        .as_array()
        .ok_or_else(|| DesktopError::invalid("Invalid catalog entries"))?
    {
        let entry = parse_entry(entry)?;
        if !ids.insert(entry.id) || entry.snippet_tag.is_some_and(|t| !tags.insert(t)) {
            return Err(DesktopError::invalid("Duplicate catalog identity"));
        }
    }
    if catalog
        .snapshot
        .entries
        .windows(2)
        .any(|pair| compare_entries(&pair[0], &pair[1]).is_gt())
    {
        return Err(DesktopError::invalid(
            "Catalog ordering is not deterministic",
        ));
    }
    for (raw, entry) in value["snapshot"]["entries"]
        .as_array()
        .expect("validated entries")
        .iter()
        .zip(&catalog.snapshot.entries)
    {
        catalog.entry_orders.insert(
            entry.id.clone(),
            Arc::new(JsonOrder::capture(raw, &serde_json::to_value(entry)?)),
        );
    }
    for (token, tombstone) in &mut catalog.undo_tombstones {
        for (index, item) in tombstone.items.iter_mut().enumerate() {
            let raw = &value["undoTombstones"][token]["items"][index]["entry"];
            item.entry_order =
                Arc::new(JsonOrder::capture(raw, &serde_json::to_value(&item.entry)?));
        }
    }
    if catalog
        .payload_revisions
        .iter()
        .chain(&catalog.thumbnail_revisions)
        .any(|(id, r)| !ids.contains(id) || trim_js(r).is_empty())
        || catalog
            .thumbnail_media_revisions
            .iter()
            .any(|(id, n)| !catalog.thumbnail_revisions.contains_key(id) || !integer(*n))
        || catalog.link_preview_revisions.iter().any(|(id, r)| {
            trim_js(r).is_empty()
                || !catalog
                    .snapshot
                    .entries
                    .iter()
                    .any(|e| e.id == *id && e.clip_type == ClipboardType::Link)
        })
    {
        return Err(DesktopError::invalid(
            "Catalog object references do not match",
        ));
    }
    let applied: HashSet<_> = catalog.applied_operation_ids.iter().collect();
    let referenced: HashSet<_> = catalog
        .operation_log
        .iter()
        .map(|r| &r.operation_id)
        .collect();
    if applied.len() != catalog.applied_operation_ids.len()
        || referenced.len() != catalog.operation_log.len()
        || applied != referenced
        || catalog.operation_log.iter().any(|r| {
            trim_js(&r.operation_id).is_empty()
                || trim_js(&r.actor_id).is_empty()
                || !r.clock.valid()
                || r.clock.actor_id != r.actor_id
                || r.storage_id.as_ref().is_some_and(|s| trim_js(s).is_empty())
        })
    {
        return Err(DesktopError::invalid("Invalid operation references"));
    }
    if catalog.field_clocks.values().any(|c| !c.valid())
        || catalog
            .field_values
            .iter()
            .any(|(k, v)| !catalog.field_clocks.contains_key(k) || !valid_field_value(k, v))
    {
        return Err(DesktopError::invalid("Invalid catalog field registers"));
    }
    for (token, tombstone) in &catalog.undo_tombstones {
        if trim_js(token).is_empty()
            || tombstone.token != *token
            || !tombstone.expires_at.is_finite()
            || tombstone.expires_at < 0.0
        {
            return Err(DesktopError::invalid("Invalid Undo tombstone"));
        }
        for item in &tombstone.items {
            parse_entry(&serde_json::to_value(&item.entry)?)?;
            if trim_js(&item.payload_revision).is_empty()
                || item
                    .thumbnail_revision
                    .as_ref()
                    .is_some_and(|s| trim_js(s).is_empty())
                || item.thumbnail_media_revision.is_some_and(|n| !integer(n))
            {
                return Err(DesktopError::invalid("Invalid Undo object reference"));
            }
        }
        if tombstone.replacement.as_ref().is_some_and(|r| {
            trim_js(&r.from).is_empty()
                || trim_js(&r.to).is_empty()
                || !tombstone.items.iter().any(|i| i.entry.id == r.from)
        }) {
            return Err(DesktopError::invalid("Invalid Undo replacement"));
        }
    }
    Ok((catalog, embedded, missing_values))
}
pub(crate) fn valid_field_value(key: &str, value: &Value) -> bool {
    if key.starts_with("clip:") {
        if key.ends_with(":pin") {
            return value.is_boolean();
        }
        if key.ends_with(":language") {
            return value.is_null() || value.is_string();
        }
        if key.ends_with(":ocr") {
            return value.is_null() || value.as_str().is_some_and(|s| string_len(s) <= 20_000);
        }
        if key.ends_with(":snippet") {
            return value.is_null()
                || value
                    .as_str()
                    .is_some_and(|s| validation::normalize_snippet_tag(s).as_deref() == Some(s));
        }
        if key.ends_with(":origin") {
            return value.is_null()
                || value.get("rootId").is_some_and(nonempty)
                    && value.get("generation").is_some_and(|v| {
                        v.is_null()
                            || serde_json::from_value::<HybridLogicalClock>(v.clone())
                                .is_ok_and(|c| c.valid())
                    });
        }
        if key.ends_with(":replaced") {
            return value
                .as_str()
                .is_some_and(|s| s.starts_with("lineage:") && s.len() > 8);
        }
        if key.ends_with(":lineages") {
            return value.as_array().is_some_and(|a| {
                !a.is_empty()
                    && a.iter().all(|v| {
                        v.as_str()
                            .is_some_and(|s| s.starts_with("lineage:") && s.len() > 8)
                    })
                    && a.windows(2).all(|w| {
                        compare_strings(
                            w[0].as_str().expect("checked"),
                            w[1].as_str().expect("checked"),
                        )
                        .is_lt()
                    })
            });
        }
    }
    if key.starts_with("lineage:") {
        return nonempty(value);
    }
    if let Some(slot) = key.strip_prefix("slot:") {
        return slot
            .parse::<f64>()
            .is_ok_and(|n| n.fract() == 0.0 && (1.0..=9.0).contains(&n))
            && (value.is_null() || value.as_str().is_some_and(|s| !trim_js(s).is_empty()));
    }
    if let Some(field) = key.strip_prefix("setting:") {
        return serde_json::to_value(SharedSettings::default().merge(&json!({field:value})))
            .is_ok_and(|v| {
                v.get(field)
                    .is_some_and(|projected| equal_json(projected, value))
            });
    }
    false
}
pub(crate) fn parse_settings(value: Value) -> DesktopResult<SharedSettings> {
    let parsed = SharedSettings::default().merge(&value);
    let mut expected = value;
    let map = expected
        .as_object_mut()
        .ok_or_else(|| DesktopError::invalid("Invalid shared settings envelope"))?;
    let normalized = serde_json::to_value(&parsed)?;
    for field in [
        "armorySize",
        "dateFormat",
        "showAbsoluteDateInDetail",
        "linkPreviews",
        "ocrEnabled",
        "colorCategory",
        "multiPasteSeparator",
    ] {
        if !map.contains_key(field) {
            map.insert(field.into(), normalized[field].clone());
        }
    }
    if !equal_json(&normalized, &expected) {
        return Err(DesktopError::invalid("Invalid shared settings envelope"));
    }
    Ok(parsed)
}
pub(crate) fn parse_slots(
    value: Value,
    catalog: &StoredCatalogSnapshot,
) -> DesktopResult<Vec<QuickSlot>> {
    let slots: Vec<QuickSlot> = serde_json::from_value(value.clone())?;
    let mut seen = HashSet::new();
    let mut items = HashSet::new();
    if slots.iter().any(|s| {
        !(1..=9).contains(&s.slot)
            || trim_js(&s.item_id).is_empty()
            || !seen.insert(s.slot)
            || !items.insert(&s.item_id)
            || !catalog.entries.iter().any(|e| e.id == s.item_id)
    }) || slots.windows(2).any(|w| w[0].slot >= w[1].slot)
        || !equal_json(&serde_json::to_value(&slots)?, &value)
    {
        return Err(DesktopError::invalid("Invalid Quick Slot envelope"));
    }
    Ok(slots)
}
pub(crate) fn parse_payload(value: Value, id: &str) -> DesktopResult<HistoryPayload> {
    let payload: HistoryPayload = serde_json::from_value(value.clone())?;
    if payload.id != id || value.get("files").is_some_and(Value::is_null) {
        return Err(DesktopError::invalid("Invalid clip payload"));
    }
    if payload.clip_type == ClipboardType::File {
        let item = json!({"id":id,"type":"file","content":payload.content,"files":payload.files,"timestamp":0,"isPinned":false,"source":"desktop"});
        parse_item(&item)?;
    } else if payload.files.is_some() {
        return Err(DesktopError::invalid("Unexpected files in payload"));
    }
    Ok(payload)
}
pub(crate) fn parse_thumbnail(value: Value, id: &str) -> DesktopResult<HistoryThumbnail> {
    let t: HistoryThumbnail = serde_json::from_value(value)?;
    if t.id != id
        || !["image/webp", "image/png"].contains(&t.format.as_str())
        || !integer(t.media_revision)
    {
        return Err(DesktopError::invalid("Invalid thumbnail payload"));
    }
    Ok(t)
}
