use crate::{
    atomic::*,
    layout::{FileLayout, is_canonical_generation, next_generation},
    link_preview::{LinkPreview, parse_saved_link_preview},
    mailbox::{MailboxNamespace, MailboxStorage},
    order::JsonOrder,
    query::HistoryQueryService,
    search::{context_preview, metadata_text},
    serialization::{CatalogBody, write_plain},
    types::*,
};
use async_trait::async_trait;
use desktop_contracts::{
    ports::{Clock, HistoryStore, IdSource, ThumbnailGenerator},
    sync::{compare_hybrid_logical_clock, is_operation_after},
    *,
};
use desktop_crypto::{
    MailboxRecordType, ProfileCrypto, RecordExpectation, RecordType, SensitiveRecord,
    repository_storage_segment,
};
use indexmap::IndexMap;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

pub struct ThumbnailOptions {
    pub generator: Arc<dyn ThumbnailGenerator>,
    pub max_width: u32,
    pub max_height: u32,
    pub max_bytes: usize,
}
pub struct StoreOptions {
    pub root: PathBuf,
    pub actor_id: String,
    pub crypto: Arc<ProfileCrypto>,
    pub thumbnail: Option<ThumbnailOptions>,
    pub clock: Arc<dyn Clock>,
    pub ids: Arc<dyn IdSource>,
    pub locale: String,
    pub deduplicate_content: bool,
    pub fail_point: Option<FailPoint>,
    pub on_fail_point: Option<Arc<dyn Fn(FailPoint) + Send + Sync>>,
}
impl StoreOptions {
    pub fn new(
        root: PathBuf,
        actor_id: String,
        crypto: Arc<ProfileCrypto>,
        thumbnail: Option<ThumbnailOptions>,
        clock: Arc<dyn Clock>,
        ids: Arc<dyn IdSource>,
    ) -> Self {
        Self {
            root,
            actor_id,
            crypto,
            thumbnail,
            clock,
            ids,
            locale: "en-US".into(),
            deduplicate_content: false,
            fail_point: None,
            on_fail_point: None,
        }
    }
    pub fn with_locale(mut self, locale: impl Into<String>) -> Self {
        self.locale = locale.into();
        self
    }
    pub fn with_deduplicate_content(mut self, enabled: bool) -> Self {
        self.deduplicate_content = enabled;
        self
    }
    pub fn with_fail_point(mut self, point: FailPoint) -> Self {
        self.fail_point = Some(point);
        self
    }
    pub fn with_fail_point_callback(
        mut self,
        callback: Arc<dyn Fn(FailPoint) + Send + Sync>,
    ) -> Self {
        self.on_fail_point = Some(callback);
        self
    }
}
pub(crate) struct Inner {
    pub options: StoreOptions,
    pub layout: FileLayout,
    pub state: Mutex<Option<Arc<RepositoryState>>>,
    pub retained_generations: Mutex<Vec<String>>,
    pub opening: tokio::sync::Mutex<()>,
    pub mutation: tokio::sync::Mutex<()>,
    pub query: HistoryQueryService,
    pub fail_consumed: AtomicBool,
}
#[derive(Clone)]
pub struct FileHistoryStore {
    pub(crate) inner: Arc<Inner>,
}
pub(crate) struct WorkingCommit {
    pub generation: String,
    pub catalog: StoredGenerationCatalog,
    pub settings: SharedSettings,
    pub slots: Vec<QuickSlot>,
    pub vector: RevisionVector,
    pub payloads: IndexMap<String, HistoryPayload>,
    pub payload_orders: IndexMap<String, JsonOrder>,
    pub thumbnails: IndexMap<String, HistoryThumbnail>,
    pub previews: IndexMap<String, LinkPreview>,
    pub operations: Vec<SyncOperation>,
    pub commit: Commit,
}
pub(crate) enum GenerationSearch<'a> {
    Existing(&'a StoredSearchIndex),
    Documents {
        revision: f64,
        documents: Vec<StoredSearchDocument>,
    },
}
impl<'a> GenerationSearch<'a> {
    fn into_index(self) -> std::borrow::Cow<'a, StoredSearchIndex> {
        match self {
            Self::Existing(index) => std::borrow::Cow::Borrowed(index),
            Self::Documents {
                revision,
                documents,
            } => std::borrow::Cow::Owned(StoredSearchIndex::new(revision, documents)),
        }
    }
}

fn write_plain_record<T: Serialize + ?Sized>(
    path: &Path,
    profile_id: &str,
    record: (RecordType, &str, &str),
    body: &T,
    durability: Option<&mut DirectorySyncBatch>,
) -> DesktopResult<GenerationFileDigest> {
    let (kind, id, revision) = record;
    let write = |file: &mut fs::File| write_plain(file, profile_id, kind, id, revision, body);
    match durability {
        Some(batch) => batch.write_with(path, write),
        None => write_atomic_with(path, write),
    }
}

