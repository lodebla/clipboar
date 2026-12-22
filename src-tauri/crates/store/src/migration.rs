//! Manifest publication, not CURRENT, is the encryption cutover boundary.
use crate::{
    atomic::{read_json, remove_file, sync_parent_directory, write_atomic_file},
    layout::is_generation_id,
};
use desktop_contracts::{DesktopError, DesktopResult};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
pub const ENCRYPTION_MIGRATION_FILE: &str = "encryption-migration.json";
pub const ENCRYPTION_STAGE: &str = ".encryption-stage";
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptionMigrationJournal {
    pub target_generation: String,
    pub original_files: Vec<String>,
    pub encrypted_files: Vec<String>,
}

pub fn migration_files(root: &Path) -> DesktopResult<Vec<String>> {
    fn visit(root: &Path, directory: &Path, files: &mut Vec<String>) -> DesktopResult<()> {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            if directory == root
                && (entry.file_name() == ENCRYPTION_STAGE
                    || entry.file_name() == ENCRYPTION_MIGRATION_FILE)
            {
                continue;
            }
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_dir() {
                visit(root, &path, files)?;
            } else if kind.is_file() {
                files.push(
                    path.strip_prefix(root)
                        .map_err(|_| DesktopError::invalid("Migration path outside repository"))?
                        .to_str()
                        .ok_or_else(|| DesktopError::invalid("Non-Unicode migration path"))?
                        .to_owned(),
                );
            } else {
                return Err(DesktopError::invalid(
                    "Unsupported repository migration entry",
                ));
            }
        }
        Ok(())
    }
    let mut files = Vec::new();
    visit(root, root, &mut files)?;
    Ok(files)
}
fn remove_tree(path: &Path) -> DesktopResult<()> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}
fn remove_empty_directories(directory: &Path) -> DesktopResult<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            let child = entry.path();
            remove_empty_directories(&child)?;
            match fs::remove_dir(&child) {
                Ok(()) => {}
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::DirectoryNotEmpty | io::ErrorKind::NotFound
                    ) => {}
                Err(e) => return Err(e.into()),
            }
            sync_parent_directory(directory)?;
        }
    }
    Ok(())
}
pub(crate) fn valid_migration_path(path: &str) -> bool {
    !Path::new(path).is_absolute()
        && !path.split(['\\', '/']).any(|s| s == "..")
        && !["CURRENT", "manifest.json", ENCRYPTION_MIGRATION_FILE].contains(&path)
}
/// Safe before crypto composition: never decrypts or inspects sensitive records.
pub fn recover_encryption_migration(root: &Path) -> DesktopResult<()> {
    let journal_path = root.join(ENCRYPTION_MIGRATION_FILE);
    let bytes = match fs::read(&journal_path) {
        Ok(v) => v,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            remove_tree(&root.join(ENCRYPTION_STAGE))?;
            return Ok(());
        }
        Err(e) => return Err(e.into()),
    };
    let journal: EncryptionMigrationJournal =
        serde_json::from_value(crate::atomic::parse_json(&bytes)?)?;
    if !is_generation_id(&journal.target_generation) {
        return Err(DesktopError::invalid(
            "Invalid encryption migration journal",
        ));
    }
    let manifest = read_json(&root.join("manifest.json"))?;
    let committed = manifest
        .get("cipherSuite")
        .and_then(serde_json::Value::as_str)
        != Some("none")
        && manifest
            .get("committedGeneration")
            .and_then(serde_json::Value::as_str)
            == Some(journal.target_generation.as_str());
    for path in if committed {
        &journal.original_files
    } else {
        &journal.encrypted_files
    } {
        if !valid_migration_path(path) {
            return Err(DesktopError::invalid("Invalid encryption migration path"));
        }
        let destination = root.join(path);
        remove_file(&destination)?;
        if let Some(parent) = destination.parent() {
            match sync_parent_directory(parent) {
                Ok(()) => {}
                Err(e) if !parent.exists() => {
                    let _ = e;
                }
                Err(e) => return Err(e),
            }
        }
    }
    if committed {
        write_atomic_file(
            &root.join("CURRENT"),
            format!("{}\n", journal.target_generation).as_bytes(),
        )?;
    }
    remove_tree(&root.join(ENCRYPTION_STAGE))?;
    remove_empty_directories(root)?;
    remove_file(&journal_path)?;
    sync_parent_directory(root)
}

/// Legacy application roots preserve their spelling; profile overrides are never canonicalized.
pub fn profile_root(user_data_root: &Path, explicit_profile: Option<&Path>) -> PathBuf {
    explicit_profile.map_or_else(|| user_data_root.join("profile"), Path::to_path_buf)
}
pub fn windows_user_data_root(app_data: &Path) -> PathBuf {
    app_data.join("ClipBoard Manager")
}
