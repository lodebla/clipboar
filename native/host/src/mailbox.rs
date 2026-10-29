use crate::endpoint::Descriptor;
use crate::protocol::{encode_base64, new_id};
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use hkdf::Hkdf;
use rand::{RngCore, rngs::OsRng};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime},
};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroize;

#[derive(Debug)]
pub enum MailboxError {
    Full,
    Busy,
    Io,
}
impl From<io::Error> for MailboxError {
    fn from(_: io::Error) -> Self {
        Self::Io
    }
}

pub fn safe_segment(value: &str) -> String {
    if value.is_empty() {
        return "%00".into();
    }
    let mut encoded = String::new();
    let mut units = crate::json::utf16(value).peekable();
    while let Some(unit) = units.next() {
        let code = if (0xD800..=0xDBFF).contains(&unit)
            && units.peek().is_some_and(|v| (0xDC00..=0xDFFF).contains(v))
        {
            0x10000
                + ((u32::from(unit) - 0xD800) << 10)
                + (u32::from(units.next().expect("paired unit")) - 0xDC00)
        } else if (0xD800..=0xDFFF).contains(&unit) {
            use std::fmt::Write;
            let _ = write!(encoded, "%U{unit:04X}");
            continue;
        } else {
            u32::from(unit)
        };
        let mut buffer = [0; 4];
        let bytes = char::from_u32(code)
            .expect("UTF-16 scalar")
            .encode_utf8(&mut buffer)
            .as_bytes();
        for (index, byte) in bytes.iter().copied().enumerate() {
            let trailing = units.peek().is_none()
                && index + 1 == bytes.len()
                && (byte == b' ' || byte == b'.');
            if !trailing
                && (byte.is_ascii_digit() || byte.is_ascii_lowercase() || b"-._".contains(&byte))
            {
                encoded.push(char::from(byte));
            } else {
                use std::fmt::Write;
                let _ = write!(encoded, "%{byte:02X}");
            }
        }
    }
    if encoded == "." || encoded == ".." {
        return encoded.replace('.', "%2E");
    }
    let stem = encoded.split('.').next().unwrap_or("").to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.len() == 4
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
    {
        encoded = format!("%{:02X}{}", value.as_bytes()[0], &encoded[1..]);
    }
    if encoded.len() > 120 {
        let mut hash = Sha256::new();
        for unit in crate::json::utf16(value) {
            hash.update(unit.to_le_bytes());
        }
        return format!("%H{:x}", hash.finalize());
    }
    encoded
}
pub fn sealed_name(profile: &str, actor: &str, operation: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(b"clipboard-manager/mailbox-name/v1\n");
    for (index, value) in [profile, actor, operation].into_iter().enumerate() {
        if index > 0 {
            hash.update(b"\n");
        }
        crate::json::feed_utf8(value, |bytes| hash.update(bytes));
    }
    format!("{}.sealed", encode_base64(&hash.finalize()))
}

pub fn seal_record(
    profile: &str,
    recipient: &[u8; 32],
    plaintext: &[u8],
) -> Result<Vec<u8>, MailboxError> {
    let secret = StaticSecret::random_from_rng(OsRng);
    let ephemeral = PublicKey::from(&secret);
    let shared = secret.diffie_hellman(&PublicKey::from(*recipient));
    if !shared.was_contributory() {
        return Err(MailboxError::Io);
    }
    let mut salt = [0; 64];
    salt[..32].copy_from_slice(ephemeral.as_bytes());
    salt[32..].copy_from_slice(recipient);
    let mut key = [0; 32];
    Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes())
        .expand(b"clipboard-manager/mailbox-seal/v1/aes-256-gcm", &mut key)
        .map_err(|_| MailboxError::Io)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| MailboxError::Io)?;
    key.zeroize();
    let mut nonce = [0; 12];
    OsRng.fill_bytes(&mut nonce);
    let mut aad = b"clipboard-manager-sealed-mailbox/1/".to_vec();
    crate::json::feed_utf8(profile, |bytes| aad.extend_from_slice(bytes));
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: &aad,
            },
        )
        .map_err(|_| MailboxError::Io)?;
    let mut record = json!({"format":"clipboard-manager-sealed-mailbox","version":1,"profileId":profile,"ephemeralKey":encode_base64(ephemeral.as_bytes()),"nonce":encode_base64(&nonce)});
    record["ciphertext"] = Value::String(encode_base64(&ciphertext));
    Ok(crate::json::bytes(&record))
}

