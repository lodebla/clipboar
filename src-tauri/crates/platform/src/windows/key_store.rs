//! Electron/Chromium Windows SafeStorage compatibility, not a raw DPAPI blob.
//!
//! `Local State` belongs to the legacy Electron user-data directory, never the
//! Tauri webview session directory. Existing profiles are read-only here: losing
//! their OSCrypt key must not silently orphan mailbox, identity or profile keys.

use aes_gcm::{
    Aes256Gcm,
    aead::{AeadInPlace, KeyInit},
};
use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use clipboard_manager_host::{json, mailbox, protocol::decode_node_base64};
use desktop_contracts::{
    DesktopError, DesktopResult,
    ports::{CryptoEntropy, KeyStore},
};
use serde_json::{Map, Value};
use std::{
    fmt,
    fs::{self, OpenOptions},
    io::{self, Write},
    path::Path,
    sync::Arc,
};
use zeroize::{Zeroize, Zeroizing};

const LOCAL_STATE: &str = "Local State";
const DPAPI_PREFIX: &[u8] = b"DPAPI";
const SAFE_STORAGE_PREFIX: &[u8] = b"v10";
const KEY_BYTES: usize = 32;
const NONCE_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
const HEADER_BYTES: usize = SAFE_STORAGE_PREFIX.len() + NONCE_BYTES;

/// CurrentUser DPAPI, with no optional entropy or UI. Only the 32-byte OSCrypt
/// AES key is passed to this port; the complete SafeStorage v10 blob never is.
///
/// Production constructors always select the native Windows adapter. Injection
/// is an explicitly named fixture seam, not a non-Windows production fallback.
pub trait Dpapi: Send + Sync {
    fn available(&self) -> bool;
    fn protect(&self, plaintext: &[u8]) -> DesktopResult<Vec<u8>>;
    fn unprotect(&self, ciphertext: &[u8]) -> DesktopResult<Vec<u8>>;
}

/// Reads and writes the same `v10 || nonce || ciphertext || tag` bytes as
/// Electron SafeStorage. The authenticated plaintext is compact native-host
/// JSON `{v:1,purpose,key:<standard padded base64>}`; GCM AAD is empty.
///
/// Opening eagerly validates the legacy OSCrypt key. All operations on an
/// existing valid key leave Local State byte-for-byte unchanged. Only the
/// explicitly new-profile constructor may add a missing key, and even it never
/// replaces a present but corrupt/unreadable key.
pub struct LegacySafeStorageKeyStore {
    key: Zeroizing<[u8; KEY_BYTES]>,
    dpapi: Arc<dyn Dpapi>,
    entropy: Arc<dyn CryptoEntropy>,
}

impl fmt::Debug for LegacySafeStorageKeyStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LegacySafeStorageKeyStore")
            .field("available", &self.available())
            .finish_non_exhaustive()
    }
}

impl LegacySafeStorageKeyStore {
    /// Open Electron's existing user-data directory without creating directories,
    /// Local State, or a replacement key. Other production platforms fail closed
    /// before accessing the supplied path.
    pub fn open(existing_user_data: &Path) -> DesktopResult<Self> {
        #[cfg(windows)]
        {
            Self::from_profile(
                existing_user_data,
                false,
                Arc::new(WindowsDpapi),
                Arc::new(OsEntropy),
            )
        }
        #[cfg(not(windows))]
        {
            let _ = existing_user_data;
            Err(unavailable())
        }
    }

    /// The caller must know this is a new profile with no secrets depending on a
    /// missing OSCrypt key. Preserve existing Local State fields and reuse any
    /// valid existing key; never replace corrupt key material. Initialization is
    /// serialized across threads/processes using the host's private file lock.
    pub fn create_for_new_profile(user_data: &Path) -> DesktopResult<Self> {
        #[cfg(windows)]
        {
            Self::from_profile(user_data, true, Arc::new(WindowsDpapi), Arc::new(OsEntropy))
        }
        #[cfg(not(windows))]
        {
            let _ = user_data;
            Err(unavailable())
        }
    }

