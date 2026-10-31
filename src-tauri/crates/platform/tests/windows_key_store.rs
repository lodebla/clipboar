use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use clipboard_manager_host::json;
use desktop_contracts::{
    DesktopError, DesktopResult,
    ports::{CryptoEntropy, KeyStore},
};
use desktop_platform::windows::{Dpapi, LegacySafeStorageKeyStore};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Barrier,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
};
use tempfile::{TempDir, tempdir};

const PURPOSE: &str = "profile:slot:windows";
const FIXTURE_PURPOSE: &str = "clipboard-manager/profile/fixture/key/windows-dpapi/slot";
const MASTER: [u8; 32] = [0x42; 32];
const NONCE: [u8; 12] = [0x19; 12];
const KEY: [u8; 32] = [0x77; 32];
const SYNTHETIC_PROTECTED: &[u8] = b"synthetic-protected-os-key";

struct FixedEntropy(u8);
impl CryptoEntropy for FixedEntropy {
    fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()> {
        output.fill(self.0);
        Ok(())
    }
}

struct FailedEntropy;
impl CryptoEntropy for FailedEntropy {
    fn fill_bytes(&self, _: &mut [u8]) -> DesktopResult<()> {
        Err(secret_error())
    }
}

#[derive(Default)]
struct FixtureDpapi {
    unavailable: AtomicBool,
    fail_protect: AtomicBool,
    fail_unprotect: AtomicBool,
    protected: AtomicUsize,
    unprotected: AtomicUsize,
}
impl Dpapi for FixtureDpapi {
    fn available(&self) -> bool {
        !self.unavailable.load(Ordering::SeqCst)
    }

    fn protect(&self, value: &[u8]) -> DesktopResult<Vec<u8>> {
        if self.fail_protect.load(Ordering::SeqCst) {
            return Err(secret_error());
        }
        assert_eq!(value.len(), 32, "only the OSCrypt AES key goes to DPAPI");
        self.protected.fetch_add(1, Ordering::SeqCst);
        let mut protected = b"fixture-dpapi:".to_vec();
        protected.extend(value.iter().rev().map(|byte| byte ^ 0xa5));
        Ok(protected)
    }

    fn unprotect(&self, value: &[u8]) -> DesktopResult<Vec<u8>> {
        self.unprotected.fetch_add(1, Ordering::SeqCst);
        if self.fail_unprotect.load(Ordering::SeqCst) {
            return Err(secret_error());
        }
        if value == SYNTHETIC_PROTECTED {
            return Ok(MASTER.to_vec());
        }
        let value = value
            .strip_prefix(b"fixture-dpapi:")
            .ok_or_else(secret_error)?;
        Ok(value.iter().rev().map(|byte| byte ^ 0xa5).collect())
    }
}

fn secret_error() -> DesktopError {
    DesktopError::new(
        "UNTRUSTED_NATIVE_ERROR",
        "synthetic secret: never expose me",
    )
}

fn assert_symbolic(error: DesktopError, code: &str) {
    assert_eq!(error.code, code);
    assert_eq!(error.message, code);
    assert!(!format!("{error:?}").contains("synthetic secret"));
}

fn golden(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../fixtures/envelopes")
        .join(name)
}

fn existing_profile() -> (TempDir, Arc<FixtureDpapi>) {
    let temporary = tempdir().unwrap();
    fs::copy(
        golden("safe-storage-local-state.json"),
        temporary.path().join("Local State"),
    )
    .unwrap();
    (temporary, Arc::new(FixtureDpapi::default()))
}

fn open_fixture(directory: &Path, dpapi: Arc<FixtureDpapi>) -> LegacySafeStorageKeyStore {
    LegacySafeStorageKeyStore::open_for_fixture(directory, dpapi, Arc::new(FixedEntropy(0x19)))
        .unwrap()
}