impl FileHistoryStore {
    pub fn new(options: StoreOptions) -> DesktopResult<Self> {
        if options.root.as_os_str().is_empty() || trim_js(&options.actor_id).is_empty() {
            return Err(DesktopError::invalid(
                "Repository root and actor id are required",
            ));
        }
        if options
            .thumbnail
            .as_ref()
            .is_some_and(|t| t.max_width == 0 || t.max_height == 0 || t.max_bytes == 0)
        {
            return Err(DesktopError::invalid(
                "Thumbnail generator bounds must be positive integers",
            ));
        }
        let layout = FileLayout::new(&options.root);
        let query = HistoryQueryService::new(&options.locale)?;
        Ok(Self {
            inner: Arc::new(Inner {
                options,
                layout,
                state: Mutex::new(None),
                retained_generations: Mutex::new(Vec::new()),
                opening: tokio::sync::Mutex::new(()),
                mutation: tokio::sync::Mutex::new(()),
                query,
                fail_consumed: AtomicBool::new(false),
            }),
        })
    }
    pub fn root(&self) -> &Path {
        &self.inner.layout.root
    }
    pub fn layout(&self) -> &FileLayout {
        &self.inner.layout
    }
    pub fn crypto(&self) -> &Arc<ProfileCrypto> {
        &self.inner.options.crypto
    }
    pub(crate) fn state(&self) -> DesktopResult<Arc<RepositoryState>> {
        if self.crypto().is_locked() {
            return Err(DesktopError::locked());
        }
        self.inner
            .state
            .lock()
            .map_err(|_| DesktopError::new("INTERNAL", "Repository state lock poisoned"))?
            .clone()
            .ok_or_else(|| DesktopError::invalid("Desktop history repository is not open"))
    }
    pub(crate) fn install_state(&self, state: RepositoryState) -> DesktopResult<()> {
        *self
            .inner
            .state
            .lock()
            .map_err(|_| DesktopError::new("INTERNAL", "Repository state lock poisoned"))? =
            Some(Arc::new(state));
        Ok(())
    }
    pub(crate) fn clear_state(&self) {
        if let Ok(mut state) = self.inner.state.lock() {
            *state = None;
        }
        if let Ok(mut retained) = self.inner.retained_generations.lock() {
            retained.clear();
        }
        self.inner.query.invalidate();
    }
    pub(crate) async fn ensure_open(&self) -> DesktopResult<()> {
        if self.crypto().is_locked() {
            return Err(DesktopError::locked());
        }
        if self
            .inner
            .state
            .lock()
            .map_err(|_| DesktopError::new("INTERNAL", "Repository state lock poisoned"))?
            .is_some()
        {
            return Ok(());
        }
        let _opening = self.inner.opening.lock().await;
        let needs_open = {
            self.inner
                .state
                .lock()
                .map_err(|_| DesktopError::new("INTERNAL", "Repository state lock poisoned"))?
                .is_none()
        };
        if needs_open {
            if let Err(error) = self.initialize().await {
                self.clear_state();
                return Err(error);
            }
            // Retention is best-effort, as on the commit path; recovery still
            // validates CURRENT and walks disk evidence independently.
            let _ = self.cache_retained_generations().await;
            self.record_density_reset().await?;
            let _ = self.prune_link_previews();
        }
        Ok(())
    }
    pub(crate) fn crash(&self, point: FailPoint) -> DesktopResult<()> {
        if let Some(callback) = &self.inner.options.on_fail_point {
            callback(point);
        }
        if self.inner.options.fail_point == Some(point)
            && !self.inner.fail_consumed.swap(true, Ordering::SeqCst)
        {
            return Err(DesktopError::new(
                "INJECTED_CRASH",
                format!("injected crash at {}", point.as_str()),
            ));
        }
        Ok(())
    }
    pub(crate) fn next_generation(&self) -> DesktopResult<String> {
        let names = list(&self.layout().generations, true)?;
        let next = next_generation(names.iter().map(String::as_str));
        if !is_canonical_generation(&next) {
            return Err(DesktopError::invalid(
                "Repository generation sequence is exhausted",
            ));
        }
        Ok(next)
    }
    pub(crate) fn object_path(&self, kind: RecordType, id: &str, revision: &str) -> PathBuf {
        let segment = if self.crypto().is_encrypted() {
            repository_storage_segment(kind, id)
        } else {
            id.into()
        };
        match kind {
            RecordType::Clip => self.layout().clip_object(&segment, revision),
            RecordType::Thumbnail => self.layout().thumbnail_object(&segment, revision),
            RecordType::LinkPreview => self.layout().link_preview_object(&segment, revision),
            _ => unreachable!("object record type"),
        }
    }
    pub(crate) async fn encode<T: Serialize + Sync>(
        &self,
        kind: RecordType,
        id: &str,
        revision: &str,
        body: &T,
    ) -> DesktopResult<Vec<u8>> {
        self.crypto()
            .encode_record(SensitiveRecord {
                record_type: kind,
                record_id: id.into(),
                object_revision: revision.into(),
                body,
            })
            .await
    }
    pub(crate) async fn decode<T: DeserializeOwned>(
        &self,
        bytes: &[u8],
        kind: RecordType,
        id: &str,
        revision: &str,
    ) -> DesktopResult<T> {
        let expected = RecordExpectation {
            profile_id: Some(self.crypto().profile_id()),
            record_type: Some(kind),
            record_id: Some(id.into()),
            object_revision: Some(revision.into()),
            key_version: self
                .crypto()
                .is_encrypted()
                .then(|| self.crypto().key_version()),
        };
        Ok(self
            .crypto()
            .decode_record::<T>(bytes, &expected)
            .await?
            .body)
    }
    pub(crate) async fn read_payload(
        &self,
        id: &str,
        revision: &str,
    ) -> DesktopResult<Option<HistoryPayload>> {
        let Some(bytes) = read_optional_bytes(&self.object_path(RecordType::Clip, id, revision))?
        else {
            return Ok(None);
        };
        let value = self.decode(&bytes, RecordType::Clip, id, revision).await?;
        Ok(Some(parse_payload(value, id)?))
    }
    pub(crate) async fn read_thumbnail(
        &self,
        id: &str,
        revision: &str,
    ) -> DesktopResult<Option<HistoryThumbnail>> {
        let Some(bytes) =
            read_optional_bytes(&self.object_path(RecordType::Thumbnail, id, revision))?
        else {
            return Ok(None);
        };
        let value = self
            .decode(&bytes, RecordType::Thumbnail, id, revision)
            .await?;
        Ok(Some(parse_thumbnail(value, id)?))
    }
    async fn write_record<T: Serialize + Sync>(
        &self,
        path: &Path,
        record: (RecordType, &str, &str),
        body: &T,
        durability: Option<&mut DirectorySyncBatch>,
    ) -> DesktopResult<GenerationFileDigest> {
        let (kind, id, revision) = record;
        if self.crypto().is_encrypted() {
            let bytes = self.encode(kind, id, revision, body).await?;
            match durability {
                Some(batch) => batch.write_file(path, &bytes)?,
                None => write_atomic_file(path, &bytes)?,
            }
            Ok(GenerationFileDigest::new(&bytes))
        } else {
            write_plain_record(path, &self.crypto().profile_id(), record, body, durability)
        }
    }
    pub(crate) async fn write_object<T: Serialize + Sync>(
        &self,
        kind: RecordType,
        id: &str,
        revision: &str,
        body: &T,
    ) -> DesktopResult<()> {
        self.write_record(
            &self.object_path(kind, id, revision),
            (kind, id, revision),
            body,
            None,
        )
        .await
        .map(|_| ())
    }
    pub(crate) fn valid_thumbnail(
        &self,
        t: &HistoryThumbnail,
        payload: &HistoryPayload,
        media_revision: f64,
    ) -> bool {
        let max_bytes = self
            .inner
            .options
            .thumbnail
            .as_ref()
            .map_or(128 * 1024, |o| o.max_bytes);
        let actual = clipboard_manager_host::json::utf8_lossy(&t.data_url).len();
        t.media_revision == media_revision
            && t.data_url != payload.content
            && t.byte_length == actual
            && actual <= max_bytes
            && t.width > 0
            && t.height > 0
            && self
                .inner
                .options
                .thumbnail
                .as_ref()
                .is_none_or(|o| t.width <= o.max_width && t.height <= o.max_height)
    }
    pub(crate) async fn create_thumbnail(
        &self,
        payload: &HistoryPayload,
        media_revision: f64,
    ) -> DesktopResult<HistoryThumbnail> {
        let options = self.inner.options.thumbnail.as_ref().ok_or_else(|| {
            DesktopError::invalid("A thumbnail generator is required for image history")
        })?;
        let thumbnail = options
            .generator
            .generate(payload, media_revision as u64)
            .await?;
        let thumbnail = parse_thumbnail(serde_json::to_value(thumbnail)?, &payload.id)?;
        if !self.valid_thumbnail(&thumbnail, payload, media_revision) {
            return Err(DesktopError::invalid("Invalid derived thumbnail"));
        }
        Ok(thumbnail)
    }
    pub(crate) async fn ensure_thumbnails(
        &self,
        catalog: &mut StoredGenerationCatalog,
    ) -> DesktopResult<()> {
        for entry in &catalog.snapshot.entries {
            if !matches!(entry.clip_type, ClipboardType::Image | ClipboardType::File) {
                continue;
            }
            let revision = catalog.thumbnail_revisions.get(&entry.id);
            if entry.clip_type == ClipboardType::File && revision.is_none() {
                continue;
            }
            let revision =
                revision.ok_or_else(|| DesktopError::invalid("Missing thumbnail reference"))?;
            let payload_revision = catalog
                .payload_revisions
                .get(&entry.id)
                .ok_or_else(|| DesktopError::invalid("Missing image payload"))?;
            let payload = self
                .read_payload(&entry.id, payload_revision)
                .await?
                .ok_or_else(|| DesktopError::invalid("Missing image payload"))?;
            let existing = self
                .read_thumbnail(&entry.id, revision)
                .await
                .ok()
                .flatten();
            let media = *catalog
                .thumbnail_media_revisions
                .entry(entry.id.clone())
                .or_insert_with(|| {
                    existing
                        .as_ref()
                        .map_or(catalog.snapshot.media_revision, |t| t.media_revision)
                });
            if existing
                .as_ref()
                .is_some_and(|t| self.valid_thumbnail(t, &payload, media))
            {
                continue;
            }
            let result = async {
                let thumbnail = self.create_thumbnail(&payload, media).await?;
                self.write_object(RecordType::Thumbnail, &entry.id, revision, &thumbnail)
                    .await
            }
            .await;
            if let Err(error) = result
                && entry.clip_type != ClipboardType::File
            {
                return Err(DesktopError::new(
                    "DERIVED_RECOVERY",
                    format!("Cannot rebuild derived thumbnail: {}", error.code),
                ));
            }
        }
        Ok(())
    }
    pub(crate) fn search_document(
        entry: &HistoryCatalogEntry,
        payload: Option<&HistoryPayload>,
        order: usize,
    ) -> StoredSearchDocument {
        StoredSearchDocument {
            id: entry.id.clone(),
            full_text: Arc::from(if entry.clip_type == ClipboardType::Image {
                entry.ocr_text.as_deref().unwrap_or("")
            } else {
                payload.map_or("", |p| p.content.as_str())
            }),
            metadata_text: metadata_text(entry).into(),
            preview: Arc::from(entry.preview.as_str()),
            is_pinned: entry.is_pinned,
            timestamp: entry.timestamp,
            order,
        }
    }
    pub(crate) async fn build_search_documents(
        &self,
        catalog: &StoredGenerationCatalog,
        pending: &IndexMap<String, HistoryPayload>,
        previous: Option<&RepositoryState>,
    ) -> DesktopResult<Vec<StoredSearchDocument>> {
        let previous_index = previous.map(|state| &state.loaded.search_index);
        let mut documents = Vec::with_capacity(catalog.snapshot.entries.len());
        for (order, entry) in catalog.snapshot.entries.iter().enumerate() {
            if let Some(payload) = pending.get(&entry.id) {
                documents.push(Self::search_document(entry, Some(payload), order));
                continue;
            }
            if let Some(prior) = previous_index
                .and_then(|index| index.by_id.get(&entry.id).map(|i| &index.documents[*i]))
                .filter(|_| {
                    previous.is_some_and(|p| {
                        p.loaded.catalog.payload_revisions.get(&entry.id)
                            == catalog.payload_revisions.get(&entry.id)
                    })
                })
            {
                let mut document = prior.clone();
                let unchanged = previous
                    .and_then(|state| state.loaded.catalog.snapshot.entries.get(prior.order))
                    .is_some_and(|old| entry.shares_entry(old));
                if !unchanged {
                    document.metadata_text = metadata_text(entry).into();
                    document.preview = Arc::from(entry.preview.as_str());
                    document.is_pinned = entry.is_pinned;
                    document.timestamp = entry.timestamp;
                    if entry.clip_type == ClipboardType::Image {
                        document.full_text = Arc::from(entry.ocr_text.as_deref().unwrap_or(""));
                    }
                }
                document.order = order;
                documents.push(document);
                continue;
            }
            let payload = if let Some(revision) = catalog.payload_revisions.get(&entry.id) {
                self.read_payload(&entry.id, revision).await?
            } else {
                None
            };
            documents.push(Self::search_document(entry, payload.as_ref(), order));
        }
        Ok(documents)
    }
    pub(crate) async fn write_search(
        &self,
        generation: &str,
        index: &StoredSearchIndex,
    ) -> DesktopResult<()> {
        self.write_record(
            &self
                .layout()
                .derived_index(SEARCH_ENGINE_VERSION, generation),
            (RecordType::SearchIndex, SEARCH_ENGINE_VERSION, generation),
            index,
            None,
        )
        .await
        .map(|_| ())
    }
    pub(crate) async fn ensure_search(
        &self,
        catalog: &StoredGenerationCatalog,
    ) -> DesktopResult<StoredSearchIndex> {
        if let Ok(bytes) = fs::read(
            self.layout()
                .derived_index(SEARCH_ENGINE_VERSION, &catalog.generation),
        ) && let Ok(value) = self
            .decode::<Value>(
                &bytes,
                RecordType::SearchIndex,
                SEARCH_ENGINE_VERSION,
                &catalog.generation,
            )
            .await
            && let Ok(mut index) = serde_json::from_value::<StoredSearchIndex>(value)
        {
            let valid = index.version == SEARCH_ENGINE_VERSION
                && index.revision == catalog.snapshot.revision
                && index.documents.len() == catalog.snapshot.entries.len()
                && index
                    .documents
                    .iter()
                    .zip(&catalog.snapshot.entries)
                    .enumerate()
                    .all(|(order, (d, e))| {
                        d.id == e.id
                            && d.metadata_text.as_ref() == metadata_text(e)
                            && d.preview.as_ref() == e.preview
                            && d.is_pinned == e.is_pinned
                            && d.timestamp == e.timestamp
                            && d.order == order
                            && (e.clip_type != ClipboardType::Image
                                || d.full_text.as_ref() == e.ocr_text.as_deref().unwrap_or(""))
                    })
                && StoredSearchIndex::digest(&index.documents) == index.documents_digest;
            if valid {
                index.rebuild_lookup();
                return Ok(index);
            }
        }
        let documents = self
            .build_search_documents(catalog, &IndexMap::new(), None)
            .await?;
        let index = StoredSearchIndex::new(catalog.snapshot.revision, documents);
        self.write_search(&catalog.generation, &index)
            .await
            .map_err(|e| {
                DesktopError::new(
                    "DERIVED_RECOVERY",
                    format!("Cannot rebuild derived search index: {}", e.code),
                )
            })?;
        Ok(index)
    }
    pub(crate) async fn read_operation(
        &self,
        reference: &OperationReference,
    ) -> DesktopResult<SyncOperation> {
        let id = reference
            .storage_id
            .as_deref()
            .unwrap_or(&reference.operation_id);
        let bytes = read_required(&self.layout().outgoing_operation(id))?;
        let value = if self.crypto().is_encrypted() {
            self.crypto()
                .decode_mailbox(&bytes, MailboxRecordType::Operation, Some(id))
                .await?
        } else {
            parse_json(&bytes)?
        };
        let operation = SyncOperation::parse(value)
            .ok_or_else(|| DesktopError::invalid("Invalid stored sync operation"))?;
        if operation.operation_id != reference.operation_id
            || operation.actor_id != reference.actor_id
            || operation.clock != reference.clock
        {
            return Err(DesktopError::invalid("Stored operation identity mismatch"));
        }
        Ok(operation)
    }
    pub(crate) async fn persist_operation(
        &self,
        operation: &SyncOperation,
        storage_id: Option<&str>,
        durability: Option<&mut DirectorySyncBatch>,
    ) -> DesktopResult<()> {
        let id = storage_id.unwrap_or(&operation.operation_id);
        let path = self.layout().outgoing_operation(id);
        if let Some(bytes) = read_optional_bytes(&path)? {
            let value = if self.crypto().is_encrypted() {
                self.crypto()
                    .decode_mailbox(&bytes, MailboxRecordType::Operation, Some(id))
                    .await?
            } else {
                parse_json(&bytes)?
            };
            let parsed = SyncOperation::parse(value)
                .ok_or_else(|| DesktopError::invalid("Invalid stored sync operation"))?;
            if !equal_json(
                &serde_json::to_value(parsed)?,
                &serde_json::to_value(operation)?,
            ) {
                return Err(DesktopError::invalid("Stored sync operation collision"));
            }
            return Ok(());
        }
        let bytes = if self.crypto().is_encrypted() {
            self.crypto()
                .encode_mailbox(MailboxRecordType::Operation, id, operation)
                .await?
        } else {
            let mut bytes = clipboard_manager_host::json::bytes(&serde_json::to_value(operation)?);
            bytes.push(b'\n');
            bytes
        };
        match durability {
            Some(batch) => batch.write_file(&path, &bytes),
            None => write_atomic_file(&path, &bytes),
        }
    }
    pub(crate) async fn write_generation<'a>(
        &self,
        catalog: &StoredGenerationCatalog,
        settings: &SharedSettings,
        slots: &[QuickSlot],
        search: GenerationSearch<'a>,
        vector: &RevisionVector,
        mut durability: Option<&mut DirectorySyncBatch>,
    ) -> DesktopResult<(
        GenerationCommitMarker,
        std::borrow::Cow<'a, StoredSearchIndex>,
    )> {
        let generation = &catalog.generation;
        let paths = self.layout().generation(generation);
        let (files, search) = if self.crypto().is_encrypted() {
            let search = search.into_index();
            let catalog = self
                .write_record(
                    &paths.catalog,
                    (RecordType::Catalog, "catalog", generation),
                    &CatalogBody(catalog),
                    durability.as_deref_mut(),
                )
                .await?;
            let shared_settings = self
                .write_record(
                    &paths.shared_settings,
                    (RecordType::SharedSettings, "shared-settings", generation),
                    settings,
                    durability.as_deref_mut(),
                )
                .await?;
            let quick_slots = self
                .write_record(
                    &paths.quick_slots,
                    (RecordType::QuickSlots, "quick-slots", generation),
                    &slots,
                    durability.as_deref_mut(),
                )
                .await?;
            self.write_record(
                &self
                    .layout()
                    .derived_index(SEARCH_ENGINE_VERSION, generation),
                (RecordType::SearchIndex, SEARCH_ENGINE_VERSION, generation),
                search.as_ref(),
                durability.as_deref_mut(),
            )
            .await?;
            (
                GenerationFiles {
                    catalog,
                    shared_settings,
                    quick_slots,
                },
                search,
            )
        } else {
            let profile_id = self.crypto().profile_id();
            // Borrow the snapshots rather than copying them into a detached task.
            // Both streams and all file fsyncs finish before either publication marker.
            std::thread::scope(|scope| -> DesktopResult<_> {
                let catalog_writer = scope.spawn(|| -> DesktopResult<_> {
                    let mut batch = DirectorySyncBatch::default();
                    let digest = write_plain_record(
                        &paths.catalog,
                        &profile_id,
                        (RecordType::Catalog, "catalog", generation),
                        &CatalogBody(catalog),
                        Some(&mut batch),
                    )?;
                    Ok((digest, batch))
                });
                // Build the byte-identical pretty documents digest while the
                // independent catalog stream is running on the scoped worker.
                let search = search.into_index();
                let other_files = (|| -> DesktopResult<_> {
                    let shared_settings = write_plain_record(
                        &paths.shared_settings,
                        &profile_id,
                        (RecordType::SharedSettings, "shared-settings", generation),
                        settings,
                        durability.as_deref_mut(),
                    )?;
                    let quick_slots = write_plain_record(
                        &paths.quick_slots,
                        &profile_id,
                        (RecordType::QuickSlots, "quick-slots", generation),
                        slots,
                        durability.as_deref_mut(),
                    )?;
                    write_plain_record(
                        &self
                            .layout()
                            .derived_index(SEARCH_ENGINE_VERSION, generation),
                        &profile_id,
                        (RecordType::SearchIndex, SEARCH_ENGINE_VERSION, generation),
                        search.as_ref(),
                        durability.as_deref_mut(),
                    )?;
                    Ok((shared_settings, quick_slots))
                })();
                let (catalog, batch) = catalog_writer
                    .join()
                    .map_err(|_| DesktopError::new("INTERNAL", "Catalog writer panicked"))??;
                let (shared_settings, quick_slots) = other_files?;
                match durability.as_deref_mut() {
                    Some(parent) => parent.merge(batch),
                    None => batch.finish()?,
                }
                Ok((
                    GenerationFiles {
                        catalog,
                        shared_settings,
                        quick_slots,
                    },
                    search,
                ))
            })?
        };
        let marker = GenerationCommitMarker {
            schema_version: 1,
            generation: generation.clone(),
            previous_generation: catalog.previous_generation.clone(),
            revision: catalog.snapshot.revision,
            files,
            counts: GenerationCounts {
                entries: catalog.snapshot.entries.len(),
                payloads: catalog.payload_revisions.len(),
                thumbnails: catalog.thumbnail_revisions.len(),
                link_previews: Some(catalog.link_preview_revisions.len()),
                slots: slots.len(),
            },
        };
        self.write_manifest(
            generation,
            vector,
            &self.crypto().metadata(),
            durability.as_deref_mut(),
        )?;
        if durability.is_none() {
            write_atomic_json(&paths.commit, &serde_json::to_value(&marker)?)?;
        }
        Ok((marker, search))
    }
    pub(crate) fn write_manifest(
        &self,
        generation: &str,
        vector: &RevisionVector,
        metadata: &CryptoProfileMetadata,
        durability: Option<&mut DirectorySyncBatch>,
    ) -> DesktopResult<()> {
        let value = serde_json::to_value(RepositoryManifest::new(
            &metadata.profile_id,
            generation,
            vector.clone(),
            metadata,
        ))?;
        match durability {
            Some(batch) => batch.write_json(&self.layout().manifest, &value),
            None => write_atomic_json(&self.layout().manifest, &value),
        }
    }
    pub(crate) async fn persist_commit(&self, mut working: WorkingCommit) -> DesktopResult<Commit> {
        let state = self.state()?;
        let transaction_id = if self.crypto().is_encrypted() {
            uuid::Uuid::new_v4().to_string()
        } else {
            self.inner.options.ids.create_id()
        };
        let live_payloads = &working.catalog.payload_revisions;
        working
            .catalog
            .entry_orders
            .retain(|id, _| live_payloads.contains_key(id));
        if self.crypto().is_encrypted() {
            for operation in &working.operations {
                let reference = working
                    .catalog
                    .operation_log
                    .iter_mut()
                    .find(|r| r.operation_id == operation.operation_id)
                    .ok_or_else(|| DesktopError::invalid("Missing operation reference"))?;
                if reference.storage_id.is_none() {
                    reference.storage_id = Some(uuid::Uuid::new_v4().to_string());
                }
            }
        }
        let journal = if self.crypto().is_encrypted() {
            self.encode(RecordType::Journal,&transaction_id,&working.generation,&json!({"schemaVersion":1,"baseGeneration":state.generation,"targetGeneration":working.generation,"createdAt":self.inner.options.clock.now_ms()})).await?
        } else {
            pretty_json(
                &json!({"schemaVersion":1,"transactionId":transaction_id,"baseGeneration":state.generation,"targetGeneration":working.generation,"createdAt":self.inner.options.clock.now_ms(),"operationIds":working.operations.iter().map(|o|&o.operation_id).collect::<Vec<_>>()}),
            )
        };
        write_atomic_file(&self.layout().journal(&transaction_id), &journal)?;
        self.crash(FailPoint::AfterJournal)?;
        let mut durability = DirectorySyncBatch::default();
        for operation in &working.operations {
            let storage = working
                .catalog
                .operation_log
                .iter()
                .find(|r| r.operation_id == operation.operation_id)
                .and_then(|r| r.storage_id.as_deref());
            self.persist_operation(operation, storage, Some(&mut durability))
                .await?;
        }
        self.crash(FailPoint::AfterOperations)?;
        for (id, payload) in &working.payloads {
            let body = serde_json::to_value(payload)?;
            let body = match working.payload_orders.get(id) {
                Some(order) => order.apply(body),
                None => body,
            };
            self.write_record(
                &self.object_path(RecordType::Clip, id, &working.generation),
                (RecordType::Clip, id, &working.generation),
                &body,
                Some(&mut durability),
            )
            .await?;
        }
        for (id, thumbnail) in &working.thumbnails {
            self.write_record(
                &self.object_path(RecordType::Thumbnail, id, &working.generation),
                (RecordType::Thumbnail, id, &working.generation),
                thumbnail,
                Some(&mut durability),
            )
            .await?;
        }
        for (id, preview) in &working.previews {
            self.write_record(
                &self.object_path(RecordType::LinkPreview, id, &working.generation),
                (RecordType::LinkPreview, id, &working.generation),
                preview,
                Some(&mut durability),
            )
            .await?;
        }
        self.crash(FailPoint::AfterObject)?;
        let documents = self
            .build_search_documents(&working.catalog, &working.payloads, Some(&state))
            .await?;
        let (marker, search) = self
            .write_generation(
                &working.catalog,
                &working.settings,
                &working.slots,
                GenerationSearch::Documents {
                    revision: working.catalog.snapshot.revision,
                    documents,
                },
                &working.vector,
                Some(&mut durability),
            )
            .await?;
        // Every prerequisite file and directory link is durable before either
        // publication marker. COMMITTED and CURRENT retain their own file+dir barriers.
        durability.finish()?;
        self.crash(FailPoint::AfterGeneration)?;
        write_atomic_json(
            &self.layout().generation(&working.generation).commit,
            &serde_json::to_value(marker)?,
        )?;
        self.crash(FailPoint::BeforeCurrent)?;
        if let Err(error) = write_atomic_file(
            &self.layout().current,
            format!("{}\n", working.generation).as_bytes(),
        )
        .and_then(|()| self.crash(FailPoint::AfterCurrentPublication))
        {
            self.clear_state();
            return Err(error);
        }
        working.commit.generation = working.generation.clone();
        working.commit.revision = working.catalog.snapshot.revision;
        working.commit.operations = working.operations;
        self.install_state(RepositoryState {
            generation: working.generation.clone(),
            profile_id: state.profile_id.clone(),
            vector: working.vector,
            loaded: LoadedGeneration {
                catalog: working.catalog,
                shared_settings: working.settings,
                quick_slots: working.slots,
                search_index: search.into_owned(),
                density_reset: None,
            },
        })?;
        if let Ok(mut retained) = self.inner.retained_generations.lock() {
            if retained.first() == Some(&state.generation) {
                retained.insert(0, working.generation.clone());
                retained.truncate(3);
            } else {
                retained.clear();
            }
        }
        self.inner.query.invalidate();
        let _ = self
            .crash(FailPoint::JournalCleanup)
            .and_then(|()| remove_file(&self.layout().journal(&transaction_id)))
            .and_then(|()| self.crash(FailPoint::AfterJournalCleanup));
        self.crash(FailPoint::BeforeRetention)?;
        let _ = self.prune_generations(&working.generation).await;
        let _ = self.prune_link_previews();
        self.crash(FailPoint::AfterRetention)?;
        Ok(working.commit)
    }
    pub(crate) fn noop(&self, reason: &str) -> DesktopResult<Commit> {
        let state = self.state()?;
        Ok(Commit {
            generation: state.generation.clone(),
            revision: state.loaded.catalog.snapshot.revision,
            reason: reason.into(),
            ..Default::default()
        })
    }
    pub async fn current_revision_vector(&self) -> DesktopResult<RevisionVector> {
        self.ensure_open().await?;
        Ok(self.state()?.vector.clone())
    }
    pub async fn get_link_preview(&self, id: &str) -> DesktopResult<Option<LinkPreview>> {
        self.ensure_open().await?;
        let state = self.state()?;
        let catalog = &state.loaded.catalog;
        let Some(entry) = catalog
            .snapshot
            .entries
            .iter()
            .find(|e| e.id == id && e.clip_type == ClipboardType::Link)
        else {
            return Ok(None);
        };
        let Some(revision) = catalog.link_preview_revisions.get(id) else {
            return Ok(None);
        };
        let Some(payload_revision) = catalog.payload_revisions.get(&entry.id) else {
            return Ok(None);
        };
        let Some(payload) = self.read_payload(id, payload_revision).await? else {
            return Ok(None);
        };
        let Some(bytes) =
            read_optional_bytes(&self.object_path(RecordType::LinkPreview, id, revision))?
        else {
            return Ok(None);
        };
        let body = self
            .decode(&bytes, RecordType::LinkPreview, id, revision)
            .await?;
        Ok(parse_saved_link_preview(&body, Some(&payload.content)))
    }
    pub async fn save_link_preview(&self, id: &str, preview: LinkPreview) -> DesktopResult<bool> {
        let _mutation = self.inner.mutation.lock().await;
        if trim_js(id).is_empty() || string_len(id) > 512 {
            return Ok(false);
        }
        self.ensure_open().await?;
        let state = self.state()?;
        let Some(entry) = state
            .loaded
            .catalog
            .snapshot
            .entries
            .iter()
            .find(|e| e.id == id && e.clip_type == ClipboardType::Link)
        else {
            return Ok(false);
        };
        let Some(revision) = state.loaded.catalog.payload_revisions.get(&entry.id) else {
            return Ok(false);
        };
        let Some(payload) = self.read_payload(id, revision).await? else {
            return Ok(false);
        };
        let Some(preview) =
            parse_saved_link_preview(&serde_json::to_value(preview)?, Some(&payload.content))
        else {
            return Ok(false);
        };
        if self.get_link_preview(id).await?.as_ref() == Some(&preview) {
            return Ok(true);
        }
        let mut working = self.begin_commit(&state)?;
        working
            .catalog
            .link_preview_revisions
            .insert(id.into(), working.generation.clone());
        working.previews.insert(id.into(), preview);
        working.commit.reason = "settings-change".into();
        self.persist_commit(working).await?;
        Ok(true)
    }
    pub async fn get_item_by_snippet_tag(&self, tag: &str) -> DesktopResult<Option<ClipboardItem>> {
        self.ensure_open().await?;
        let Some(tag) = validation::normalize_snippet_tag(tag) else {
            return Ok(None);
        };
        let state = self.state()?;
        let Some(entry) = state
            .loaded
            .catalog
            .snapshot
            .entries
            .iter()
            .find(|e| e.snippet_tag.as_deref() == Some(&tag))
        else {
            return Ok(None);
        };
        let Some(revision) = state.loaded.catalog.payload_revisions.get(&entry.id) else {
            return Ok(None);
        };
        Ok(self
            .read_payload(&entry.id, revision)
            .await?
            .map(|p| self.materialize(entry, &p)))
    }
    pub(crate) fn materialize(
        &self,
        entry: &HistoryCatalogEntry,
        payload: &HistoryPayload,
    ) -> ClipboardItem {
        ClipboardItem {
            id: entry.id.clone(),
            position_id: entry.position_id.clone(),
            timestamp: entry.timestamp,
            clip_type: entry.clip_type,
            content: payload.content.clone(),
            language: entry.language.clone(),
            is_pinned: entry.is_pinned,
            source: entry.source.clone(),
            searchable_text: Some(self.inner.query.rules.lowercase(
                if entry.clip_type == ClipboardType::Image {
                    entry.ocr_text.as_deref().unwrap_or("")
                } else {
                    &payload.content
                },
            )),
            ocr_text: entry.ocr_text.clone(),
            files: payload.files.clone().or_else(|| entry.files.clone()),
            source_app: entry.source_app.clone(),
            snippet_tag: entry.snippet_tag.clone(),
            custom_category: entry.custom_category.clone(),
            exclusive_category: entry.exclusive_category.clone(),
            source_context: entry.source_context.clone(),
        }
    }
    pub(crate) fn assert_manifest_compatible(
        &self,
        manifest: &RepositoryManifest,
    ) -> DesktopResult<()> {
        let metadata = self.crypto().metadata();
        if metadata.profile_id != manifest.profile_id {
            return Err(DesktopError::new(
                "PROFILE_MISMATCH",
                "Configured crypto profile does not match repository profile",
            ));
        }
        let encrypted = metadata.mode == "encrypted";
        if (manifest.cipher_suite != "none") != encrypted {
            return Err(DesktopError::new(
                "UNSUPPORTED_CRYPTO_MODE",
                "Repository crypto mode does not match configured profile",
            ));
        }
        if encrypted
            && (manifest.key_version != metadata.key_version
                || manifest.kdf.as_ref() != Some(&metadata.kdf)
                || manifest.wrapping_slots != metadata.wrapping_slots
                || manifest.mailbox_key != metadata.mailbox_key)
        {
            return Err(DesktopError::new(
                "PROFILE_MISMATCH",
                "Configured crypto metadata does not match manifest",
            ));
        }
        Ok(())
    }
    pub(crate) fn assert_mailbox_compatible(&self) -> DesktopResult<()> {
        if let Some(value) = read_optional_json(&self.layout().manifest)? {
            let manifest = RepositoryManifest::parse(&value)
                .ok_or_else(|| DesktopError::invalid("Invalid repository manifest"))?;
            self.assert_manifest_compatible(&manifest)?;
        }
        Ok(())
    }
    pub(crate) async fn persist_mailbox_unqueued(
        &self,
        operation: &SyncOperation,
        namespace: MailboxNamespace,
    ) -> DesktopResult<String> {
        let operation = SyncOperation::parse(serde_json::to_value(operation)?)
            .ok_or_else(|| DesktopError::invalid("Invalid sync operation"))?;
        self.layout().ensure()?;
        self.assert_mailbox_compatible()?;
        let id = uuid::Uuid::new_v4().to_string();
        let destination = self.layout().mailbox_record(namespace, &id);
        if self.crypto().is_encrypted() {
            write_atomic_file(
                &destination,
                &self
                    .crypto()
                    .encode_mailbox(MailboxRecordType::Operation, &id, &operation)
                    .await?,
            )?;
        } else {
            write_atomic_json(&destination, &serde_json::to_value(operation)?)?;
        }
        Ok(id)
    }
    pub(crate) async fn persist_ack_unqueued(
        &self,
        actor: &str,
        vector: &RevisionVector,
    ) -> DesktopResult<String> {
        if trim_js(actor).is_empty() || !valid_vector(&serde_json::to_value(vector)?) {
            return Err(DesktopError::invalid("Invalid mailbox acknowledgement"));
        }
        self.layout().ensure()?;
        self.assert_mailbox_compatible()?;
        let id = uuid::Uuid::new_v4().to_string();
        let body = json!({"actorId":actor,"revisionVector":vector});
        let path = self.layout().mailbox_record(MailboxNamespace::Ack, &id);
        if self.crypto().is_encrypted() {
            write_atomic_file(
                &path,
                &self
                    .crypto()
                    .encode_mailbox(MailboxRecordType::Ack, &id, &body)
                    .await?,
            )?;
        } else {
            write_atomic_json(&path, &body)?;
        }
        Ok(id)
    }
}
pub(crate) fn read_required(path: &Path) -> DesktopResult<Vec<u8>> {
    fs::read(path).map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            DesktopError::new("MISSING", "Missing repository record")
        } else {
            e.into()
        }
    })
}