    /// Synthetic-fixture entry point only. Never select this constructor from
    /// production platform detection or accept a renderer-supplied DPAPI port.
    #[doc(hidden)]
    pub fn open_for_fixture(
        user_data: &Path,
        dpapi: Arc<dyn Dpapi>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<Self> {
        Self::from_profile(user_data, false, dpapi, entropy)
    }

    /// Synthetic-fixture equivalent of explicit new-profile creation. The port
    /// and entropy are supplied by Rust fixtures, not by production callers.
    #[doc(hidden)]
    pub fn create_for_new_profile_for_fixture(
        user_data: &Path,
        dpapi: Arc<dyn Dpapi>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<Self> {
        Self::from_profile(user_data, true, dpapi, entropy)
    }

    fn from_profile(
        user_data: &Path,
        create: bool,
        dpapi: Arc<dyn Dpapi>,
        entropy: Arc<dyn CryptoEntropy>,
    ) -> DesktopResult<Self> {
        if !dpapi.available() {
            return Err(unavailable());
        }
        let key = if create {
            // Reuse the existing host's cross-process lock implementation (and
            // stale-owner handling), rather than a process-local Mutex or a
            // racy read/rename/re-read which can overwrite a winning key.
            mailbox::with_admission_lock(user_data, || {
                Ok(load_key(user_data, true, &*dpapi, &*entropy))
            })
            .map_err(|_| unavailable())??
        } else {
            load_key(user_data, false, &*dpapi, &*entropy)?
        };
        Ok(Self {
            key,
            dpapi,
            entropy,
        })
    }
}

#[async_trait]
impl KeyStore for LegacySafeStorageKeyStore {
    fn available(&self) -> bool {
        self.dpapi.available()
    }

    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        if !self.available() {
            return Err(unavailable());
        }
        let mut nonce = [0; NONCE_BYTES];
        self.entropy
            .fill_bytes(&mut nonce)
            .map_err(|_| unavailable())?;
        let cipher = Aes256Gcm::new_from_slice(&self.key[..]).map_err(|_| unavailable())?;
        let mut payload = serde_json::json!({
            "v": 1,
            "purpose": purpose,
            "key": STANDARD.encode(plaintext),
        });
        // Encrypt in-place in the output allocation. On failure the partially
        // prepared plaintext is wiped rather than escaping in an error.
        let mut output = Zeroizing::new(Vec::with_capacity(
            HEADER_BYTES + TAG_BYTES + plaintext.len().saturating_mul(2) + purpose.len() + 64,
        ));
        output.extend_from_slice(SAFE_STORAGE_PREFIX);
        output.extend_from_slice(&nonce);
        json::append(&payload, &mut output);
        wipe_payload_key(&mut payload);
        let tag = cipher
            .encrypt_in_place_detached((&nonce).into(), &[], &mut output[HEADER_BYTES..])
            .map_err(|_| unavailable())?;
        output.extend_from_slice(&tag);
        Ok(std::mem::take(&mut *output))
    }

    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>> {
        if !self.available() {
            return Err(unavailable());
        }
        if !blob.starts_with(SAFE_STORAGE_PREFIX) || blob.len() < HEADER_BYTES + TAG_BYTES {
            return Err(corrupt());
        }
        let tag_start = blob.len() - TAG_BYTES;
        let mut plaintext = Zeroizing::new(blob[HEADER_BYTES..tag_start].to_vec());
        let cipher = Aes256Gcm::new_from_slice(&self.key[..]).map_err(|_| corrupt())?;
        let nonce = (&blob[SAFE_STORAGE_PREFIX.len()..HEADER_BYTES]).into();
        let tag = (&blob[tag_start..]).into();
        cipher
            .decrypt_in_place_detached(nonce, &[], &mut plaintext, tag)
            .map_err(|_| corrupt())?;
        let mut payload = json::parse(&plaintext).map_err(|_| corrupt())?;
        let result = if payload.get("v").and_then(Value::as_u64) != Some(1)
            || payload.get("purpose").and_then(Value::as_str) != Some(purpose)
        {
            Err(corrupt())
        } else {
            // SafeStorageWindowsKeyStore uses Buffer.from(key, "base64"). Its
            // reader is lenient and does not constrain the protected key length;
            // reuse the host's Node decoder instead of inventing stricter rules.
            payload
                .get("key")
                .and_then(Value::as_str)
                .map(decode_node_base64)
                .ok_or_else(corrupt)
        };
        wipe_payload_key(&mut payload);
        result
    }
}

fn load_key(
    user_data: &Path,
    create: bool,
    dpapi: &dyn Dpapi,
    entropy: &dyn CryptoEntropy,
) -> DesktopResult<Zeroizing<[u8; KEY_BYTES]>> {
    let path = user_data.join(LOCAL_STATE);
    let mut state = match fs::read(&path) {
        Ok(bytes) => json::parse(&bytes).map_err(|_| corrupt())?,
        Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
            Value::Object(Map::new())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(corrupt()),
        Err(_) => return Err(unavailable()),
    };
    let root = state.as_object_mut().ok_or_else(corrupt)?;
    if let Some(os_crypt) = root.get("os_crypt") {
        let fields = os_crypt.as_object().ok_or_else(corrupt)?;
        if let Some(encoded) = fields.get("encrypted_key") {
            let encoded = encoded.as_str().ok_or_else(corrupt)?;
            // Local State is Chromium's standard padded base64 contract, not
            // Node's lenient payload-key decoder or base64url sync framing.
            let bytes = STANDARD.decode(encoded).map_err(|_| corrupt())?;
            let protected = bytes.strip_prefix(DPAPI_PREFIX).ok_or_else(corrupt)?;
            if protected.is_empty() {
                return Err(corrupt());
            }
            let unprotected = Zeroizing::new(dpapi.unprotect(protected).map_err(|_| corrupt())?);
            if unprotected.len() != KEY_BYTES {
                return Err(corrupt());
            }
            let mut key = Zeroizing::new([0; KEY_BYTES]);
            key.copy_from_slice(&unprotected);
            return Ok(key);
        }
    }
    if !create {
        return Err(corrupt());
    }

    let mut key = Zeroizing::new([0; KEY_BYTES]);
    entropy
        .fill_bytes(&mut key[..])
        .map_err(|_| unavailable())?;
    let protected = dpapi.protect(&key[..]).map_err(|_| unavailable())?;
    if protected.is_empty() {
        return Err(unavailable());
    }
    let mut wrapped = Vec::with_capacity(DPAPI_PREFIX.len() + protected.len());
    wrapped.extend_from_slice(DPAPI_PREFIX);
    wrapped.extend_from_slice(&protected);
    let os_crypt = root
        .entry("os_crypt")
        .or_insert_with(|| Value::Object(Map::new()));
    os_crypt.as_object_mut().ok_or_else(corrupt)?.insert(
        "encrypted_key".into(),
        Value::String(STANDARD.encode(wrapped)),
    );
    write_local_state(&path, &json::bytes(&state))?;
    Ok(key)
}

fn write_local_state(destination: &Path, bytes: &[u8]) -> DesktopResult<()> {
    let parent = destination.parent().ok_or_else(unavailable)?;
    let temporary = parent.join(format!(".Local State.{}.tmp", uuid::Uuid::new_v4()));
    let result: io::Result<()> = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        // On Windows inherit the legacy user-data directory's user ACL; only a
        // CurrentUser-DPAPI ciphertext (never the raw AES key) is stored here.
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        // On Windows std::fs::rename uses MoveFileExW(REPLACE_EXISTING), so
        // updating an existing Local State has no unlink/partially-written gap.
        fs::rename(&temporary, destination)?;
        sync_directory(parent)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|_| unavailable())
}

