use async_trait::async_trait;
use clipboard_manager_host::{endpoint::Descriptor, json, protocol};
use desktop_contracts::{DesktopError, DesktopResult, native_string};
use serde_json::{Value, json as value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
};
use zeroize::Zeroizing;

pub const NATIVE_HOST_CONFIG_ENV: &str = "CLIPBOARD_NATIVE_HOST_CONFIG_DIR";
pub const DESKTOP_ENDPOINT_FILE: &str = "desktop-endpoint.json";
pub const DESKTOP_LINK_SECRET_FILE: &str = "desktop-link.secret";
pub const MAILBOX_QUOTA_BYTES: u64 = 512 * 1024 * 1024;
pub const LINK_SECRET_ENTROPY: &[u8] = b"clipboard-manager/desktop-link/v1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EndpointPlatform {
    Windows,
    Unix,
}
impl EndpointPlatform {
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Unix
        }
    }
}

/// Node's path.resolve is lexical: never canonicalize symlinks or fold case.
pub fn resolve_path(path: &Path, cwd: &Path) -> PathBuf {
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    };
    let mut resolved = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            other => resolved.push(other.as_os_str()),
        }
    }
    resolved
}

pub fn native_host_config_dir(
    platform: EndpointPlatform,
    env: &HashMap<String, String>,
    home: &Path,
    cwd: &Path,
) -> PathBuf {
    if let Some(override_dir) = env.get(NATIVE_HOST_CONFIG_ENV).filter(|v| !v.is_empty()) {
        return resolve_path(Path::new(override_dir), cwd);
    }
    if platform == EndpointPlatform::Windows {
        let base = env
            .get("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        base.join("ClipBoardManager").join("native-host")
    } else {
        home.join(".clipboard-manager").join("native-host")
    }
}

pub fn desktop_link_endpoint(
    platform: EndpointPlatform,
    config_dir: &Path,
    profile_root: &Path,
    cwd: &Path,
) -> String {
    let resolved = resolve_path(profile_root, cwd);
    let digest = Sha256::digest(resolved.to_string_lossy().as_bytes());
    let mut id = String::with_capacity(16);
    use std::fmt::Write;
    for byte in &digest[..8] {
        write!(&mut id, "{byte:02x}").expect("string write");
    }
    if platform == EndpointPlatform::Windows {
        format!(r"\\.\pipe\clipboard-manager-{id}")
    } else {
        config_dir
            .join(format!("desktop-{}.sock", &id[..8]))
            .to_string_lossy()
            .into_owned()
    }
}

fn path_json_string(path: &Path) -> String {
    #[cfg(windows)]
    {
        use std::fmt::Write;
        use std::os::windows::ffi::OsStrExt;
        let mut output = String::new();
        for scalar in char::decode_utf16(path.as_os_str().encode_wide()) {
            match scalar {
                Ok('\u{FDD0}') => output.push_str("\u{FDD0}\u{FDD0}"),
                Ok(character) => output.push(character),
                Err(error) => {
                    write!(&mut output, "\u{FDD0}{:04X}", error.unpaired_surrogate())
                        .expect("string write");
                }
            }
        }
        output
    }
    #[cfg(not(windows))]
    {
        native_string(&path.to_string_lossy())
    }
}

pub fn descriptor_value(descriptor: &Descriptor) -> Value {
    let mut value = value!({
        "schemaVersion": 1,
        "profileId": descriptor.profile_id,
        "profileRoot": path_json_string(&descriptor.profile_root),
        "profileMode": descriptor.profile_mode,
        "endpoint": native_string(&descriptor.endpoint),
    });
    if let Some(public_key) = descriptor.mailbox_public_key {
        value["mailboxPublicKey"] = Value::String(protocol::encode_base64(&public_key));
    }
    value["mailboxQuotaBytes"] = Value::from(descriptor.quota);
    value
}

pub async fn write_desktop_endpoint(
    config_dir: &Path,
    descriptor: &Descriptor,
) -> DesktopResult<()> {
    let mut bytes = json::pretty_bytes(&descriptor_value(descriptor));
    bytes.push(b'\n');
    let path = config_dir.join(DESKTOP_ENDPOINT_FILE);
    tokio::task::spawn_blocking(move || desktop_store::atomic::write_atomic_file(&path, &bytes))
        .await
        .map_err(|_| DesktopError::new("IO", "Endpoint publication failed"))?
}

pub fn read_desktop_endpoint(config_dir: &Path) -> Option<Descriptor> {
    clipboard_manager_host::endpoint::read_descriptor(config_dir)
}

/// Withdraws the published descriptor; a missing file is already withdrawn.
pub async fn remove_desktop_endpoint(config_dir: &Path) -> DesktopResult<()> {
    match tokio::fs::remove_file(config_dir.join(DESKTOP_ENDPOINT_FILE)).await {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
            Err(DesktopError::new("IO", "Endpoint withdrawal failed"))
        }
        _ => Ok(()),
    }
}

/// The link secret is not an Electron SafeStorage record. Windows uses raw
/// CurrentUser DPAPI with this protocol's entropy; Unix relies on private files.
#[async_trait]
pub trait SecretProtector: Send + Sync {
    fn kind(&self) -> &'static str;
    async fn protect(&self, secret: &[u8]) -> DesktopResult<Vec<u8>>;
    async fn unprotect(&self, stored: &[u8]) -> DesktopResult<Zeroizing<Vec<u8>>>;
}

pub struct NativeSecretProtector;
#[async_trait]
impl SecretProtector for NativeSecretProtector {
    fn kind(&self) -> &'static str {
        if cfg!(windows) {
            "dpapi"
        } else {
            "file-permissions"
        }
    }
    async fn protect(&self, secret: &[u8]) -> DesktopResult<Vec<u8>> {
        #[cfg(windows)]
        {
            native_dpapi::protect(secret, LINK_SECRET_ENTROPY).map_err(|_| secret_failure())
        }
        #[cfg(not(windows))]
        {
            Ok(secret.to_vec())
        }
    }
    async fn unprotect(&self, stored: &[u8]) -> DesktopResult<Zeroizing<Vec<u8>>> {
        #[cfg(windows)]
        {
            native_dpapi::unprotect(stored, LINK_SECRET_ENTROPY)
                .map(Zeroizing::new)
                .map_err(|_| secret_failure())
        }
        #[cfg(not(windows))]
        {
            Ok(Zeroizing::new(stored.to_vec()))
        }
    }
}

#[cfg(windows)]
fn secret_failure() -> DesktopError {
    DesktopError::new("DPAPI_FAILED", "Link secret protection failed")
}

pub async fn write_link_secret(
    config_dir: &Path,
    secret: &[u8; 32],
    protector: &dyn SecretProtector,
) -> DesktopResult<()> {
    let stored = Zeroizing::new(protector.protect(secret).await?);
    let path = config_dir.join(DESKTOP_LINK_SECRET_FILE);
    tokio::task::spawn_blocking(move || desktop_store::atomic::write_atomic_file(&path, &stored))
        .await
        .map_err(|_| DesktopError::new("IO", "Link secret publication failed"))?
}

pub async fn read_link_secret(
    config_dir: &Path,
    protector: &dyn SecretProtector,
) -> Option<Zeroizing<Vec<u8>>> {
    let stored = Zeroizing::new(
        tokio::fs::read(config_dir.join(DESKTOP_LINK_SECRET_FILE))
            .await
            .ok()?,
    );
    let secret = protector.unprotect(&stored).await.ok()?;
    (secret.len() == 32).then_some(secret)
}