fn create_fixture(directory: &Path, dpapi: Arc<FixtureDpapi>) -> LegacySafeStorageKeyStore {
    LegacySafeStorageKeyStore::create_for_new_profile_for_fixture(
        directory,
        dpapi,
        Arc::new(FixedEntropy(0x31)),
    )
    .unwrap()
}

fn write_local_state(directory: &Path, value: &Value) -> Vec<u8> {
    let bytes = json::bytes(value);
    fs::write(directory.join("Local State"), &bytes).unwrap();
    bytes
}

fn key_entry(key: &[u8]) -> String {
    let dpapi = FixtureDpapi::default();
    let mut bytes = b"DPAPI".to_vec();
    bytes.extend(dpapi.protect(key).unwrap());
    STANDARD.encode(bytes)
}

fn seal_json(plaintext: &[u8], master: &[u8; 32]) -> Vec<u8> {
    let cipher = Aes256Gcm::new_from_slice(master).unwrap();
    let nonce = (&NONCE).into();
    let ciphertext = cipher.encrypt(nonce, plaintext).unwrap();
    let mut blob = b"v10".to_vec();
    blob.extend(NONCE);
    blob.extend(ciphertext);
    blob
}

// ports TS: "round-trips a key for the same purpose"
#[tokio::test]
async fn round_trips_a_key_for_the_same_purpose() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi);
    let key: Vec<u8> = (0..32).collect();
    let blob = store.protect(PURPOSE, &key).await.unwrap();
    assert!(!blob.windows(key.len()).any(|bytes| bytes == key));
    assert_eq!(store.unprotect(PURPOSE, &blob).await.unwrap(), key);
}

// ports TS: "rejects a blob unwrapped for a different purpose"
#[tokio::test]
async fn rejects_a_blob_unwrapped_for_a_different_purpose() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi);
    let blob = store.protect(PURPOSE, &KEY).await.unwrap();
    assert_symbolic(
        store.unprotect("profile:mailbox", &blob).await.unwrap_err(),
        "CORRUPT_WINDOWS_KEY_BLOB",
    );
}

