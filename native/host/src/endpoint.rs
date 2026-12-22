use crate::protocol::decode_node_base64;
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug)]
pub struct Descriptor {
    pub profile_id: String,
    pub profile_root: PathBuf,
    pub profile_mode: String,
    pub endpoint: String,
    pub mailbox_public_key: Option<[u8; 32]>,
    pub quota: u64,
}
impl Descriptor {
    pub fn parse(value: Value) -> Option<Self> {
        let m = value.as_object()?;
        if m.keys().any(|k| {
            ![
                "schemaVersion",
                "profileId",
                "profileRoot",
                "profileMode",
                "endpoint",
                "mailboxPublicKey",
                "mailboxQuotaBytes",
            ]
            .contains(&k.as_str())
        }) || value["schemaVersion"] != 1
        {
            return None;
        }
        let profile_id = value["profileId"].as_str()?.to_owned();
        #[cfg(unix)]
        let profile_root = PathBuf::from(crate::json::utf8_lossy(value["profileRoot"].as_str()?));
        #[cfg(windows)]
        let profile_root = {
            use std::os::windows::ffi::OsStringExt;
            PathBuf::from(std::ffi::OsString::from_wide(
                &crate::json::utf16(value["profileRoot"].as_str()?).collect::<Vec<_>>(),
            ))
        };
        let endpoint = value["endpoint"].as_str()?.to_owned();
        let profile_mode = value["profileMode"].as_str()?.to_owned();
        let quota = value["mailboxQuotaBytes"].as_u64()?;
        if profile_id.is_empty()
            || !profile_root.is_absolute()
            || endpoint.is_empty()
            || !["plain", "encrypted"].contains(&profile_mode.as_str())
            || quota == 0
            || quota > 9_007_199_254_740_991
        {
            return None;
        }
        let mailbox_public_key = if profile_mode == "encrypted" {
            Some(
                decode_node_base64(value["mailboxPublicKey"].as_str()?)
                    .try_into()
                    .ok()?,
            )
        } else {
            if value.get("mailboxPublicKey").is_some() {
                return None;
            }
            None
        };
        Some(Self {
            profile_id,
            profile_root,
            profile_mode,
            endpoint,
            mailbox_public_key,
            quota,
        })
    }
}
pub fn read_descriptor(config: &Path) -> Option<Descriptor> {
    Descriptor::parse(
        crate::json::parse(&fs::read(config.join("desktop-endpoint.json")).ok()?).ok()?,
    )
}
pub fn read_secret(config: &Path) -> Option<Vec<u8>> {
    let bytes = fs::read(config.join("desktop-link.secret")).ok()?;
    #[cfg(windows)]
    let bytes = native_dpapi::unprotect(&bytes, b"clipboard-manager/desktop-link/v1").ok()?;
    (bytes.len() == 32).then_some(bytes)
}
pub fn config_dir() -> PathBuf {
    if let Some(override_dir) =
        env::var_os("CLIPBOARD_NATIVE_HOST_CONFIG_DIR").filter(|s| !s.is_empty())
    {
        let path = std::path::absolute(PathBuf::from(override_dir)).unwrap_or_default();
        let mut resolved = PathBuf::new();
        for component in path.components() {
            match component {
                std::path::Component::CurDir => {}
                std::path::Component::ParentDir => {
                    resolved.pop();
                }
                other => resolved.push(other.as_os_str()),
            }
        }
        return resolved;
    }
    #[cfg(windows)]
    {
        let home = env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_default();
        let base = env::var_os("LOCALAPPDATA")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        base.join("ClipBoardManager").join("native-host")
    }
    #[cfg(unix)]
    {
        let home = env::var_os("HOME")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                let entry = unsafe { libc::getpwuid(libc::geteuid()) };
                if entry.is_null() {
                    PathBuf::new()
                } else {
                    use std::os::unix::ffi::OsStrExt;
                    let bytes = unsafe { std::ffi::CStr::from_ptr((*entry).pw_dir) }.to_bytes();
                    PathBuf::from(std::ffi::OsStr::from_bytes(bytes))
                }
            });
        home.join(".clipboard-manager").join("native-host")
    }
}