fn private_open(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}
fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        match File::open(path).and_then(|f| f.sync_all()) {
            Err(e)
                if matches!(
                    e.raw_os_error(),
                    Some(libc::EINVAL | libc::ENOTSUP | libc::EPERM)
                ) =>
            {
                Ok(())
            }
            result => result,
        }
    }
    #[cfg(windows)]
    {
        let _ = path;
        Ok(())
    }
}
pub fn ensure_directory(path: &Path) -> io::Result<()> {
    if path.is_dir() {
        return Ok(());
    }
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        ensure_directory(parent)?;
    }
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700);
        builder
    };
    #[cfg(windows)]
    let builder = fs::DirBuilder::new();
    match builder.create(path) {
        Ok(()) => {
            if let Some(parent) = path.parent() {
                sync_directory(parent)?;
            }
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && path.is_dir() => Ok(()),
        Err(e) => Err(e),
    }
}
fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::from(io::ErrorKind::InvalidInput))?;
    ensure_directory(parent)?;
    let temporary = path.with_file_name(format!(
        "{}.{}.tmp",
        path.file_name().unwrap_or_default().to_string_lossy(),
        new_id()
    ));
    let result = (|| {
        let mut file = private_open(&temporary)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        sync_directory(parent)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}
fn directory_bytes(path: &Path) -> io::Result<u64> {
    let entries = match fs::read_dir(path) {
        Ok(e) => e,
        Err(_) => return Ok(0),
    };
    let mut bytes = 0_u64;
    for entry in entries {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_dir() {
            bytes = bytes.saturating_add(directory_bytes(&entry.path())?);
        } else if ty.is_file() {
            bytes = bytes.saturating_add(fs::symlink_metadata(entry.path())?.len());
        }
    }
    Ok(bytes)
}
fn process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(pid) else {
            return true;
        };
        let result = unsafe { libc::kill(pid, 0) };
        result == 0 || io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::{
            Foundation::{CloseHandle, ERROR_INVALID_PARAMETER},
            System::Threading::{
                GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
            },
        };
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return io::Error::last_os_error().raw_os_error()
                != Some(ERROR_INVALID_PARAMETER as i32);
        }
        let mut code = 0;
        let ok = unsafe { GetExitCodeProcess(handle, &mut code) };
        unsafe { CloseHandle(handle) };
        ok == 0 || code == 259
    }
}
struct AdmissionLock(PathBuf);
impl Drop for AdmissionLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
fn admission_lock(mailbox: &Path) -> Result<AdmissionLock, MailboxError> {
    ensure_directory(mailbox)?;
    let path = mailbox.join(".admission.lock");
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match private_open(&path) {
            Ok(mut file) => {
                file.write_all(std::process::id().to_string().as_bytes())?;
                return Ok(AdmissionLock(path));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                let owner = fs::read_to_string(&path)
                    .ok()
                    .and_then(|s| s.trim().parse::<f64>().ok())
                    .unwrap_or(0.0);
                let alive = owner.is_finite()
                    && owner.fract() == 0.0
                    && owner > 0.0
                    && owner <= f64::from(u32::MAX)
                    && process_alive(owner as u32);
                let age = fs::symlink_metadata(&path)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| SystemTime::now().duration_since(t).ok())
                    .unwrap_or_default();
                if !alive && (owner > 0.0 || age > Duration::from_secs(30)) {
                    let _ = fs::remove_file(&path);
                } else if Instant::now() > deadline {
                    return Err(MailboxError::Busy);
                } else {
                    thread::sleep(Duration::from_millis(20));
                }
            }
            Err(e) => return Err(e.into()),
        }
    }
}

/// Shares the host's exact admission lock with desktop mailbox migrations.
pub fn with_admission_lock<T>(
    mailbox: &Path,
    work: impl FnOnce() -> Result<T, MailboxError>,
) -> Result<T, MailboxError> {
    let _guard = admission_lock(mailbox)?;
    work()
}

pub fn write_operations(descriptor: &Descriptor, operations: &[Value]) -> Result<(), MailboxError> {
    let mailbox = descriptor.profile_root.join("mailbox");
    let incoming = mailbox.join("incoming");
    let records: Result<Vec<(PathBuf, Vec<u8>)>, MailboxError> = operations
        .iter()
        .map(|operation| {
            let actor = operation["actorId"].as_str().ok_or(MailboxError::Io)?;
            let id = operation["operationId"].as_str().ok_or(MailboxError::Io)?;
            let bytes = crate::json::bytes(operation);
            if descriptor.profile_mode == "plain" {
                Ok((
                    incoming
                        .join(safe_segment(actor))
                        .join(format!("{}.json", safe_segment(id))),
                    bytes,
                ))
            } else {
                let key = descriptor
                    .mailbox_public_key
                    .as_ref()
                    .ok_or(MailboxError::Io)?;
                Ok((
                    incoming.join(sealed_name(&descriptor.profile_id, actor, id)),
                    seal_record(&descriptor.profile_id, key, &bytes)?,
                ))
            }
        })
        .collect();
    let records = records?;
    let _lock = admission_lock(&mailbox)?;
    let manifest = match fs::read(descriptor.profile_root.join("manifest.json")) {
        Ok(bytes) => Some(crate::json::parse(&bytes).map_err(|_| MailboxError::Io)?),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.into()),
    };
    if descriptor.profile_mode == "plain"
        && manifest.is_some_and(|m| m["cipherSuite"] == "aes-256-gcm")
    {
        return Err(MailboxError::Busy);
    }
    let fresh: Vec<_> = records
        .into_iter()
        .filter(|(path, _)| fs::symlink_metadata(path).is_err())
        .collect();
    let added = fresh
        .iter()
        .map(|(_, bytes)| bytes.len() as u64)
        .sum::<u64>();
    if directory_bytes(&incoming)?.saturating_add(added) > descriptor.quota {
        return Err(MailboxError::Full);
    }
    for (path, bytes) in fresh {
        atomic_write(&path, &bytes)?;
    }
    Ok(())
}