// ports TS: "fails closed when DPAPI encryption is unavailable"
#[tokio::test]
async fn fails_closed_when_dpapi_encryption_is_unavailable() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi.clone());
    dpapi.unavailable.store(true, Ordering::SeqCst);
    assert!(!store.available());
    assert_symbolic(
        store.protect("p", &KEY).await.unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
    assert_symbolic(
        store.unprotect("p", b"v10").await.unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
    assert_symbolic(
        LegacySafeStorageKeyStore::open_for_fixture(
            profile.path(),
            dpapi,
            Arc::new(FixedEntropy(0)),
        )
        .unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
}

// ports TS: "uses DPAPI only on Windows"
#[cfg(not(windows))]
#[test]
fn uses_dpapi_only_on_windows() {
    let temporary = tempdir().unwrap();
    let absent = temporary.path().join("must-not-be-created");
    for result in [
        LegacySafeStorageKeyStore::open(&absent),
        LegacySafeStorageKeyStore::create_for_new_profile(&absent),
    ] {
        assert_symbolic(result.unwrap_err(), "WINDOWS_KEY_STORE_UNAVAILABLE");
    }
    assert!(!absent.exists());

    let (profile, _) = existing_profile();
    let before = fs::read(profile.path().join("Local State")).unwrap();
    assert_symbolic(
        LegacySafeStorageKeyStore::open(profile.path()).unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
    assert_symbolic(
        LegacySafeStorageKeyStore::create_for_new_profile(profile.path()).unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
    assert_eq!(
        fs::read(profile.path().join("Local State")).unwrap(),
        before
    );
}

#[tokio::test]
async fn real_ts_fixture_reads_and_writes_byte_identical_v10_empty_aad() {
    // Produced by the real SafeStorageWindowsKeyStore in scripts/rust-fixtures/envelope.ts.
    // The fixture has master=0x42*32, nonce=0x19*12, value=0x77*32.
    let (profile, dpapi) = existing_profile();
    let before = fs::read(profile.path().join("Local State")).unwrap();
    let store = open_fixture(profile.path(), dpapi.clone());
    let blob = fs::read(golden("safe-storage.v10")).unwrap();
    assert_eq!(&blob[..3], b"v10");
    assert_eq!(&blob[3..15], NONCE);
    assert_eq!(store.unprotect(FIXTURE_PURPOSE, &blob).await.unwrap(), KEY);
    assert_eq!(store.protect(FIXTURE_PURPOSE, &KEY).await.unwrap(), blob);
    assert_eq!(
        fs::read(profile.path().join("Local State")).unwrap(),
        before
    );
    assert_eq!(dpapi.protected.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn writes_the_exact_native_host_json_codec_without_purpose_aad() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi);
    let purpose = "slot/雪/😀/\"/\n/\0";
    let blob = store.protect(purpose, &[0xff, 0xee]).await.unwrap();
    let cipher = Aes256Gcm::new_from_slice(&MASTER).unwrap();
    let nonce = (&blob[3..15]).into();
    let plaintext = cipher.decrypt(nonce, &blob[15..]).unwrap();
    assert_eq!(
        plaintext,
        "{\"v\":1,\"purpose\":\"slot/雪/😀/\\\"/\\n/\\u0000\",\"key\":\"/+4=\"}".as_bytes()
    );
    assert_eq!(store.unprotect(purpose, &blob).await.unwrap(), [0xff, 0xee]);
}

#[tokio::test]
async fn preserves_lossless_model_purpose_strings_and_arbitrary_key_lengths() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi);
    let purpose = json::parse(br#""slot:\ud800:\ufdd0""#).unwrap();
    let purpose = purpose.as_str().unwrap();
    for key in [&[][..], &[0x11][..], &[0x42; 67][..]] {
        let blob = store.protect(purpose, key).await.unwrap();
        assert_eq!(store.unprotect(purpose, &blob).await.unwrap(), key);
    }
}

#[tokio::test]
async fn rejects_prefix_truncation_nonce_ciphertext_and_tag_corruption() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi);
    let blob = store.protect(PURPOSE, &KEY).await.unwrap();
    for length in [0, 1, 2, 3, 14, 15, 30, blob.len() - 1] {
        assert_symbolic(
            store.unprotect(PURPOSE, &blob[..length]).await.unwrap_err(),
            "CORRUPT_WINDOWS_KEY_BLOB",
        );
    }
    for offset in [0, 2, 3, 14, 15, blob.len() - 17, blob.len() - 1] {
        let mut corrupt = blob.clone();
        corrupt[offset] ^= 1;
        assert_symbolic(
            store.unprotect(PURPOSE, &corrupt).await.unwrap_err(),
            "CORRUPT_WINDOWS_KEY_BLOB",
        );
    }
    for prefix in [b"v11", b"v20", b"DPA"] {
        let mut corrupt = blob.clone();
        corrupt[..3].copy_from_slice(prefix);
        assert!(store.unprotect(PURPOSE, &corrupt).await.is_err());
    }
    assert_symbolic(
        store
            .unprotect(PURPOSE, &seal_json(b"{}", &[0x99; 32]))
            .await
            .unwrap_err(),
        "CORRUPT_WINDOWS_KEY_BLOB",
    );
}

#[tokio::test]
async fn validates_json_version_purpose_and_key_type_without_rejecting_ts_extra_fields() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi);
    for plaintext in [
        b"not JSON".as_slice(),
        b"null",
        b"[]",
        br#"{"v":2,"purpose":"p","key":"AA=="}"#,
        br#"{"v":"1","purpose":"p","key":"AA=="}"#,
        br#"{"v":true,"purpose":"p","key":"AA=="}"#,
        br#"{"v":1,"key":"AA=="}"#,
        br#"{"v":1,"purpose":"other","key":"AA=="}"#,
        br#"{"v":1,"purpose":"p"}"#,
        br#"{"v":1,"purpose":"p","key":1}"#,
    ] {
        let blob = seal_json(plaintext, &MASTER);
        assert_symbolic(
            store.unprotect("p", &blob).await.unwrap_err(),
            "CORRUPT_WINDOWS_KEY_BLOB",
        );
    }
    for plaintext in [
        br#"{"v":1,"purpose":"p","key":"AA==","extra":true}"#.as_slice(),
        br#"{"v":1.0,"purpose":"p","key":"AA=="}"#,
        br#"{"v":2,"v":1,"purpose":"p","key":"AA=="}"#,
    ] {
        let blob = seal_json(plaintext, &MASTER);
        assert_eq!(store.unprotect("p", &blob).await.unwrap(), [0]);
    }
}