fn sync_directory(directory: &Path) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x0200_0000); // FILE_FLAG_BACKUP_SEMANTICS
    }
    match options.open(directory).and_then(|file| file.sync_all()) {
        Err(error) if unsupported_directory_sync(&error) => Ok(()),
        result => result,
    }
}

fn unsupported_directory_sync(error: &io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(error.raw_os_error(), Some(1 | 5 | 50 | 87))
    }
    #[cfg(not(windows))]
    {
        // ENOTSUP/EOPNOTSUPP and EINVAL are classified by std; EPERM is the
        // remaining Unix directory-fsync exception in the existing writer.
        matches!(
            error.kind(),
            io::ErrorKind::Unsupported | io::ErrorKind::InvalidInput
        ) || error.raw_os_error() == Some(1)
    }
}

fn wipe_payload_key(payload: &mut Value) {
    if let Some(Value::String(key)) = payload.get_mut("key") {
        key.zeroize();
    }
}

fn unavailable() -> DesktopError {
    DesktopError::new(
        "WINDOWS_KEY_STORE_UNAVAILABLE",
        "WINDOWS_KEY_STORE_UNAVAILABLE",
    )
}

fn corrupt() -> DesktopError {
    DesktopError::new("CORRUPT_WINDOWS_KEY_BLOB", "CORRUPT_WINDOWS_KEY_BLOB")
}

#[cfg(windows)]
struct WindowsDpapi;

#[cfg(windows)]
impl Dpapi for WindowsDpapi {
    fn available(&self) -> bool {
        true
    }

    fn protect(&self, plaintext: &[u8]) -> DesktopResult<Vec<u8>> {
        // native-dpapi omits CRYPTPROTECT_LOCAL_MACHINE and forbids UI. An empty
        // entropy input is essential: desktop-link.secret's entropy is unrelated.
        native_dpapi::protect(plaintext, &[]).map_err(|_| unavailable())
    }

    fn unprotect(&self, ciphertext: &[u8]) -> DesktopResult<Vec<u8>> {
        native_dpapi::unprotect(ciphertext, &[]).map_err(|_| corrupt())
    }
}

#[cfg(windows)]
struct OsEntropy;

#[cfg(windows)]
impl CryptoEntropy for OsEntropy {
    fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()> {
        use rand::RngCore;
        rand::rngs::OsRng
            .try_fill_bytes(output)
            .map_err(|_| unavailable())
    }
}
