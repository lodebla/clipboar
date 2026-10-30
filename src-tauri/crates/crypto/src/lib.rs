//! Byte-compatible desktop cryptography. Durable and authenticated JSON uses the host codec.
pub mod clip_id;
pub mod handoff;
pub mod mailbox_seal;
pub mod passphrase_policy;
pub mod profile;
pub mod repository_envelope;
pub mod sync_body;
pub mod windows_key_store;

pub use profile::{KeySnapshot, ProfileCrypto, UnlockOutcome, UnlockSecret};
pub use repository_envelope::{
    MailboxRecordType, RecordExpectation, RecordType, SensitiveRecord, repository_storage_segment,
};

use aes_gcm::{
    Aes256Gcm, KeyInit,
    aead::{Aead, AeadInPlace, Payload},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use desktop_contracts::{DesktopError, DesktopResult, ports::CryptoEntropy};
use zeroize::{Zeroize, Zeroizing};

pub(crate) fn error(code: &'static str) -> DesktopError {
    DesktopError::new(code, code)
}
pub(crate) fn authentication_failed() -> DesktopError {
    error("AUTHENTICATION_FAILED")
}
pub(crate) fn is_positive_integer(value: f64) -> bool {
    value.is_finite() && value > 0.0 && value.fract() == 0.0
}
pub(crate) fn is_safe_positive_integer(value: f64) -> bool {
    is_positive_integer(value) && value <= 9_007_199_254_740_991.0
}
pub fn encode_base64_url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

/// The sync-contracts decoder permits up to two padding characters independent of
/// body length, and intentionally ignores nonzero unused trailing bits.
pub fn decode_base64_url(value: &str) -> Option<Vec<u8>> {
    if value.is_empty() {
        return None;
    }
    let (body, padding) = value
        .split_once('=')
        .map_or((value, ""), |(body, pad)| (body, pad));
    if value.contains('=') && (padding.len() > 1 || !padding.bytes().all(|b| b == b'=')) {
        return None;
    }
    if body.is_empty() || body.len() % 4 == 1 {
        return None;
    }
    let mut bytes = Vec::with_capacity(body.len() * 3 / 4);
    let mut accumulator = 0_u32;
    let mut bits = 0;
    for c in body.bytes() {
        let digit = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        accumulator = (accumulator << 6) | u32::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            bytes.push((accumulator >> bits) as u8);
        }
    }
    Some(bytes)
}

pub(crate) fn random_array<const N: usize>(
    entropy: &dyn CryptoEntropy,
) -> DesktopResult<Zeroizing<[u8; N]>> {
    let mut result = Zeroizing::new([0; N]);
    entropy.fill_bytes(result.as_mut())?;
    Ok(result)
}

pub(crate) fn encrypt(
    key: &[u8],
    nonce: &[u8],
    plaintext: &[u8],
    aad: &[u8],
) -> DesktopResult<Vec<u8>> {
    let nonce: &[u8; 12] = nonce.try_into().map_err(|_| authentication_failed())?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| authentication_failed())?;
    cipher
        .encrypt(
            nonce.into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| authentication_failed())
}

pub(crate) fn decrypt(
    key: &[u8],
    nonce: &[u8],
    ciphertext: &[u8],
    aad: &[u8],
) -> DesktopResult<Zeroizing<Vec<u8>>> {
    if ciphertext.len() < 16 {
        return Err(authentication_failed());
    }
    let nonce: &[u8; 12] = nonce.try_into().map_err(|_| authentication_failed())?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| authentication_failed())?;
    let mut plaintext = Zeroizing::new(ciphertext.to_vec());
    if cipher
        .decrypt_in_place(nonce.into(), aad, &mut *plaintext)
        .is_err()
    {
        plaintext.zeroize();
        return Err(authentication_failed());
    }
    Ok(plaintext)
}

pub(crate) fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |difference, (a, b)| difference | (a ^ b))
        == 0
}

pub struct OsEntropy;
impl CryptoEntropy for OsEntropy {
    fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()> {
        use rand::RngCore;
        rand::rngs::OsRng
            .try_fill_bytes(output)
            .map_err(|_| error("ENTROPY_UNAVAILABLE"))
    }
}