#[tokio::test]
async fn reads_payload_base64_like_node_buffer_while_writing_standard_padded_base64() {
    let (profile, dpapi) = existing_profile();
    let store = open_fixture(profile.path(), dpapi);
    for (encoded, expected) in [
        ("/+4=", vec![0xff, 0xee]),
        ("_-4", vec![0xff, 0xee]),
        (" /+4=ignored", vec![0xff, 0xee]),
        ("!@#", vec![]),
        ("", vec![]),
    ] {
        let payload = json!({"v": 1, "purpose": "p", "key": encoded});
        let blob = seal_json(&json::bytes(&payload), &MASTER);
        assert_eq!(store.unprotect("p", &blob).await.unwrap(), expected);
    }
}

#[test]
fn existing_missing_or_corrupt_local_state_is_never_created_or_replaced() {
    let temporary = tempdir().unwrap();
    let dpapi = Arc::new(FixtureDpapi::default());
    assert_symbolic(
        LegacySafeStorageKeyStore::open_for_fixture(
            temporary.path(),
            dpapi.clone(),
            Arc::new(FixedEntropy(0)),
        )
        .unwrap_err(),
        "CORRUPT_WINDOWS_KEY_BLOB",
    );
    assert!(!temporary.path().join("Local State").exists());
    assert_eq!(fs::read_dir(temporary.path()).unwrap().count(), 0);

    for bytes in [
        b"not JSON".as_slice(),
        b"null",
        b"[]",
        b"{}",
        br#"{"os_crypt":{}}"#,
        br#"{"os_crypt":null}"#,
        br#"{"os_crypt":{"encrypted_key":null}}"#,
        br#"{"os_crypt":{"encrypted_key":5}}"#,
        br#"{"os_crypt":{"encrypted_key":"not base64"}}"#,
        br#"{"os_crypt":{"encrypted_key":"RFBBUEk="}}"#,
    ] {
        fs::write(temporary.path().join("Local State"), bytes).unwrap();
        assert_symbolic(
            LegacySafeStorageKeyStore::open_for_fixture(
                temporary.path(),
                dpapi.clone(),
                Arc::new(FixedEntropy(0)),
            )
            .unwrap_err(),
            "CORRUPT_WINDOWS_KEY_BLOB",
        );
        assert_eq!(
            fs::read(temporary.path().join("Local State")).unwrap(),
            bytes
        );
    }
    assert_eq!(dpapi.protected.load(Ordering::SeqCst), 0);
    // Moved from the removed desktop-crypto unwrap test: DPAPI is only asked to
    // unprotect a key that Local State holds as a well-formed `DPAPI`-prefixed value.
    assert_eq!(dpapi.unprotected.load(Ordering::SeqCst), 0);
}

