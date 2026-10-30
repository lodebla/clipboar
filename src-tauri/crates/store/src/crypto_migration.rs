use crate::{
    FailPoint, FileHistoryStore, StoreOptions,
    atomic::*,
    mailbox::{self, MailboxNamespace},
    migration::*,
    repository::{GenerationSearch, read_required},
    types::*,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use desktop_contracts::{
    ports::{CryptoEntropy, KeyStore},
    sync::SyncEnvelope,
    *,
};
use desktop_crypto::{MailboxRecordType, ProfileCrypto, RecordType};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path, sync::Arc};
impl FileHistoryStore {
    /// Runs the entire staging/cutover under the SAME host admission lock, including
    /// awaited crypto work. Blocking acquisition lives on a blocking worker, never
    /// across the async executor. The mutation queue preserves repository order.
    pub async fn enable_encryption(
        &self,
        passphrase: &str,
        recovery_key: &str,
        key_store: Arc<dyn KeyStore>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<()> {
        let store = self.clone();
        let passphrase = passphrase.to_owned();
        let recovery_key = recovery_key.to_owned();
        let runtime = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            mailbox::with_admission_lock(&store.layout().mailbox, || {
                runtime.block_on(async {
                    let _mutation = store.inner.mutation.lock().await;
                    recover_encryption_migration(store.root())?;
                    store.ensure_open().await?;
                    if store.crypto().is_encrypted() {
                        return Err(DesktopError::new("ALREADY_ENCRYPTED", "ALREADY_ENCRYPTED"));
                    }
                    let state = store.state()?;
                    let generation = store.next_generation()?;
                    let stage_root = store.root().join(ENCRYPTION_STAGE);
                    match fs::remove_dir_all(&stage_root) {
                        Ok(()) => {}
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.into()),
                    }
                    let candidate = Arc::new(
                        ProfileCrypto::create_encrypted(
                            &state.profile_id,
                            &passphrase,
                            &recovery_key,
                            key_store,
                            entropy,
                        )
                        .await?,
                    );
                    let staged = FileHistoryStore::new(
                        StoreOptions::new(
                            stage_root.clone(),
                            store.inner.options.actor_id.clone(),
                            candidate.clone(),
                            None,
                            store.inner.options.clock.clone(),
                            store.inner.options.ids.clone(),
                        )
                        .with_locale(store.inner.options.locale.clone()),
                    )?;
                    let result = async {
                        staged.layout().ensure()?;
                        let original_files: Vec<_> = migration_files(store.root())?
                            .into_iter()
                            .filter(|path| {
                                !["manifest.json", "CURRENT"].contains(&path.as_str())
                                    && Path::new(path) != Path::new("mailbox/.admission.lock")
                            })
                            .collect();
                        let mut catalog = state.loaded.catalog.clone();
                        catalog.generation = generation.clone();
                        catalog.previous_generation = None;
                        for file in original_files
                            .iter()
                            .filter(|file| Path::new(file).starts_with("objects"))
                        {
                            let bytes = read_required(&store.root().join(file))?;
                            let envelope = parse_json(&bytes)?;
                            let auth = envelope.get("authentication").ok_or_else(|| {
                                DesktopError::invalid(
                                    "Invalid plain repository object during encryption",
                                )
                            })?;
                            let kind: RecordType = serde_json::from_value(
                                auth.get("recordType").cloned().ok_or_else(|| {
                                    DesktopError::invalid("Missing migration object type")
                                })?,
                            )?;
                            let id =
                                auth.get("recordId")
                                    .and_then(Value::as_str)
                                    .ok_or_else(|| {
                                        DesktopError::invalid("Missing migration object id")
                                    })?;
                            let revision = auth
                                .get("objectRevision")
                                .and_then(Value::as_str)
                                .ok_or_else(|| {
                                    DesktopError::invalid("Missing migration object revision")
                                })?;
                            if !matches!(
                                kind,
                                RecordType::Clip | RecordType::Thumbnail | RecordType::LinkPreview
                            ) {
                                return Err(DesktopError::invalid(
                                    "Unexpected repository object during encryption",
                                ));
                            }
                            let body: Value = store.decode(&bytes, kind, id, revision).await?;
                            staged.write_object(kind, id, revision, &body).await?;
                        }
                        let mut operation_storage = IndexMap::new();
                        for reference in &state.loaded.catalog.operation_log {
                            let operation = store.read_operation(reference).await?;
                            let storage_id = uuid::Uuid::new_v4().to_string();
                            operation_storage
                                .insert(operation.operation_id.clone(), storage_id.clone());
                            if let Some(reference) = catalog
                                .operation_log
                                .iter_mut()
                                .find(|r| r.operation_id == operation.operation_id)
                            {
                                reference.storage_id = Some(storage_id.clone());
                            }
                            let encrypted = seal_migration_operation(&candidate, operation).await?;
                            staged
                                .persist_operation(&encrypted, Some(&storage_id), None)
                                .await?;
                        }
                        for (namespace, directory) in [
                            (MailboxNamespace::Incoming, &store.layout().mailbox_incoming),
                            (MailboxNamespace::Outgoing, &store.layout().mailbox_outgoing),
                            (MailboxNamespace::Ack, &store.layout().mailbox_ack),
                            (
                                MailboxNamespace::DeadLetter,
                                &store.layout().mailbox_dead_letter,
                            ),
                        ] {
                            for file in migration_files(directory)? {
                                let bytes = read_required(&directory.join(file))?;
                                let value = match parse_json(&bytes) {
                                    Ok(value) => value,
                                    Err(_) if namespace == MailboxNamespace::DeadLetter => {
                                        json!({"rawBytes":STANDARD.encode(&bytes)})
                                    }
                                    Err(error) => return Err(error),
                                };
                                if namespace == MailboxNamespace::Ack {
                                    let actor = value
                                        .get("actorId")
                                        .and_then(Value::as_str)
                                        .ok_or_else(|| {
                                            DesktopError::invalid(
                                                "Invalid mailbox acknowledgement during encryption",
                                            )
                                        })?;
                                    let vector = value
                                        .get("revisionVector")
                                        .filter(|v| valid_vector(v))
                                        .ok_or_else(|| {
                                            DesktopError::invalid(
                                                "Invalid mailbox acknowledgement during encryption",
                                            )
                                        })?;
                                    let vector: RevisionVector =
                                        serde_json::from_value(vector.clone())?;
                                    staged.persist_ack_unqueued(actor, &vector).await?;
                                } else if let Some(operation) = SyncOperation::parse(value.clone())
                                {
                                    if namespace == MailboxNamespace::Outgoing
                                        && operation_storage.contains_key(&operation.operation_id)
                                    {
                                        continue;
                                    }
                                    let operation =
                                        seal_migration_operation(&candidate, operation).await?;
                                    staged
                                        .persist_mailbox_unqueued(&operation, namespace)
                                        .await?;
                                } else {
                                    let id = uuid::Uuid::new_v4().to_string();
                                    write_atomic_file(
                                        &staged.layout().mailbox_record(namespace, &id),
                                        &candidate
                                            .encode_mailbox(
                                                MailboxRecordType::Operation,
                                                &id,
                                                &value,
                                            )
                                            .await?,
                                    )?;
                                }
                            }
                        }
                        staged
                            .write_generation(
                                &catalog,
                                &state.loaded.shared_settings,
                                &state.loaded.quick_slots,
                                GenerationSearch::Existing(&state.loaded.search_index),
                                &state.vector,
                                None,
                            )
                            .await?;
                        let encrypted_files: Vec<_> = migration_files(&stage_root)?
                            .into_iter()
                            .filter(|path| !["manifest.json", "CURRENT"].contains(&path.as_str()))
                            .collect();
                        let originals: HashSet<_> = original_files.iter().collect();
                        if encrypted_files.iter().any(|file| originals.contains(file)) {
                            return Err(DesktopError::invalid("Encryption storage path collision"));
                        }
                        write_atomic_json(
                            &store.root().join(ENCRYPTION_MIGRATION_FILE),
                            &serde_json::to_value(EncryptionMigrationJournal {
                                target_generation: generation.clone(),
                                original_files,
                                encrypted_files: encrypted_files.clone(),
                            })?,
                        )?;
                        store.crash(FailPoint::EncryptionAfterStage)?;
                        for file in encrypted_files {
                            write_atomic_file(
                                &store.root().join(&file),
                                &read_required(&stage_root.join(file))?,
                            )?;
                        }
                        store.crash(FailPoint::EncryptionBeforeManifest)?;
                        store.write_manifest(
                            &generation,
                            &state.vector,
                            &candidate.metadata(),
                            None,
                        )?;
                        store.crypto().install_encryption(&candidate)?;
                        let mut loaded = state.loaded.clone();
                        loaded.catalog = catalog;
                        store.install_state(RepositoryState {
                            generation: generation.clone(),
                            profile_id: state.profile_id.clone(),
                            vector: state.vector.clone(),
                            loaded,
                        })?;
                        store.inner.query.invalidate();
                        store.crash(FailPoint::EncryptionAfterManifest)?;
                        recover_encryption_migration(store.root())?;
                        store.crash(FailPoint::EncryptionAfterCleanup)
                    }
                    .await;
                    candidate.lock();
                    result
                })
            })
        })
        .await
        .map_err(|_| DesktopError::new("IO", "Encryption migration worker failed"))?
    }
    pub async fn rotate_passphrase(&self, current: &str, replacement: &str) -> DesktopResult<()> {
        let _mutation = self.inner.mutation.lock().await;
        if desktop_crypto::passphrase_policy::passphrase_issue(replacement).is_some() {
            return Err(DesktopError::new(
                "PASSPHRASE_INVALID",
                "PASSPHRASE_INVALID",
            ));
        }
        if !self.crypto().is_encrypted() {
            return Err(DesktopError::new(
                "UNSUPPORTED_CRYPTO_MODE",
                "UNSUPPORTED_CRYPTO_MODE",
            ));
        }
        if self.crypto().is_locked() {
            let result = self.crypto().unlock_with_passphrase(current).await;
            if !result.is_success() {
                return Err(DesktopError::new(
                    "WRONG_PASSPHRASE",
                    result.error_code().unwrap_or("WRONG_PASSPHRASE"),
                ));
            }
        }
        self.ensure_open().await?;
        let state = self.state()?;
        self.crash(FailPoint::RotationBeforeWrap)?;
        let candidate = self
            .crypto()
            .prepare_passphrase_rotation(current, replacement)
            .await?;
        self.crash(FailPoint::RotationManifest)?;
        self.write_manifest(&state.generation, &state.vector, &candidate, None)?;
        self.crash(FailPoint::RotationAfterManifest)?;
        self.crypto().install_rotated_metadata(candidate)
    }
    pub async fn reset_passphrase(
        &self,
        recovery_key: &str,
        replacement: &str,
    ) -> DesktopResult<()> {
        let _mutation = self.inner.mutation.lock().await;
        if !self.crypto().is_encrypted() {
            return Err(DesktopError::new(
                "UNSUPPORTED_CRYPTO_MODE",
                "UNSUPPORTED_CRYPTO_MODE",
            ));
        }
        self.crash(FailPoint::RotationBeforeWrap)?;
        let candidate = self
            .crypto()
            .prepare_passphrase_reset(recovery_key, replacement)
            .await?;
        self.ensure_open().await?;
        let state = self.state()?;
        self.crash(FailPoint::RotationManifest)?;
        self.write_manifest(&state.generation, &state.vector, &candidate, None)?;
        self.crash(FailPoint::RotationAfterManifest)?;
        self.crypto().install_rotated_metadata(candidate)
    }
}
async fn seal_migration_operation(
    crypto: &ProfileCrypto,
    mut operation: SyncOperation,
) -> DesktopResult<SyncOperation> {
    let SyncEnvelope::Plain { body } = &operation.encrypted_body else {
        return Err(DesktopError::invalid(
            "Plain profile contains an encrypted sync operation",
        ));
    };
    operation.encrypted_body = crypto
        .encrypt_sync_body(operation.kind, &operation.target_id, body)
        .await?;
    Ok(operation)
}
