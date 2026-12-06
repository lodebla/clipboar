//! Ownership-checked cleanup invoked synchronously by the Windows NSIS uninstaller.
//!
//! The native-host manifests live in a per-user directory shared with the legacy Electron
//! install. A filename match is not ownership: only remove a browser registration and its
//! manifest when that manifest's JSON `path` resolves to this install's packaged host.

use std::fmt;

/// Stable failure from uninstall registration cleanup; deliberately excludes paths and values.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CleanupError;

impl CleanupError {
    /// Stable, non-sensitive diagnostic code for the uninstaller.
    pub const fn code(self) -> &'static str {
        "NATIVE_HOST_CLEANUP_FAILED"
    }
}

impl fmt::Display for CleanupError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Native-host registration cleanup failed.")
    }
}

impl std::error::Error for CleanupError {}

/// Removes only browser registrations and manifests owned by this installed executable.
///
/// The NSIS PREUNINSTALL hook invokes this before removing the installed resources. On
/// non-Windows platforms there are no HKCU registrations to clean up.
pub fn cleanup_owned_registration() -> Result<(), CleanupError> {
    #[cfg(windows)]
    {
        windows::cleanup()
    }
    #[cfg(not(windows))]
    {
        Ok(())
    }
}

#[cfg(windows)]
mod windows {
    use super::CleanupError;
    use desktop_services::native_host::{BrowserFamily, registry_key};
    use std::{
        collections::HashSet,
        fs,
        io::Read,
        path::{Path, PathBuf},
    };
    use windows_registry::CURRENT_USER;

    const REGISTRY_VALUE_NOT_FOUND: u32 = 0x8007_0002;
    const REGISTRY_KEY_NOT_FOUND: u32 = 0x8007_0002;
    const REGISTRY_PATH_NOT_FOUND: u32 = 0x8007_0003;
    const PACKAGED_HOST_FILE: &str = "clipboard-manager-host.exe";
    const MAX_MANIFEST_BYTES: u64 = 64 * 1024;

    struct OwnedRegistration {
        key: windows_registry::Key,
        manifest: PathBuf,
        original_registry_path: String,
    }

    pub(super) fn cleanup() -> Result<(), CleanupError> {
        let executable = std::env::current_exe().map_err(|_| CleanupError)?;
        let install_dir = executable.parent().ok_or(CleanupError)?;
        let host_executable = install_dir
            .join("native-host")
            .join(PACKAGED_HOST_FILE);
        let host_executable = fs::canonicalize(host_executable).map_err(|_| CleanupError)?;

        let mut owned = Vec::new();
        for browser in [
            BrowserFamily::Chrome,
            BrowserFamily::Edge,
            BrowserFamily::Firefox,
        ] {
            let registry_path = registry_key(browser);
            let registry_path = registry_path
                .strip_prefix("HKCU\\")
                .ok_or(CleanupError)?;
            let key = match CURRENT_USER
                .options()
                .read()
                .write()
                .open(registry_path)
            {
                Ok(key) => key,
                Err(error)
                    if matches!(
                        error.code().0 as u32,
                        REGISTRY_KEY_NOT_FOUND | REGISTRY_PATH_NOT_FOUND
                    ) =>
                {
                    continue;
                }
                Err(_) => return Err(CleanupError),
            };

            let registry_manifest = match key.get_string("") {
                Ok(path) => path,
                Err(error) if error.code().0 as u32 == REGISTRY_VALUE_NOT_FOUND => continue,
                Err(_) => return Err(CleanupError),
            };
            let manifest = PathBuf::from(&registry_manifest);
            let mut file = match fs::File::open(&manifest) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(_) => return Err(CleanupError),
            };
            let mut bytes = Vec::new();
            file.take(MAX_MANIFEST_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| CleanupError)?;
            if bytes.len() as u64 > MAX_MANIFEST_BYTES {
                return Err(CleanupError);
            }
            let contents = clipboard_manager_host::json::parse(&bytes).map_err(|_| CleanupError)?;
            let manifest_host = contents
                .get("path")
                .and_then(serde_json::Value::as_str)
                .ok_or(CleanupError)?;
            if !same_existing_path(Path::new(manifest_host), &host_executable) {
                continue;
            }

            // Recheck the registry value immediately before removal so a registration that was
            // repaired to another host while the manifest was read is left untouched.
            let current_registry_manifest = match key.get_string("") {
                Ok(path) => path,
                Err(error) if error.code().0 as u32 == REGISTRY_VALUE_NOT_FOUND => continue,
                Err(_) => return Err(CleanupError),
            };
            if !same_existing_path(
                Path::new(&current_registry_manifest),
                Path::new(&registry_manifest),
            ) {
                continue;
            }
            owned.push(OwnedRegistration {
                key,
                manifest,
                original_registry_path: registry_manifest,
            });
        }

        let mut manifests = HashSet::new();
        for registration in owned {
            let current_registry_manifest = match registration.key.get_string("") {
                Ok(path) => path,
                Err(error) if error.code().0 as u32 == REGISTRY_VALUE_NOT_FOUND => continue,
                Err(_) => return Err(CleanupError),
            };
            if !same_existing_path(
                Path::new(&current_registry_manifest),
                Path::new(&registration.original_registry_path),
            ) {
                continue;
            }
            match registration.key.remove_value("") {
                Ok(()) => {
                    manifests.insert(registration.manifest);
                }
                Err(error) if error.code().0 as u32 == REGISTRY_VALUE_NOT_FOUND => {}
                Err(_) => return Err(CleanupError),
            }
        }

        for manifest in manifests {
            match fs::remove_file(manifest) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                // The registry references were removed; an orphaned manifest is harmless and
                // must not make the uninstaller touch any other installation's files.
                Err(_) => {}
            }
        }
        Ok(())
    }

    fn same_existing_path(left: &Path, right: &Path) -> bool {
        let (Ok(left), Ok(right)) = (fs::canonicalize(left), fs::canonicalize(right)) else {
            return false;
        };
        let left = left.to_string_lossy();
        let right = right.to_string_lossy();
        let left = left.strip_prefix(r"\\?\").unwrap_or(left.as_ref());
        let right = right.strip_prefix(r"\\?\").unwrap_or(right.as_ref());
        left.eq_ignore_ascii_case(right)
    }
}