#[test]
fn corrupt_present_keys_are_not_replaced_even_for_explicit_new_profiles() {
    let temporary = tempdir().unwrap();
    let dpapi = Arc::new(FixtureDpapi::default());
    for bytes in [
        b"not JSON".as_slice(),
        b"[]",
        br#"{"os_crypt":false}"#,
        br#"{"os_crypt":{"encrypted_key":null}}"#,
        br#"{"os_crypt":{"encrypted_key":"bad!"}}"#,
        br#"{"os_crypt":{"encrypted_key":"RFBBUEk="}}"#,
    ] {
        fs::write(temporary.path().join("Local State"), bytes).unwrap();
        assert_symbolic(
            LegacySafeStorageKeyStore::create_for_new_profile_for_fixture(
                temporary.path(),
                dpapi.clone(),
                Arc::new(FixedEntropy(0x31)),
            )
            .unwrap_err(),
            "CORRUPT_WINDOWS_KEY_BLOB",
        );
        assert_eq!(
            fs::read(temporary.path().join("Local State")).unwrap(),
            bytes
        );
    }
    assert_eq!(dpapi.protected.load(Ordering::SeqCst), 0);
    assert_eq!(fs::read_dir(temporary.path()).unwrap().count(), 1);
}

#[test]
fn rejects_noncanonical_base64_wrong_dpapi_prefix_and_wrong_master_key_length() {
    let temporary = tempdir().unwrap();
    let dpapi = Arc::new(FixtureDpapi::default());
    let mut short = b"DPAPIfixture-dpapi:".to_vec();
    short.extend([0; 31]);
    let mut long = b"DPAPIfixture-dpapi:".to_vec();
    long.extend([0; 33]);
    let valid = key_entry(&MASTER);
    for encoded in [
        STANDARD.encode(b"WRONGfixture-dpapi:anything"),
        STANDARD.encode(b"DPAPIunreadable-native-blob"),
        STANDARD.encode(short),
        STANDARD.encode(long),
        STANDARD
            .encode([b"DPAPI".as_slice(), SYNTHETIC_PROTECTED].concat())
            .trim_end_matches('=')
            .to_owned(),
        format!(" {valid}"),
    ] {
        let before = write_local_state(
            temporary.path(),
            &json!({"os_crypt": {"encrypted_key": encoded}}),
        );
        assert_symbolic(
            LegacySafeStorageKeyStore::create_for_new_profile_for_fixture(
                temporary.path(),
                dpapi.clone(),
                Arc::new(FixedEntropy(0x31)),
            )
            .unwrap_err(),
            "CORRUPT_WINDOWS_KEY_BLOB",
        );
        assert_eq!(
            fs::read(temporary.path().join("Local State")).unwrap(),
            before
        );
    }
    assert_eq!(dpapi.protected.load(Ordering::SeqCst), 0);
}

