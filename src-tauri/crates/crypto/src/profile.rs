use crate::{
    OsEntropy, authentication_failed, clip_id, constant_time_equal, decode_base64_url, decrypt,
    encode_base64_url, encrypt, error, is_positive_integer, is_safe_positive_integer, mailbox_seal,
    passphrase_policy::{normalize_recovery_key, passphrase_issue},
    random_array,
    repository_envelope::*,
    sync_body,
    windows_key_store::UnavailableKeyStore,
};
use clipboard_manager_host::json;
use desktop_contracts::{
    ClipboardType, CryptoProfileMetadata, DesktopResult,
    ports::{CryptoEntropy, KeyStore},
    sync::{
        CryptoKdf, MailboxKeyMetadata, SyncEnvelope, SyncOperation, SyncOperationKind, WrappingSlot,
    },
    trim_js,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use sha2::Sha256;
use std::sync::{Arc, Mutex, MutexGuard};
use zeroize::Zeroizing;

pub const PBKDF2_ITERATIONS: f64 = 210_000.0;
#[derive(Clone, Copy)]
pub enum UnlockSecret<'a> {
    Passphrase(&'a str),
    RecoveryKey(&'a str),
    Windows,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum UnlockOutcome {
    Success {
        success: bool,
        mode: String,
        #[serde(rename = "keyVersion")]
        key_version: f64,
    },
    Failure {
        success: bool,
        error: String,
    },
}
impl UnlockOutcome {
    pub fn is_success(&self) -> bool {
        matches!(self, Self::Success { success: true, .. })
    }
    pub fn error_code(&self) -> Option<&str> {
        match self {
            Self::Failure { error, .. } => Some(error),
            _ => None,
        }
    }
}

struct State {
    metadata: CryptoProfileMetadata,
    key_store: Arc<dyn KeyStore>,
    master: Option<Zeroizing<[u8; 32]>>,
    mailbox: Option<Zeroizing<[u8; 32]>>,
    generation: u64,
}
pub struct ProfileCrypto {
    state: Mutex<State>,
    entropy: Arc<dyn CryptoEntropy>,
    #[cfg(test)]
    lock_after_sealed_parse: std::sync::atomic::AtomicBool,
}
/// A bounded-lifetime key copy. Drop zeroizes it; callers must validate generation
/// immediately before returning a handoff result (lock invalidates snapshots).
pub struct KeySnapshot {
    pub key: Zeroizing<[u8; 32]>,
    pub generation: u64,
}
impl ProfileCrypto {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    pub fn create_plain(profile_id: &str) -> DesktopResult<Self> {
        let profile_id = parse_profile_id(profile_id)?;
        Self::load(
            CryptoProfileMetadata {
                schema_version: 1,
                profile_id,
                mode: "plain".into(),
                key_version: 0.0,
                kdf: CryptoKdf {
                    name: "PBKDF2-SHA-256".into(),
                    salt: String::new(),
                    iterations: 0.0,
                },
                wrapping_slots: vec![],
                mailbox_key: None,
            },
            Arc::new(UnavailableKeyStore),
            Arc::new(OsEntropy),
        )
    }
    pub fn load(
        metadata: CryptoProfileMetadata,
        key_store: Arc<dyn KeyStore>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<Self> {
        validate_metadata(&metadata)?;
        Ok(Self {
            state: Mutex::new(State {
                metadata,
                key_store,
                master: None,
                mailbox: None,
                generation: 0,
            }),
            entropy,
            #[cfg(test)]
            lock_after_sealed_parse: std::sync::atomic::AtomicBool::new(false),
        })
    }
    pub async fn create_encrypted(
        profile_id: &str,
        passphrase: &str,
        recovery_key: &str,
        key_store: Arc<dyn KeyStore>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<Self> {
        if passphrase_issue(passphrase).is_some() {
            return Err(error("PASSPHRASE_INVALID"));
        }
        let profile_id = parse_profile_id(profile_id)?;
        let master = random_array::<32>(&*entropy)?;
        let mailbox = random_array::<32>(&*entropy)?;
        let salt = random_array::<16>(&*entropy)?;
        let kdf = CryptoKdf {
            name: "PBKDF2-SHA-256".into(),
            salt: encode_base64_url(&*salt),
            iterations: PBKDF2_ITERATIONS,
        };
        let mut slots = vec![
            create_passphrase_slot(
                &profile_id,
                "passphrase",
                passphrase,
                &master,
                &kdf,
                &*entropy,
            )
            .await?,
        ];
        if !trim_js(recovery_key).is_empty() {
            slots.push(
                create_passphrase_slot(
                    &profile_id,
                    "recovery",
                    recovery_key,
                    &master,
                    &kdf,
                    &*entropy,
                )
                .await?,
            );
        }
        if !key_store.available() {
            return Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"));
        }
        let id = opaque_id(&*entropy)?;
        let wrapped = Zeroizing::new(
            key_store
                .protect(
                    &wrapping_purpose(&profile_id, &id, "windows-dpapi"),
                    &*master,
                )
                .await
                .map_err(map_key_store_error)?,
        );
        slots.push(WrappingSlot {
            id,
            kind: "windows-dpapi".into(),
            wrapped_key: encode_base64_url(&wrapped),
        });
        let mailbox_id = opaque_id(&*entropy)?;
        let wrapped = Zeroizing::new(
            key_store
                .protect(
                    &wrapping_purpose(&profile_id, &mailbox_id, "mailbox"),
                    &*mailbox,
                )
                .await
                .map_err(map_key_store_error)?,
        );
        let metadata = CryptoProfileMetadata {
            schema_version: 1,
            profile_id,
            mode: "encrypted".into(),
            key_version: 1.0,
            kdf,
            wrapping_slots: slots,
            mailbox_key: Some(MailboxKeyMetadata {
                id: mailbox_id,
                wrapped_key: encode_base64_url(&wrapped),
            }),
        };
        Ok(Self {
            state: Mutex::new(State {
                metadata,
                key_store,
                master: Some(master),
                mailbox: Some(mailbox),
                generation: 0,
            }),
            entropy,
            #[cfg(test)]
            lock_after_sealed_parse: std::sync::atomic::AtomicBool::new(false),
        })
    }
    pub fn metadata(&self) -> CryptoProfileMetadata {
        self.state().metadata.clone()
    }
    pub fn mode(&self) -> String {
        self.state().metadata.mode.clone()
    }
    pub fn profile_id(&self) -> String {
        self.state().metadata.profile_id.clone()
    }
    pub fn key_version(&self) -> f64 {
        self.state().metadata.key_version
    }
    pub fn is_encrypted(&self) -> bool {
        self.state().metadata.mode == "encrypted"
    }
    pub fn is_locked(&self) -> bool {
        let state = self.state();
        state.metadata.mode == "encrypted" && state.master.is_none()
    }
    pub fn generation(&self) -> u64 {
        self.state().generation
    }
    pub fn ensure_generation(&self, generation: u64) -> DesktopResult<()> {
        if self.state().generation == generation {
            Ok(())
        } else {
            Err(error("PROFILE_LOCKED"))
        }
    }
    pub fn lock(&self) {
        let mut state = self.state();
        state.generation = state.generation.wrapping_add(1);
        state.master = None;
        state.mailbox = None;
    }
    pub fn master_key_snapshot(&self) -> DesktopResult<KeySnapshot> {
        let state = self.state();
        if state.metadata.mode != "encrypted" {
            return Err(error("UNSUPPORTED_CRYPTO_MODE"));
        }
        Ok(KeySnapshot {
            key: state
                .master
                .as_ref()
                .ok_or_else(|| error("PROFILE_LOCKED"))?
                .clone(),
            generation: state.generation,
        })
    }
    pub fn export_master_key(&self) -> DesktopResult<Zeroizing<[u8; 32]>> {
        Ok(self.master_key_snapshot()?.key)
    }
    pub async fn unlock(&self, secret: UnlockSecret<'_>) -> UnlockOutcome {
        let result = if !self.is_encrypted() {
            Ok(())
        } else {
            match secret {
                UnlockSecret::Passphrase(value) => {
                    self.unlock_secret("passphrase", value, "WRONG_PASSPHRASE", None)
                        .await
                }
                UnlockSecret::RecoveryKey(value) => {
                    let normalized = Zeroizing::new(normalize_recovery_key(value));
                    self.unlock_secret("recovery", &normalized, "WRONG_RECOVERY_KEY", Some(value))
                        .await
                }
                UnlockSecret::Windows => self.unlock_windows().await,
            }
        };
        match result {
            Ok(()) => UnlockOutcome::Success {
                success: true,
                mode: self.mode(),
                key_version: self.key_version(),
            },
            Err(error) => UnlockOutcome::Failure {
                success: false,
                error: error.code.into(),
            },
        }
    }
    pub async fn unlock_with_passphrase(&self, passphrase: &str) -> UnlockOutcome {
        self.unlock(UnlockSecret::Passphrase(passphrase)).await
    }
    pub async fn unlock_with_recovery_key(&self, key: &str) -> UnlockOutcome {
        self.unlock(UnlockSecret::RecoveryKey(key)).await
    }
    async fn unlock_secret(
        &self,
        kind: &str,
        secret: &str,
        wrong_error: &'static str,
        legacy_secret: Option<&str>,
    ) -> DesktopResult<()> {
        let (metadata, generation) = {
            let mut state = self.state();
            state.generation = state.generation.wrapping_add(1);
            (state.metadata.clone(), state.generation)
        };
        let slot = metadata
            .wrapping_slots
            .iter()
            .find(|slot| slot.kind == kind)
            .ok_or_else(|| error(wrong_error))?;
        if trim_js(secret).is_empty() {
            return Err(error(wrong_error));
        }
        let mut result = unwrap_passphrase_slot(&metadata, slot, secret).await;
        self.ensure_generation(generation)?;
        if let Some(legacy) = legacy_secret.filter(|legacy| *legacy != secret)
            && result.is_err()
        {
            result = unwrap_passphrase_slot(&metadata, slot, legacy).await;
            self.ensure_generation(generation)?;
        }
        let key = result.map_err(|e| {
            if e.code == "WRONG_PASSPHRASE" {
                error(wrong_error)
            } else {
                e
            }
        })?;
        self.install_unlocked_key(key, generation)
    }
    async fn unlock_windows(&self) -> DesktopResult<()> {
        let (metadata, key_store, generation) = {
            let mut state = self.state();
            state.generation = state.generation.wrapping_add(1);
            (
                state.metadata.clone(),
                state.key_store.clone(),
                state.generation,
            )
        };
        if !key_store.available() {
            return Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"));
        }
        let slot = metadata
            .wrapping_slots
            .iter()
            .find(|s| s.kind == "windows-dpapi")
            .ok_or_else(|| error("WINDOWS_KEY_STORE_UNAVAILABLE"))?;
        let wrapped = Zeroizing::new(
            decode_base64_url(&slot.wrapped_key).ok_or_else(|| error("CORRUPT_WRAPPING_SLOT"))?,
        );
        let key = Zeroizing::new(
            key_store
                .unprotect(
                    &wrapping_purpose(&metadata.profile_id, &slot.id, &slot.kind),
                    &wrapped,
                )
                .await
                .map_err(map_key_store_error)?,
        );
        self.install_unlocked_key(key_array(&key)?, generation)
    }
    fn install_unlocked_key(&self, key: Zeroizing<[u8; 32]>, generation: u64) -> DesktopResult<()> {
        let mut state = self.state();
        if state.generation != generation {
            return Err(error("PROFILE_LOCKED"));
        }
        state.master = Some(key);
        Ok(())
    }
    pub async fn prepare_passphrase_rotation(
        &self,
        current: &str,
        replacement: &str,
    ) -> DesktopResult<CryptoProfileMetadata> {
        if passphrase_issue(replacement).is_some() {
            return Err(error("PASSPHRASE_INVALID"));
        }
        let snapshot = self.master_key_snapshot()?;
        let metadata = self.metadata();
        let slot = metadata
            .wrapping_slots
            .iter()
            .find(|s| s.kind == "passphrase")
            .ok_or_else(|| error("CORRUPT_WRAPPING_SLOT"))?;
        let current = unwrap_passphrase_slot(&metadata, slot, current).await?;
        if !constant_time_equal(&*current, &*snapshot.key) {
            return Err(error("WRONG_PASSPHRASE"));
        }
        self.prepare_replacement(metadata, snapshot, replacement)
            .await
    }
    pub async fn prepare_passphrase_reset(
        &self,
        recovery: &str,
        replacement: &str,
    ) -> DesktopResult<CryptoProfileMetadata> {
        if passphrase_issue(replacement).is_some() {
            return Err(error("PASSPHRASE_INVALID"));
        }
        let result = self.unlock_with_recovery_key(recovery).await;
        if let Some(code) = result.error_code() {
            return Err(error(match code {
                "WRONG_RECOVERY_KEY" => "WRONG_RECOVERY_KEY",
                "PROFILE_LOCKED" => "PROFILE_LOCKED",
                "WINDOWS_KEY_STORE_UNAVAILABLE" => "WINDOWS_KEY_STORE_UNAVAILABLE",
                _ => "CORRUPT_WRAPPING_SLOT",
            }));
        }
        self.prepare_replacement(self.metadata(), self.master_key_snapshot()?, replacement)
            .await
    }
    async fn prepare_replacement(
        &self,
        mut metadata: CryptoProfileMetadata,
        snapshot: KeySnapshot,
        replacement: &str,
    ) -> DesktopResult<CryptoProfileMetadata> {
        let slot = create_passphrase_slot(
            &metadata.profile_id,
            "passphrase",
            replacement,
            &snapshot.key,
            &metadata.kdf,
            &*self.entropy,
        )
        .await?;
        self.ensure_generation(snapshot.generation)?;
        for existing in &mut metadata.wrapping_slots {
            if existing.kind == "passphrase" {
                *existing = slot.clone();
            }
        }
        Ok(metadata)
    }
    pub fn install_rotated_metadata(&self, candidate: CryptoProfileMetadata) -> DesktopResult<()> {
        validate_metadata(&candidate)?;
        let mut state = self.state();
        let current = &state.metadata;
        if current.mode != "encrypted"
            || candidate.mode != "encrypted"
            || candidate.profile_id != current.profile_id
            || candidate.key_version != current.key_version
            || candidate.kdf != current.kdf
            || candidate.mailbox_key != current.mailbox_key
        {
            return Err(error("PROFILE_MISMATCH"));
        }
        state.metadata = candidate;
        Ok(())
    }
    pub fn install_encryption(&self, candidate: &ProfileCrypto) -> DesktopResult<()> {
        if std::ptr::eq(self, candidate) {
            return Err(error("PROFILE_MISMATCH"));
        }
        let (metadata, key_store, master, mailbox) = {
            let state = candidate.state();
            (
                state.metadata.clone(),
                state.key_store.clone(),
                state.master.clone(),
                state.mailbox.clone(),
            )
        };
        let mut state = self.state();
        if state.metadata.mode != "plain"
            || metadata.mode != "encrypted"
            || metadata.profile_id != state.metadata.profile_id
        {
            return Err(error("PROFILE_MISMATCH"));
        }
        if master.is_none() {
            return Err(error("PROFILE_LOCKED"));
        }
        state.generation = state.generation.wrapping_add(1);
        state.metadata = metadata;
        state.key_store = key_store;
        state.master = master;
        state.mailbox = mailbox;
        Ok(())
    }
    pub async fn encode_record<T: Serialize>(
        &self,
        record: SensitiveRecord<T>,
    ) -> DesktopResult<Vec<u8>> {
        let metadata = self.metadata();
        if metadata.mode == "plain" {
            return encode_repository_envelope(&RepositoryEnvelope::Plain {
                schema_version: 1,
                authentication: RecordAuthentication {
                    profile_id: metadata.profile_id,
                    record_type: record.record_type,
                    record_id: record.record_id,
                    object_revision: record.object_revision,
                },
                body: serde_json::to_value(record.body)?,
            });
        }
        let snapshot = self.master_key_snapshot()?;
        let envelope = self.encrypt_record(&snapshot.key, &metadata, &record)?;
        tokio::task::yield_now().await;
        self.ensure_generation(snapshot.generation)?;
        encode_repository_envelope(&envelope)
    }
    pub async fn decode_record<T: DeserializeOwned>(
        &self,
        bytes: &[u8],
        expected: &RecordExpectation,
    ) -> DesktopResult<SensitiveRecord<T>> {
        let metadata = self.metadata();
        let encrypted = metadata.mode == "encrypted";
        let envelope = parse_repository_envelope(
            bytes,
            &if encrypted {
                encrypted_expectation(expected)
            } else {
                expected.clone()
            },
        )?;
        match envelope {
            RepositoryEnvelope::Plain {
                authentication: a,
                body,
                ..
            } => {
                if encrypted {
                    return Err(error("UNSUPPORTED_CRYPTO_MODE"));
                }
                if a.profile_id != metadata.profile_id {
                    return Err(error("PROFILE_MISMATCH"));
                }
                Ok(SensitiveRecord {
                    record_type: a.record_type,
                    record_id: a.record_id,
                    object_revision: a.object_revision,
                    body: serde_json::from_value(body)?,
                })
            }
            envelope @ RepositoryEnvelope::Encrypted { .. } => {
                if !encrypted {
                    return Err(error("UNSUPPORTED_CRYPTO_MODE"));
                }
                let snapshot = self.master_key_snapshot()?;
                let plaintext = self.decrypt_record(&snapshot.key, &metadata, &envelope)?;
                tokio::task::yield_now().await;
                self.ensure_generation(snapshot.generation)?;
                let RepositoryEnvelope::Encrypted { aad, .. } = &envelope else {
                    unreachable!()
                };
                let result = decode_inner(&plaintext, aad, expected.record_id.as_deref())?;
                self.ensure_generation(snapshot.generation)?;
                Ok(result)
            }
        }
    }
    fn encrypt_record<T: Serialize>(
        &self,
        key: &[u8; 32],
        metadata: &CryptoProfileMetadata,
        record: &SensitiveRecord<T>,
    ) -> DesktopResult<RepositoryEnvelope> {
        let nonce = random_array::<12>(&*self.entropy)?;
        let aad = create_repository_aad(
            &metadata.profile_id,
            record.record_type,
            &repository_envelope_record_id(record.record_type, &record.record_id),
            &record.object_revision,
            metadata.key_version,
        );
        let plaintext = Zeroizing::new(json::bytes(&serde_json::to_value(record)?));
        let ciphertext = encrypt(key, &*nonce, &plaintext, &serialize_repository_aad(&aad)?)?;
        Ok(RepositoryEnvelope::Encrypted {
            schema_version: 1,
            key_version: metadata.key_version,
            nonce: encode_base64_url(&*nonce),
            ciphertext: encode_base64_url(&ciphertext),
            aad,
        })
    }
    fn decrypt_record(
        &self,
        key: &[u8; 32],
        metadata: &CryptoProfileMetadata,
        envelope: &RepositoryEnvelope,
    ) -> DesktopResult<Zeroizing<Vec<u8>>> {
        let RepositoryEnvelope::Encrypted {
            key_version,
            nonce,
            ciphertext,
            aad,
            ..
        } = envelope
        else {
            return Err(authentication_failed());
        };
        if aad.profile_id != metadata.profile_id {
            return Err(error("PROFILE_MISMATCH"));
        }
        if *key_version != metadata.key_version {
            return Err(error("WRONG_KEY_VERSION"));
        }
        decrypt(
            key,
            &decode_base64_url(nonce).ok_or_else(authentication_failed)?,
            &decode_base64_url(ciphertext).ok_or_else(authentication_failed)?,
            &serialize_repository_aad(aad)?,
        )
    }
    async fn mailbox_key(&self) -> DesktopResult<KeySnapshot> {
        let (metadata, key_store, generation) = {
            let state = self.state();
            if state.metadata.mode != "encrypted" {
                return Err(error("UNSUPPORTED_CRYPTO_MODE"));
            }
            if let Some(key) = &state.mailbox {
                return Ok(KeySnapshot {
                    key: key.clone(),
                    generation: state.generation,
                });
            }
            (
                state.metadata.clone(),
                state.key_store.clone(),
                state.generation,
            )
        };
        let mailbox = metadata
            .mailbox_key
            .ok_or_else(|| error("WINDOWS_KEY_STORE_UNAVAILABLE"))?;
        if !key_store.available() {
            return Err(error("WINDOWS_KEY_STORE_UNAVAILABLE"));
        }
        let wrapped = Zeroizing::new(
            decode_base64_url(&mailbox.wrapped_key)
                .ok_or_else(|| error("CORRUPT_WRAPPING_SLOT"))?,
        );
        let key = Zeroizing::new(
            key_store
                .unprotect(
                    &wrapping_purpose(&metadata.profile_id, &mailbox.id, "mailbox"),
                    &wrapped,
                )
                .await
                .map_err(map_key_store_error)?,
        );
        let key = key_array(&key)?;
        let mut state = self.state();
        if state.generation != generation {
            return Err(error("PROFILE_LOCKED"));
        }
        state.mailbox = Some(key.clone());
        Ok(KeySnapshot { key, generation })
    }
    pub async fn encode_mailbox<T: Serialize>(
        &self,
        record_type: MailboxRecordType,
        record_id: &str,
        body: &T,
    ) -> DesktopResult<Vec<u8>> {
        let record = SensitiveRecord {
            record_type: record_type.into(),
            record_id: record_id.into(),
            object_revision: "mailbox".into(),
            body,
        };
        if !self.is_encrypted() {
            return self.encode_record(record).await;
        }
        let key = self.mailbox_key().await?;
        let envelope = self.encrypt_record(&key.key, &self.metadata(), &record)?;
        tokio::task::yield_now().await;
        self.ensure_generation(key.generation)?;
        encode_repository_envelope(&envelope)
    }
    pub async fn decode_mailbox<T: DeserializeOwned>(
        &self,
        bytes: &[u8],
        record_type: MailboxRecordType,
        record_id: Option<&str>,
    ) -> DesktopResult<T> {
        let expected = RecordExpectation {
            profile_id: Some(self.profile_id()),
            record_type: Some(record_type.into()),
            record_id: record_id.map(str::to_owned),
            ..Default::default()
        };
        if !self.is_encrypted() {
            return Ok(self.decode_record::<T>(bytes, &expected).await?.body);
        }
        let envelope = parse_repository_envelope(bytes, &encrypted_expectation(&expected))?;
        let key = self.mailbox_key().await?;
        let plaintext = self.decrypt_record(&key.key, &self.metadata(), &envelope)?;
        tokio::task::yield_now().await;
        self.ensure_generation(key.generation)?;
        let RepositoryEnvelope::Encrypted { aad, .. } = &envelope else {
            return Err(authentication_failed());
        };
        let result = decode_inner::<T>(&plaintext, aad, record_id)?.body;
        self.ensure_generation(key.generation)?;
        Ok(result)
    }
    pub async fn mailbox_sealing_public_key(&self) -> DesktopResult<[u8; 32]> {
        let key = self.mailbox_key().await?;
        let result = mailbox_seal::derive_mailbox_sealing_keys(&key.key)?.public_key;
        self.ensure_generation(key.generation)?;
        Ok(result)
    }
    pub async fn open_sealed_mailbox(&self, bytes: &[u8]) -> DesktopResult<Value> {
        let key = self.mailbox_key().await?;
        let keys = mailbox_seal::derive_mailbox_sealing_keys(&key.key)?;
        let plaintext = mailbox_seal::open_mailbox_record(&self.profile_id(), &keys, bytes)?;
        tokio::task::yield_now().await;
        self.ensure_generation(key.generation)?;
        let result = json::parse(&plaintext).map_err(|_| authentication_failed())?;
        #[cfg(test)]
        if self
            .lock_after_sealed_parse
            .swap(false, std::sync::atomic::Ordering::Relaxed)
        {
            self.lock();
        }
        self.ensure_generation(key.generation)?;
        Ok(result)
    }
    pub async fn encrypt_sync_body(
        &self,
        kind: SyncOperationKind,
        target_id: &str,
        body: &Value,
    ) -> DesktopResult<SyncEnvelope> {
        let key = self.master_key_snapshot()?;
        let metadata = self.metadata();
        let nonce = random_array::<12>(&*self.entropy)?;
        let result = sync_body::encrypt_sync_body(
            &key.key,
            &metadata.profile_id,
            metadata.key_version,
            kind,
            target_id,
            body,
            &nonce,
        )?;
        tokio::task::yield_now().await;
        self.ensure_generation(key.generation)?;
        Ok(result)
    }
    pub async fn decrypt_sync_body(&self, operation: &SyncOperation) -> DesktopResult<Value> {
        let key = self.master_key_snapshot()?;
        let metadata = self.metadata();
        let result = sync_body::decrypt_sync_body(
            &key.key,
            &metadata.profile_id,
            metadata.key_version,
            operation,
        )?;
        tokio::task::yield_now().await;
        self.ensure_generation(key.generation)?;
        Ok(result)
    }
    pub async fn clip_id(&self, clip_type: ClipboardType, content: &str) -> DesktopResult<String> {
        if !self.is_encrypted() {
            return clip_id::clip_id_for(clip_id::PLAIN_CLIP_ID_KEY, clip_type, content);
        }
        let snapshot = self.master_key_snapshot()?;
        let key = clip_id::derive_clip_id_key(&*snapshot.key)?;
        let id = clip_id::clip_id_for(&*key, clip_type, content)?;
        tokio::task::yield_now().await;
        self.ensure_generation(snapshot.generation)?;
        Ok(id)
    }
}

fn parse_profile_id(profile_id: &str) -> DesktopResult<String> {
    let profile_id = trim_js(profile_id);
    if profile_id.is_empty() {
        Err(error("INVALID_PROFILE"))
    } else {
        Ok(profile_id.into())
    }
}
fn validate_metadata(metadata: &CryptoProfileMetadata) -> DesktopResult<()> {
    if ![metadata.key_version, metadata.kdf.iterations]
        .into_iter()
        .all(|value| value == 0.0 || is_positive_integer(value))
    {
        return Err(error("INVALID_PROFILE"));
    }
    if metadata.schema_version != 1
        || trim_js(&metadata.profile_id).is_empty()
        || !["plain", "encrypted"].contains(&metadata.mode.as_str())
        || metadata.kdf.name != "PBKDF2-SHA-256"
    {
        return Err(error("INVALID_PROFILE"));
    }
    if metadata.mode == "encrypted"
        && (!is_positive_integer(metadata.key_version)
            || !is_positive_integer(metadata.kdf.iterations)
            || decode_base64_url(&metadata.kdf.salt).is_none_or(|v| v.is_empty()))
    {
        return Err(error("INVALID_PROFILE"));
    }
    if metadata.wrapping_slots.iter().any(|s| {
        trim_js(&s.id).is_empty()
            || !["passphrase", "recovery", "windows-dpapi"].contains(&s.kind.as_str())
            || trim_js(&s.wrapped_key).is_empty()
    }) {
        return Err(error("INVALID_PROFILE"));
    }
    Ok(())
}
pub fn wrapping_purpose(profile_id: &str, id: &str, kind: &str) -> String {
    format!("clipboard-manager/profile/{profile_id}/key/{kind}/{id}")
}
fn opaque_id(entropy: &dyn CryptoEntropy) -> DesktopResult<String> {
    Ok(encode_base64_url(&*random_array::<16>(entropy)?))
}
async fn derive_passphrase_key(
    secret: &str,
    kdf: &CryptoKdf,
) -> DesktopResult<Zeroizing<[u8; 32]>> {
    let salt = Zeroizing::new(
        decode_base64_url(&kdf.salt)
            .filter(|v| !v.is_empty())
            .ok_or_else(|| error("CORRUPT_WRAPPING_SLOT"))?,
    );
    if kdf.name != "PBKDF2-SHA-256" || !is_safe_positive_integer(kdf.iterations) {
        return Err(error("CORRUPT_WRAPPING_SLOT"));
    }
    // Node's PBKDF2 uses an OpenSSL signed int, even though persisted metadata
    // accepts every positive integer-valued JS Number. Narrow only at invocation.
    if kdf.iterations > f64::from(i32::MAX) {
        return Err(error("ERR_OUT_OF_RANGE"));
    }
    let secret = Zeroizing::new(json::utf8_lossy(secret));
    let iterations = kdf.iterations as u32;
    tokio::task::spawn_blocking(move || {
        let mut key = Zeroizing::new([0; 32]);
        pbkdf2::pbkdf2_hmac::<Sha256>(secret.as_bytes(), &salt, iterations, key.as_mut());
        key
    })
    .await
    .map_err(|_| error("CRYPTO_JOB_FAILED"))
}
async fn create_passphrase_slot(
    profile: &str,
    kind: &str,
    secret: &str,
    master: &[u8; 32],
    kdf: &CryptoKdf,
    entropy: &dyn CryptoEntropy,
) -> DesktopResult<WrappingSlot> {
    let id = opaque_id(entropy)?;
    let derived = derive_passphrase_key(secret, kdf).await?;
    let nonce = random_array::<12>(entropy)?;
    let purpose = Zeroizing::new(json::utf8_lossy(&wrapping_purpose(profile, &id, kind)));
    let ciphertext = encrypt(&*derived, &*nonce, master, purpose.as_bytes())?;
    let mut wrapped = Zeroizing::new(Vec::with_capacity(60));
    wrapped.extend_from_slice(&*nonce);
    wrapped.extend_from_slice(&ciphertext);
    Ok(WrappingSlot {
        id,
        kind: kind.into(),
        wrapped_key: encode_base64_url(&wrapped),
    })
}
async fn unwrap_passphrase_slot(
    metadata: &CryptoProfileMetadata,
    slot: &WrappingSlot,
    secret: &str,
) -> DesktopResult<Zeroizing<[u8; 32]>> {
    let wrapped = Zeroizing::new(
        decode_base64_url(&slot.wrapped_key)
            .filter(|v| v.len() >= 28)
            .ok_or_else(|| error("CORRUPT_WRAPPING_SLOT"))?,
    );
    let key = derive_passphrase_key(secret, &metadata.kdf)
        .await
        .map_err(|e| {
            if e.code == "ERR_OUT_OF_RANGE" {
                error("WRONG_PASSPHRASE")
            } else {
                e
            }
        })?;
    let purpose = Zeroizing::new(json::utf8_lossy(&wrapping_purpose(
        &metadata.profile_id,
        &slot.id,
        &slot.kind,
    )));
    let plaintext = decrypt(&*key, &wrapped[..12], &wrapped[12..], purpose.as_bytes())
        .map_err(|_| error("WRONG_PASSPHRASE"))?;
    key_array(&plaintext)
}
fn key_array(bytes: &[u8]) -> DesktopResult<Zeroizing<[u8; 32]>> {
    Ok(Zeroizing::new(
        bytes
            .try_into()
            .map_err(|_| error("CORRUPT_WRAPPING_SLOT"))?,
    ))
}
fn map_key_store_error(e: desktop_contracts::DesktopError) -> desktop_contracts::DesktopError {
    error(if e.code == "WINDOWS_KEY_STORE_UNAVAILABLE" {
        "WINDOWS_KEY_STORE_UNAVAILABLE"
    } else {
        "CORRUPT_WRAPPING_SLOT"
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_lock_after_sealed_mailbox_parsing_invalidates_the_result() {
        let metadata = json::parse(include_bytes!(
            "../../../fixtures/sealed-mailbox/metadata.json"
        ))
        .unwrap();
        let profile = ProfileCrypto::load(
            serde_json::from_value(metadata).unwrap(),
            Arc::new(UnavailableKeyStore),
            Arc::new(OsEntropy),
        )
        .unwrap();
        profile.state().mailbox = Some(Zeroizing::new([2; 32]));
        profile
            .lock_after_sealed_parse
            .store(true, std::sync::atomic::Ordering::Relaxed);
        let result = profile
            .open_sealed_mailbox(include_bytes!(
                "../../../fixtures/sealed-mailbox/operation.sealed"
            ))
            .await;
        assert_eq!(result.unwrap_err().code, "PROFILE_LOCKED");
    }
}
