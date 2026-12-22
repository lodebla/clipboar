#![allow(dead_code)]
use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, Payload},
};
use async_trait::async_trait;
use desktop_contracts::{
    ports::{Clock, CryptoEntropy, HistoryStore, IdSource, KeyStore, ThumbnailGenerator},
    *,
};
use desktop_crypto::ProfileCrypto;
use desktop_store::{
    FileHistoryStore, StoreOptions, ThumbnailOptions, load_crypto_profile_metadata_from_manifest,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
};
pub const NOW: f64 = 1_700_000_000_000.0;
pub const PROFILE: &str = "synthetic-profile-🍃";
pub const PASSPHRASE: &str = "synthetic-passphrase-🔐";
pub const RECOVERY: &str = "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2-34567-89ABC-DEFGH";
pub const THUMBNAIL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
pub fn fixture(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures")
        .join(relative)
}
pub fn read_json(path: impl AsRef<Path>) -> Value {
    clipboard_manager_host::json::parse(&fs::read(path).expect("fixture bytes"))
        .expect("compatible JSON")
}
pub fn model<T: serde::Serialize>(value: T) -> serde_json::Result<Value> {
    let value = serde_json::to_value(value)?;
    Ok(
        clipboard_manager_host::json::parse(&clipboard_manager_host::json::bytes(&value))
            .expect("model serialization is valid compatible JSON"),
    )
}
pub fn copy_tree(source: &Path, target: &Path) {
    fs::create_dir_all(target).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            copy_tree(&entry.path(), &target.join(entry.file_name()));
        } else {
            assert!(kind.is_file());
            fs::copy(entry.path(), target.join(entry.file_name())).unwrap();
        }
    }
}
pub fn file_bytes(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(root: &Path, path: &Path, result: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(path).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_dir() {
                walk(root, &entry.path(), result);
            } else {
                result.insert(
                    entry.path().strip_prefix(root).unwrap().to_path_buf(),
                    fs::read(entry.path()).unwrap(),
                );
            }
        }
    }
    let mut result = BTreeMap::new();
    walk(root, root, &mut result);
    result
}
pub struct FixedClock(pub AtomicU64);
impl FixedClock {
    pub fn new(now: f64) -> Self {
        Self(AtomicU64::new(now.to_bits()))
    }
    pub fn set(&self, now: f64) {
        self.0.store(now.to_bits(), Ordering::SeqCst);
    }
}
impl Clock for FixedClock {
    fn now_ms(&self) -> f64 {
        f64::from_bits(self.0.load(Ordering::SeqCst))
    }
}
// A reopened repository needs the same globally unique ID contract as production.
pub struct Ids;
impl Ids {
    pub fn new() -> Self {
        Self
    }
}
impl IdSource for Ids {
    fn create_id(&self) -> String {
        uuid::Uuid::new_v4().to_string()
    }
}
pub struct Entropy(pub AtomicU64);
impl Entropy {
    pub fn new(start: u64) -> Self {
        Self(AtomicU64::new(start))
    }
}
impl CryptoEntropy for Entropy {
    fn fill_bytes(&self, bytes: &mut [u8]) -> DesktopResult<()> {
        bytes.fill((self.0.fetch_add(1, Ordering::SeqCst) % 255) as u8);
        Ok(())
    }
}
/// Genuine fixture AES protection, identical to TS's synthetic KeyStore seam.
pub struct FixtureKeyStore;
#[async_trait]
impl KeyStore for FixtureKeyStore {
    fn available(&self) -> bool {
        true
    }
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        let cipher = Aes256Gcm::new_from_slice(&[0x63; 32]).unwrap();
        let nonce = [0xa5; 12];
        let mut bytes = nonce.to_vec();
        bytes.extend(
            cipher
                .encrypt(
                    (&nonce).into(),
                    Payload {
                        msg: plaintext,
                        aad: purpose.as_bytes(),
                    },
                )
                .map_err(|_| {
                    DesktopError::new("CORRUPT_WINDOWS_KEY_BLOB", "fixture AES encryption failed")
                })?,
        );
        Ok(bytes)
    }
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>> {
        if blob.len() < 28 {
            return Err(DesktopError::new(
                "CORRUPT_WINDOWS_KEY_BLOB",
                "fixture AES blob is short",
            ));
        }
        let nonce: &[u8; 12] = blob[..12].try_into().unwrap();
        Aes256Gcm::new_from_slice(&[0x63; 32])
            .unwrap()
            .decrypt(
                nonce.into(),
                Payload {
                    msg: &blob[12..],
                    aad: purpose.as_bytes(),
                },
            )
            .map_err(|_| {
                DesktopError::new(
                    "CORRUPT_WINDOWS_KEY_BLOB",
                    "fixture AES authentication failed",
                )
            })
    }
}
pub struct FixtureThumbnail;
#[async_trait]
impl ThumbnailGenerator for FixtureThumbnail {
    async fn generate(
        &self,
        payload: &HistoryPayload,
        media_revision: u64,
    ) -> DesktopResult<HistoryThumbnail> {
        Ok(HistoryThumbnail {
            id: payload.id.clone(),
            data_url: THUMBNAIL.into(),
            width: 1,
            height: 1,
            format: "image/png".into(),
            byte_length: THUMBNAIL.len(),
            media_revision: media_revision as f64,
        })
    }
}
pub async fn load_crypto(root: &Path, unlock: bool) -> Arc<ProfileCrypto> {
    desktop_store::migration::recover_encryption_migration(root).unwrap();
    let value = read_json(root.join("manifest.json"));
    let metadata = load_crypto_profile_metadata_from_manifest(&value).unwrap();
    let crypto = Arc::new(
        ProfileCrypto::load(
            metadata,
            Arc::new(FixtureKeyStore),
            Arc::new(Entropy::new(170)),
        )
        .unwrap(),
    );
    if unlock && crypto.is_encrypted() {
        assert!(crypto.unlock_with_passphrase(PASSPHRASE).await.is_success());
    }
    crypto
}
pub fn options(root: &Path, crypto: Arc<ProfileCrypto>) -> StoreOptions {
    StoreOptions::new(
        root.into(),
        "rust-desktop-🍃".into(),
        crypto,
        Some(ThumbnailOptions {
            generator: Arc::new(FixtureThumbnail),
            max_width: 240,
            max_height: 160,
            max_bytes: 128 * 1024,
        }),
        Arc::new(FixedClock::new(NOW)),
        Arc::new(Ids::new()),
    )
}
pub async fn store(root: &Path) -> FileHistoryStore {
    FileHistoryStore::new(options(root, load_crypto(root, true).await)).unwrap()
}
pub fn plain_store(root: &Path) -> FileHistoryStore {
    FileHistoryStore::new(options(
        root,
        Arc::new(ProfileCrypto::create_plain(PROFILE).unwrap()),
    ))
    .unwrap()
}
pub fn item(id: &str, content: &str) -> ClipboardItem {
    serde_json::from_value(json!({"id":id,"type":"text","timestamp":NOW,"content":content,"isPinned":false,"source":"desktop"})).unwrap()
}
pub async fn assert_profile(store: &FileHistoryStore, expected: &Value) {
    store.open().await.unwrap();
    let catalog = store.get_catalog().await.unwrap();
    assert_eq!(model(&catalog).unwrap(), expected["catalog"]);
    assert_eq!(
        model(store.get_shared_settings().await.unwrap()).unwrap(),
        expected["settings"]
    );
    assert_eq!(
        model(store.get_quick_slots().await.unwrap()).unwrap(),
        expected["slots"]
    );
    assert_eq!(
        model(store.current_revision_vector().await.unwrap()).unwrap(),
        expected["snapshot"]["revisionVector"]
    );
    for payload in expected["payloads"].as_array().unwrap() {
        let id = payload["id"].as_str().unwrap();
        assert_eq!(
            model(store.get_payload(id).await.unwrap().unwrap()).unwrap(),
            *payload
        );
    }
    for thumbnail in expected["thumbnails"].as_array().unwrap() {
        let id = thumbnail["id"].as_str().unwrap();
        assert_eq!(
            model(store.get_thumbnail(id).await.unwrap().unwrap()).unwrap(),
            *thumbnail
        );
    }
    for preview in expected["previews"].as_array().unwrap() {
        assert_eq!(
            model(
                store
                    .get_link_preview(preview["id"].as_str().unwrap())
                    .await
                    .unwrap()
                    .unwrap()
            )
            .unwrap(),
            preview["preview"]
        );
    }
    assert_eq!(
        model(
            store
                .export_operations(Default::default(), None)
                .await
                .unwrap()
        )
        .unwrap(),
        expected["operations"]
    );
    for case in expected["pages"].as_array().unwrap() {
        let query = serde_json::from_value(case["query"].clone()).unwrap();
        assert_eq!(
            model(store.query_history(query).await.unwrap()).unwrap(),
            case["page"]
        );
    }
}