#[test]
fn normalizes_dpapi_failures_and_never_exposes_native_error_text() {
    let (profile, dpapi) = existing_profile();
    dpapi.fail_unprotect.store(true, Ordering::SeqCst);
    assert_symbolic(
        LegacySafeStorageKeyStore::open_for_fixture(
            profile.path(),
            dpapi,
            Arc::new(FixedEntropy(0)),
        )
        .unwrap_err(),
        "CORRUPT_WINDOWS_KEY_BLOB",
    );

    let empty = tempdir().unwrap();
    let dpapi = Arc::new(FixtureDpapi::default());
    dpapi.fail_protect.store(true, Ordering::SeqCst);
    assert_symbolic(
        LegacySafeStorageKeyStore::create_for_new_profile_for_fixture(
            empty.path(),
            dpapi,
            Arc::new(FixedEntropy(0)),
        )
        .unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
    assert_eq!(fs::read_dir(empty.path()).unwrap().count(), 0);
}

#[tokio::test]
async fn entropy_failures_never_publish_a_key_or_emit_partial_wrapped_blobs() {
    let empty = tempdir().unwrap();
    assert_symbolic(
        LegacySafeStorageKeyStore::create_for_new_profile_for_fixture(
            empty.path(),
            Arc::new(FixtureDpapi::default()),
            Arc::new(FailedEntropy),
        )
        .unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
    assert_eq!(fs::read_dir(empty.path()).unwrap().count(), 0);
    let (profile, dpapi) = existing_profile();
    let store =
        LegacySafeStorageKeyStore::open_for_fixture(profile.path(), dpapi, Arc::new(FailedEntropy))
            .unwrap();
    assert_symbolic(
        store.protect(PURPOSE, &KEY).await.unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
}

#[tokio::test]
async fn explicitly_new_profiles_create_readable_legacy_local_state_privately() {
    let temporary = tempdir().unwrap();
    let profile = temporary.path().join("nested").join("new-profile");
    let dpapi = Arc::new(FixtureDpapi::default());
    let created = create_fixture(&profile, dpapi.clone());
    let bytes = fs::read(profile.join("Local State")).unwrap();
    let value = json::parse(&bytes).unwrap();
    let encoded = value["os_crypt"]["encrypted_key"].as_str().unwrap();
    let protected = STANDARD.decode(encoded).unwrap();
    assert!(protected.starts_with(b"DPAPI"));
    assert_eq!(STANDARD.encode(&protected), encoded);
    assert_eq!(dpapi.unprotect(&protected[5..]).unwrap(), [0x31; 32]);
    let blob = created.protect(PURPOSE, &KEY).await.unwrap();
    assert_eq!(
        open_fixture(&profile, dpapi.clone())
            .unprotect(PURPOSE, &blob)
            .await
            .unwrap(),
        KEY
    );
    assert_eq!(dpapi.protected.load(Ordering::SeqCst), 1);
    assert_eq!(fs::read_dir(&profile).unwrap().count(), 1);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(profile.join("Local State"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(&profile).unwrap().permissions().mode() & 0o777,
            0o700
        );
    }
}

#[test]
fn new_profiles_preserve_local_state_fields_and_existing_keys_byte_for_byte() {
    let temporary = tempdir().unwrap();
    let dpapi = Arc::new(FixtureDpapi::default());
    let before = json!({
        "browser": {"enabled": true},
        "os_crypt": {"audit_enabled": true},
        "after": [1, "雪"],
    });
    write_local_state(temporary.path(), &before);
    create_fixture(temporary.path(), dpapi.clone());
    let bytes = fs::read(temporary.path().join("Local State")).unwrap();
    let mut value = json::parse(&bytes).unwrap();
    assert_eq!(
        value
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["browser", "os_crypt", "after"]
    );
    assert_eq!(
        value["os_crypt"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["audit_enabled", "encrypted_key"]
    );
    value["os_crypt"]
        .as_object_mut()
        .unwrap()
        .shift_remove("encrypted_key");
    assert_eq!(value, before);
    create_fixture(temporary.path(), dpapi.clone());
    open_fixture(temporary.path(), dpapi.clone());
    assert_eq!(
        fs::read(temporary.path().join("Local State")).unwrap(),
        bytes
    );
    assert_eq!(dpapi.protected.load(Ordering::SeqCst), 1);

    let other = tempdir().unwrap();
    write_local_state(other.path(), &json!({"untouched": true}));
    create_fixture(other.path(), Arc::new(FixtureDpapi::default()));
    assert_eq!(
        json::parse(&fs::read(other.path().join("Local State")).unwrap()).unwrap()["untouched"],
        true
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn concurrent_initialization_cannot_replace_the_first_published_key() {
    let temporary = tempdir().unwrap();
    let path = temporary.path().to_path_buf();
    let dpapi = Arc::new(FixtureDpapi::default());
    let barrier = Arc::new(Barrier::new(8));
    let mut jobs = Vec::new();
    for index in 0..8 {
        let path = path.clone();
        let dpapi = dpapi.clone();
        let barrier = barrier.clone();
        jobs.push(std::thread::spawn(move || {
            barrier.wait();
            LegacySafeStorageKeyStore::create_for_new_profile_for_fixture(
                &path,
                dpapi,
                Arc::new(FixedEntropy(index)),
            )
            .unwrap()
        }));
    }
    let stores: Vec<_> = jobs.into_iter().map(|job| job.join().unwrap()).collect();
    let wrapped = stores[0].protect(PURPOSE, &KEY).await.unwrap();
    for store in stores {
        assert_eq!(store.unprotect(PURPOSE, &wrapped).await.unwrap(), KEY);
    }
    assert_eq!(dpapi.protected.load(Ordering::SeqCst), 1);
    assert_eq!(fs::read_dir(&path).unwrap().count(), 1);
}

#[test]
fn a_failed_local_state_write_leaves_no_temp_or_lock_file() {
    let temporary = tempdir().unwrap();
    struct BlockPublication(PathBuf);
    impl Dpapi for BlockPublication {
        fn available(&self) -> bool {
            true
        }
        fn protect(&self, value: &[u8]) -> DesktopResult<Vec<u8>> {
            // Force the actual rename to fail after the private temp file was
            // written, not merely an error reading Local State beforehand.
            fs::create_dir(self.0.join("Local State")).unwrap();
            FixtureDpapi::default().protect(value)
        }
        fn unprotect(&self, value: &[u8]) -> DesktopResult<Vec<u8>> {
            FixtureDpapi::default().unprotect(value)
        }
    }
    let dpapi = Arc::new(BlockPublication(temporary.path().to_path_buf()));
    assert_symbolic(
        LegacySafeStorageKeyStore::create_for_new_profile_for_fixture(
            temporary.path(),
            dpapi,
            Arc::new(FixedEntropy(0)),
        )
        .unwrap_err(),
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    );
    assert_eq!(fs::read_dir(temporary.path()).unwrap().count(), 1);
    assert!(temporary.path().join("Local State").is_dir());
}

// ports TS: "uses DPAPI only on Windows" (real CurrentUser/no-entropy adapter).
#[cfg(windows)]
#[tokio::test]
async fn windows_current_user_dpapi_persists_and_reuses_the_legacy_oscrypt_key() {
    let temporary = tempdir().unwrap();
    let created = LegacySafeStorageKeyStore::create_for_new_profile(temporary.path()).unwrap();
    assert!(created.available());
    let before = fs::read(temporary.path().join("Local State")).unwrap();
    let blob = created.protect(PURPOSE, &KEY).await.unwrap();
    let opened = LegacySafeStorageKeyStore::open(temporary.path()).unwrap();
    assert_eq!(opened.unprotect(PURPOSE, &blob).await.unwrap(), KEY);
    LegacySafeStorageKeyStore::create_for_new_profile(temporary.path()).unwrap();
    assert_eq!(
        fs::read(temporary.path().join("Local State")).unwrap(),
        before
    );
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "Requires same-user Electron fixture and a subsequent Electron reverse read"]
async fn windows_cross_reads_electron_and_emits_a_blob_for_the_old_binary() {
    let local = PathBuf::from(
        std::env::var_os("DESKTOP_SAFESTORAGE_LOCAL_STATE").expect("Local State path"),
    );
    let blob =
        PathBuf::from(std::env::var_os("DESKTOP_SAFESTORAGE_BLOB").expect("Electron v10 path"));
    let purpose = std::env::var("DESKTOP_SAFESTORAGE_PURPOSE").expect("fixture purpose");
    let store = LegacySafeStorageKeyStore::open(local.parent().unwrap()).unwrap();
    let plaintext = store
        .unprotect(&purpose, &fs::read(&blob).unwrap())
        .await
        .unwrap();
    assert_eq!(plaintext, KEY);
    fs::write(
        blob.with_extension("rust-v10"),
        store.protect(&purpose, &plaintext).await.unwrap(),
    )
    .unwrap();
}
