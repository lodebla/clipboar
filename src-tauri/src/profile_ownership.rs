//! Cross-installation ownership of the shared desktop profile.
//!
//! Windows uses Chromium's legacy `user_data/lockfile` contract from Electron 39's
//! Chromium 142 baseline: `CreateFile(GENERIC_WRITE, FILE_SHARE_READ, CREATE_ALWAYS,
//! FILE_FLAG_DELETE_ON_CLOSE)`. Do not replace it with an app-specific mutex: the old
//! Electron install must be excluded by the same kernel-enforced file-sharing rule.
//!
//! No Linux legacy Electron installer has been released, so Linux has no supported shared
//! legacy profile. Historical or development Electron builds must never share an active Linux
//! profile with Tauri: Chromium's POSIX singleton treats an owner whose executable is not named
//! `chrome` as stale and may unlink its lock. A future Linux legacy build needs a full
//! Chromium-compatible singleton implementation, including executable identity and socket protocol.

use std::fmt;
use std::path::Path;

/// Stable, user-visible failure from claiming the legacy-compatible profile lock.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProfileOwnershipError {
    /// A process already owns Chromium's lockfile for this profile.
    #[cfg(windows)]
    AlreadyInUse,
    /// The process could not safely create or acquire the lockfile.
    #[cfg(windows)]
    Unavailable,
    /// This guard is not implemented for a platform with no shared legacy profile.
    #[cfg(not(windows))]
    UnsupportedPlatform,
}

impl ProfileOwnershipError {
    /// Stable diagnostic code for the UI/startup error surface.
    pub const fn code(self) -> &'static str {
        match self {
            #[cfg(windows)]
            Self::AlreadyInUse => "PROFILE_IN_USE",
            #[cfg(windows)]
            Self::Unavailable => "PROFILE_OWNERSHIP_UNAVAILABLE",
            #[cfg(not(windows))]
            Self::UnsupportedPlatform => "PROFILE_OWNERSHIP_UNSUPPORTED",
        }
    }
}

impl fmt::Display for ProfileOwnershipError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            #[cfg(windows)]
            Self::AlreadyInUse => {
                "Another desktop installation is using this profile. Close it before opening ClipBoard Manager."
            }
            #[cfg(windows)]
            Self::Unavailable => {
                "ClipBoard Manager could not safely claim this profile. Check access to the profile folder and try again."
            }
            #[cfg(not(windows))]
            Self::UnsupportedPlatform => {
                "Safe shared-profile ownership is unavailable on this platform."
            }
        })
    }
}

impl std::error::Error for ProfileOwnershipError {}

/// RAII token returned by [`acquire`]; Windows keeps the Chromium lockfile handle open inside it.
pub struct ProfileOwnershipGuard {
    #[cfg(windows)]
    _lock_file: std::fs::File,
}

/// Atomically claims Chromium's legacy lockfile beneath the app's user-data directory.
///
/// Call before profile open, first-run creation, or migration. Keep the returned guard alive
/// until all profile services have completed orderly shutdown. Its error text contains no
/// filesystem path or profile contents.
#[cfg(windows)]
pub fn acquire(user_data: &Path) -> Result<ProfileOwnershipGuard, ProfileOwnershipError> {
    use std::{
        fs::{self, OpenOptions},
        os::windows::fs::OpenOptionsExt,
    };

    const CHROMIUM_FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;

    fs::create_dir_all(user_data).map_err(|_| ProfileOwnershipError::Unavailable)?;
    let lock_file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .share_mode(CHROMIUM_FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(user_data.join("lockfile"))
        .map_err(|error| match error.raw_os_error() {
            // ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION from CreateFileW.
            Some(32 | 33) => ProfileOwnershipError::AlreadyInUse,
            _ => ProfileOwnershipError::Unavailable,
        })?;

    Ok(ProfileOwnershipGuard {
        _lock_file: lock_file,
    })
}

/// Non-Windows platforms have no supported legacy Electron install sharing this profile.
/// Callers must only acquire this guard on Windows; do not substitute an advisory lock that
/// the legacy app ignores.
#[cfg(not(windows))]
pub fn acquire(_user_data: &Path) -> Result<ProfileOwnershipGuard, ProfileOwnershipError> {
    Err(ProfileOwnershipError::UnsupportedPlatform)
}
