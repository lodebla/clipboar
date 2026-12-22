use crate::{authentication_failed, decrypt};
use clipboard_manager_host::json;
use desktop_contracts::DesktopResult;
use hkdf::Hkdf;
use serde::Deserialize;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

pub const SEALED_MAILBOX_FORMAT: &str = "clipboard-manager-sealed-mailbox";
pub const SEALED_MAILBOX_VERSION: u32 = 1;
pub struct MailboxSealingKeys {
    pub private_key: Zeroizing<[u8; 32]>,
    pub public_key: [u8; 32],
}
pub fn derive_mailbox_sealing_keys(mailbox_key: &[u8; 32]) -> DesktopResult<MailboxSealingKeys> {
    let mut private_key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(Some(&[]), mailbox_key)
        .expand(
            b"clipboard-manager/mailbox-seal/v1/x25519",
            private_key.as_mut(),
        )
        .map_err(|_| authentication_failed())?;
    let public_key = PublicKey::from(&StaticSecret::from(*private_key)).to_bytes();
    Ok(MailboxSealingKeys {
        private_key,
        public_key,
    })
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SealedRecord {
    format: String,
    version: u32,
    profile_id: String,
    ephemeral_key: String,
    nonce: String,
    ciphertext: String,
}

// Node Buffer's base64url decoder is deliberately permissive, unlike the shared
// sync decoder: it accepts standard alphabet, whitespace and ignored characters.
pub(crate) fn node_base64(value: &str) -> Vec<u8> {
    let mut output = Vec::with_capacity(value.len() * 3 / 4);
    let mut accumulator = 0_u32;
    let mut bits = 0;
    for byte in value.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' => break,
            _ => continue,
        };
        accumulator = (accumulator << 6) | u32::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            output.push((accumulator >> bits) as u8);
        }
    }
    output
}
pub fn open_mailbox_record(
    profile_id: &str,
    keys: &MailboxSealingKeys,
    bytes: &[u8],
) -> DesktopResult<Zeroizing<Vec<u8>>> {
    let value = json::parse(bytes).map_err(|_| authentication_failed())?;
    let record: SealedRecord =
        serde_json::from_value(value).map_err(|_| authentication_failed())?;
    if record.format != SEALED_MAILBOX_FORMAT
        || record.version != 1
        || record.profile_id != profile_id
        || [
            &record.profile_id,
            &record.ephemeral_key,
            &record.nonce,
            &record.ciphertext,
        ]
        .iter()
        .any(|v| v.is_empty())
    {
        return Err(authentication_failed());
    }
    let ephemeral: [u8; 32] = node_base64(&record.ephemeral_key)
        .try_into()
        .map_err(|_| authentication_failed())?;
    let nonce = node_base64(&record.nonce);
    let ciphertext = node_base64(&record.ciphertext);
    let shared = StaticSecret::from(*keys.private_key).diffie_hellman(&PublicKey::from(ephemeral));
    if !shared.was_contributory() {
        return Err(authentication_failed());
    }
    let mut salt = [0; 64];
    salt[..32].copy_from_slice(&ephemeral);
    salt[32..].copy_from_slice(&keys.public_key);
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes())
        .expand(
            b"clipboard-manager/mailbox-seal/v1/aes-256-gcm",
            key.as_mut(),
        )
        .map_err(|_| authentication_failed())?;
    let aad = format!("{SEALED_MAILBOX_FORMAT}/1/{profile_id}");
    decrypt(
        &*key,
        &nonce,
        &ciphertext,
        json::utf8_lossy(&aad).as_bytes(),
    )
}
/// Sealing is owned by the existing native-host implementation.
pub fn seal_mailbox_record(
    profile_id: &str,
    recipient: &[u8; 32],
    plaintext: &[u8],
) -> DesktopResult<Vec<u8>> {
    clipboard_manager_host::mailbox::seal_record(profile_id, recipient, plaintext)
        .map_err(|_| authentication_failed())
}