#[async_trait]
impl HistoryStore for FileHistoryStore {
    async fn open(&self) -> DesktopResult<()> {
        self.ensure_open().await
    }
    async fn query_history(&self, request: HistoryQuery) -> DesktopResult<HistoryPage> {
        self.ensure_open().await?;
        let state = self.state()?;
        let query = trim_js(&request.query).to_owned();
        let mut page = self.inner.query.query(
            &state.loaded.catalog.snapshot,
            &state.loaded.search_index,
            request,
            self.inner.options.clock.now_ms(),
        )?;
        if !query.is_empty() {
            let lower_query = self.inner.query.rules.lowercase(&query);
            for entry in &mut page.items {
                if entry.clip_type == ClipboardType::Image
                    || self
                        .inner
                        .query
                        .rules
                        .lowercase(&entry.preview)
                        .contains(&lower_query)
                {
                    continue;
                }
                if let Some(revision) = state.loaded.catalog.payload_revisions.get(&entry.id)
                    && let Some(payload) = self.read_payload(&entry.id, revision).await?
                {
                    entry.preview =
                        context_preview(&payload.content, &query, &self.inner.query.rules);
                }
            }
        }
        Ok(page)
    }
    async fn get_payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.ensure_open().await?;
        let state = self.state()?;
        if let Some(revision) = state.loaded.catalog.payload_revisions.get(id) {
            self.read_payload(id, revision).await
        } else {
            Ok(None)
        }
    }
    async fn get_thumbnail(&self, id: &str) -> DesktopResult<Option<HistoryThumbnail>> {
        self.ensure_open().await?;
        let state = self.state()?;
        if let Some(revision) = state.loaded.catalog.thumbnail_revisions.get(id) {
            self.read_thumbnail(id, revision).await
        } else {
            Ok(None)
        }
    }
    async fn get_catalog(&self) -> DesktopResult<HistoryCatalogSnapshot> {
        self.ensure_open().await?;
        Ok((&self.state()?.loaded.catalog.snapshot).into())
    }
    async fn get_shared_settings(&self) -> DesktopResult<SharedSettings> {
        self.ensure_open().await?;
        Ok(self.state()?.loaded.shared_settings.clone())
    }
    async fn get_quick_slots(&self) -> DesktopResult<Vec<QuickSlot>> {
        self.ensure_open().await?;
        Ok(self.state()?.loaded.quick_slots.clone())
    }
    async fn transact(&self, commands: Vec<HistoryCommand>) -> DesktopResult<Commit> {
        let _mutation = self.inner.mutation.lock().await;
        self.ensure_open().await?;
        if commands.is_empty() {
            return self.noop("replace");
        }
        let state = self.state()?;
        match self.build_local_commit(&state, commands, None).await? {
            Some(working) => self.persist_commit(working).await,
            None => self.noop("replace-content"),
        }
    }
    async fn export_history(&self) -> DesktopResult<String> {
        self.ensure_open().await?;
        let state = self.state()?;
        let mut items = Vec::new();
        let mut length = 64usize;
        for entry in &state.loaded.catalog.snapshot.entries {
            let Some(revision) = state.loaded.catalog.payload_revisions.get(&entry.id) else {
                continue;
            };
            let Some(payload) = self.read_payload(&entry.id, revision).await? else {
                continue;
            };
            let mut item = json!({"type":payload.clip_type,"content":payload.content,"timestamp":entry.timestamp,"isPinned":entry.is_pinned,"source":entry.source});
            let map = item.as_object_mut().expect("object");
            if let Some(language) = entry.language.as_ref().filter(|s| !s.is_empty()) {
                map.insert("language".into(), json!(language));
            }
            if let Some(ocr) = &entry.ocr_text {
                map.insert("ocrText".into(), json!(ocr));
            }
            if let Some(files) = payload.files.as_ref().or(entry.files.as_ref()) {
                let value = serde_json::to_value(files)?;
                let value = match state
                    .loaded
                    .catalog
                    .entry_orders
                    .get(&entry.id)
                    .and_then(|o| o.child("files"))
                {
                    Some(order) => order.apply(value),
                    None => value,
                };
                map.insert("files".into(), value);
            }
            if let Some(app) = &entry.source_app {
                let value = serde_json::to_value(app)?;
                let value = match state
                    .loaded
                    .catalog
                    .entry_orders
                    .get(&entry.id)
                    .and_then(|o| o.child("sourceApp"))
                {
                    Some(order) => order.apply(value),
                    None => value,
                };
                map.insert("sourceApp".into(), value);
            }
            if let Some(tag) = entry.snippet_tag.as_ref().filter(|s| !s.is_empty()) {
                map.insert("snippetTag".into(), json!(tag));
            }
            if let Some(position) = entry.position_id.as_ref().filter(|s| !s.is_empty()) {
                map.insert("positionId".into(), json!(position));
            }
            let bytes = clipboard_manager_host::json::bytes(&item);
            let text = std::str::from_utf8(&bytes).expect("JSON UTF8");
            length += text.encode_utf16().count() + 1;
            if length > 64 * 1024 * 1024 {
                return Err(DesktopError::new(
                    "HISTORY_EXPORT_TOO_LARGE",
                    "HISTORY_EXPORT_TOO_LARGE",
                ));
            }
            items.push(item);
        }
        let mut text = String::from_utf8(clipboard_manager_host::json::bytes(
            &json!({"format":"clipboard-manager-history","version":1,"items":items}),
        ))
        .expect("JSON UTF8");
        if text.contains('\u{FDD0}') {
            text = native_string(&text);
        }
        Ok(text)
    }
    async fn import_history(&self, json_text: &str) -> DesktopResult<ImportResult> {
        self.ensure_open().await?;
        let Ok(document) = parse_json_text(json_text) else {
            return Ok(ImportResult::default());
        };
        if document.get("format").and_then(Value::as_str) != Some("clipboard-manager-history") {
            return Ok(ImportResult::default());
        }
        let Some(items) = document.get("items").and_then(Value::as_array) else {
            return Ok(ImportResult::default());
        };
        let mut imported = 0;
        for raw in items {
            let Some(kind) = raw.get("type").and_then(Value::as_str) else {
                continue;
            };
            let Some(content) = raw
                .get("content")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let Some(timestamp) = raw
                .get("timestamp")
                .and_then(Value::as_f64)
                .filter(|t| t.is_finite())
            else {
                continue;
            };
            let Ok(clip_type) = serde_json::from_value::<ClipboardType>(json!(kind)) else {
                continue;
            };
            let id = match self.crypto().clip_id(clip_type, content).await {
                Ok(id) => id,
                Err(_) => continue,
            };
            let mut imported_item = json!({"type":clip_type,"content":content,"timestamp":timestamp,"isPinned":raw.get("isPinned")==Some(&Value::Bool(true)),"source":if raw.get("source").and_then(Value::as_str)==Some("extension"){"extension"}else{"desktop"}});
            let map = imported_item.as_object_mut().expect("object");
            if let Some(language) = raw
                .get("language")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                map.insert("language".into(), json!(language));
            }
            for field in ["ocrText", "files", "sourceApp", "snippetTag", "positionId"] {
                if let Some(value) = raw.get(field) {
                    map.insert(field.into(), value.clone());
                }
            }
            map.insert("id".into(), json!(id));
            let Ok(item) = parse_item(&imported_item) else {
                continue;
            };
            let order = JsonOrder::capture(&imported_item, &serde_json::to_value(&item)?);
            let _mutation = self.inner.mutation.lock().await;
            self.ensure_open().await?;
            let state = self.state()?;
            let orders = IndexMap::from([(item.id.clone(), order)]);
            let result = match self
                .build_local_commit(&state, vec![HistoryCommand::Put(item)], Some(&orders))
                .await
            {
                Ok(Some(working)) => self.persist_commit(working).await,
                Ok(None) => self.noop("replace-content"),
                Err(error) => Err(error),
            };
            if result.is_ok() {
                imported += 1;
            }
        }
        Ok(ImportResult {
            imported,
            skipped: items.len() - imported,
        })
    }
    async fn export_operations(
        &self,
        after: RevisionVector,
        limit: Option<usize>,
    ) -> DesktopResult<Vec<SyncOperation>> {
        self.ensure_open().await?;
        let state = self.state()?;
        let mut references: Vec<_> = state
            .loaded
            .catalog
            .operation_log
            .iter()
            .filter(|r| is_operation_after(&after, &r.clock))
            .collect();
        references.sort_by(|a, b| compare_hybrid_logical_clock(&a.clock, &b.clock));
        let mut operations =
            Vec::with_capacity(limit.unwrap_or(references.len()).min(references.len()));
        for reference in references.into_iter().take(limit.unwrap_or(usize::MAX)) {
            operations.push(self.read_operation(reference).await?);
        }
        Ok(operations)
    }
    async fn apply_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<Commit> {
        let _mutation = self.inner.mutation.lock().await;
        self.ensure_open().await?;
        let state = self.state()?;
        let mut seen: HashSet<_> = state
            .loaded
            .catalog
            .applied_operation_ids
            .iter()
            .cloned()
            .collect();
        let mut clocks: IndexMap<String, String> = state
            .loaded
            .catalog
            .operation_log
            .iter()
            .map(|r| {
                (
                    String::from_utf8(clipboard_manager_host::json::bytes(&json!([
                        r.actor_id,
                        r.clock.wall_time,
                        r.clock.counter
                    ])))
                    .expect("JSON UTF8"),
                    r.operation_id.clone(),
                )
            })
            .collect();
        let mut accepted = Vec::new();
        for operation in operations {
            let operation = SyncOperation::parse(serde_json::to_value(operation)?)
                .ok_or_else(|| DesktopError::invalid("Invalid sync operation"))?;
            let clock = String::from_utf8(clipboard_manager_host::json::bytes(&json!([
                operation.actor_id,
                operation.clock.wall_time,
                operation.clock.counter
            ])))
            .expect("JSON UTF8");
            if clocks
                .get(&clock)
                .is_some_and(|id| id != &operation.operation_id)
            {
                return Err(DesktopError::invalid(
                    "Conflicting operation reuses an actor clock",
                ));
            }
            if seen.insert(operation.operation_id.clone()) {
                clocks.insert(clock, operation.operation_id.clone());
                accepted.push(operation);
            }
        }
        if accepted.is_empty() {
            return self.noop("native-sync");
        }
        accepted.sort_by(|a, b| compare_hybrid_logical_clock(&a.clock, &b.clock));
        let working = self.build_remote_commit(&state, accepted).await?;
        self.persist_commit(working).await
    }
    async fn close(&self) -> DesktopResult<()> {
        let _mutation = self.inner.mutation.lock().await;
        let _opening = self.inner.opening.lock().await;
        self.clear_state();
        Ok(())
    }
}
#[async_trait]
impl MailboxStorage for FileHistoryStore {
    async fn persist_mailbox_operation(
        &self,
        operation: &SyncOperation,
        namespace: MailboxNamespace,
    ) -> DesktopResult<String> {
        let _mutation = self.inner.mutation.lock().await;
        self.persist_mailbox_unqueued(operation, namespace).await
    }
    async fn persist_mailbox_acknowledgement(
        &self,
        actor_id: &str,
        vector: &RevisionVector,
    ) -> DesktopResult<String> {
        let _mutation = self.inner.mutation.lock().await;
        self.persist_ack_unqueued(actor_id, vector).await
    }
    async fn current_revision_vector(&self) -> DesktopResult<RevisionVector> {
        FileHistoryStore::current_revision_vector(self).await
    }
}
