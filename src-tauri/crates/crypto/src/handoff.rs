use crate::{decode_base64_url, decrypt, encode_base64_url, encrypt, error, random_array};
use clipboard_manager_host::json;
use desktop_contracts::{DesktopResult, ports::CryptoEntropy};
use hkdf::Hkdf;
use p256::{
    PublicKey, SecretKey,
    ecdh::diffie_hellman,
    ecdsa::{
        Signature, SigningKey, VerifyingKey,
        signature::{Signer, Verifier},
    },
    pkcs8::{DecodePrivateKey, DecodePublicKey, EncodePrivateKey, EncodePublicKey},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use zeroize::Zeroizing;

pub const KEY_HANDOFF_VERSION: &str = "clipboard-manager/key-handoff/v1";
pub const KEY_HANDOFF_TTL_MS: f64 = 300_000.0;
pub const PAIRING_CODE_TTL_MS: f64 = 300_000.0;
pub const PAIRING_CODE_LENGTH: usize = 8;
const CROCKFORD: &[u8] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
pub struct IdentityKeyPair {
    pub public_key: String,
    pub private_key: Zeroizing<Vec<u8>>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySessionRequest {
    pub profile_id: String,
    pub pairing_id: String,
    pub browser_ephemeral_key: String,
    pub nonce: String,
    pub browser_signature: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeySessionReply {
    pub desktop_ephemeral_key: String,
    pub wrapped_key: String,
    pub signature: String,
    pub expires_at: f64,
}
pub struct KeySession {
    pub request: KeySessionRequest,
    pub ephemeral_private_key: Zeroizing<Vec<u8>>,
}

pub fn generate_identity_key_pair(entropy: &dyn CryptoEntropy) -> DesktopResult<IdentityKeyPair> {
    let secret = random_secret_key(entropy)?;
    let public_key = public_spki(&secret.public_key())?;
    let private_key = Zeroizing::new(
        secret
            .to_pkcs8_der()
            .map_err(|_| error("INVALID_KEY"))?
            .as_bytes()
            .to_vec(),
    );
    Ok(IdentityKeyPair {
        public_key,
        private_key,
    })
}
pub fn validate_identity_public_key(spki: &str) -> DesktopResult<()> {
    identity_public(spki).map(|_| ())
}
pub fn validate_identity_private_key(pkcs8: &[u8]) -> DesktopResult<()> {
    SecretKey::from_pkcs8_der(pkcs8)
        .map(|_| ())
        .map_err(|_| error("INVALID_KEY"))
}
pub fn identity_fingerprint(spki: &str) -> DesktopResult<String> {
    let digest = Sha256::digest(decode_handoff_base64(spki)?);
    let mut output = String::with_capacity(19);
    let mut accumulator = 0_u32;
    let mut bits = 0;
    let mut count = 0;
    for byte in digest {
        accumulator = (accumulator << 8) | u32::from(byte);
        bits += 8;
        while bits >= 5 && count < 16 {
            bits -= 5;
            if count > 0 && count % 4 == 0 {
                output.push('-');
            }
            output.push(CROCKFORD[((accumulator >> bits) & 31) as usize] as char);
            count += 1;
        }
        if count == 16 {
            break;
        }
    }
    Ok(output)
}
pub fn generate_pairing_code(entropy: &dyn CryptoEntropy) -> DesktopResult<String> {
    let bytes = random_array::<PAIRING_CODE_LENGTH>(entropy)?;
    Ok(bytes
        .iter()
        .map(|v| CROCKFORD[(v & 31) as usize] as char)
        .collect())
}
pub fn pairing_codes_equal(left: &str, right: &str) -> bool {
    let left_len = json::utf16(left).count();
    if left_len != json::utf16(right).count() {
        return false;
    }
    json::utf16(left)
        .zip(json::utf16(right))
        .fold(0_u16, |difference, (a, b)| difference | (a ^ b))
        == 0
}
pub fn sign_identity(pkcs8: &[u8], message: &[u8]) -> DesktopResult<Vec<u8>> {
    let key = SigningKey::from_pkcs8_der(pkcs8).map_err(|_| error("INVALID_KEY"))?;
    let signature: Signature = key.sign(message);
    Ok(signature.to_bytes().to_vec())
}
pub fn verify_identity(spki: &str, signature: &[u8], message: &[u8]) -> DesktopResult<()> {
    let key = identity_public(spki)?;
    let signature = Signature::from_slice(signature).map_err(|_| error("INVALID_SIGNATURE"))?;
    key.verify(message, &signature)
        .map_err(|_| error("INVALID_SIGNATURE"))
}

pub fn request_transcript(request: &KeySessionRequest) -> Vec<u8> {
    json::bytes(&serde_json::json!([
        KEY_HANDOFF_VERSION,
        "request",
        request.profile_id,
        request.pairing_id,
        request.browser_ephemeral_key,
        request.nonce
    ]))
}
pub fn reply_transcript(
    request: &KeySessionRequest,
    desktop_ephemeral_key: &str,
    expires_at: f64,
) -> Vec<u8> {
    json::bytes(&serde_json::json!([
        KEY_HANDOFF_VERSION,
        "reply",
        request.profile_id,
        request.pairing_id,
        request.browser_ephemeral_key,
        request.nonce,
        request.browser_signature,
        desktop_ephemeral_key,
        expires_at
    ]))
}
pub fn reply_signature_transcript(request: &KeySessionRequest, reply: &KeySessionReply) -> Vec<u8> {
    let mut transcript = reply_transcript(request, &reply.desktop_ephemeral_key, reply.expires_at);
    transcript.push(b'\n');
    json::feed_utf8(&reply.wrapped_key, |v| transcript.extend_from_slice(v));
    transcript
}
pub fn handoff_hkdf_info(request: &KeySessionRequest) -> Vec<u8> {
    json::utf8_lossy(&format!(
        "{KEY_HANDOFF_VERSION}\n{}\n{}\n{}",
        request.profile_id, request.pairing_id, request.nonce
    ))
    .into_bytes()
}

pub struct NonceReplayCache {
    ttl_ms: f64,
    seen: HashMap<String, f64>,
}
impl Default for NonceReplayCache {
    fn default() -> Self {
        Self::new(KEY_HANDOFF_TTL_MS)
    }
}
impl NonceReplayCache {
    pub fn new(ttl_ms: f64) -> Self {
        Self {
            ttl_ms,
            seen: HashMap::new(),
        }
    }
    pub fn accept(&mut self, nonce: &str, now: f64) -> bool {
        self.seen.retain(|_, expiry| *expiry > now);
        if self.seen.contains_key(nonce) {
            return false;
        }
        self.seen.insert(nonce.into(), now + self.ttl_ms);
        true
    }
}
pub fn create_key_session_request(
    profile_id: &str,
    pairing_id: &str,
    identity_pkcs8: &[u8],
    entropy: &dyn CryptoEntropy,
) -> DesktopResult<KeySession> {
    let ephemeral = random_secret_key(entropy)?;
    let mut request = KeySessionRequest {
        profile_id: profile_id.into(),
        pairing_id: pairing_id.into(),
        browser_ephemeral_key: public_spki(&ephemeral.public_key())?,
        nonce: encode_base64_url(&*random_array::<16>(entropy)?),
        browser_signature: String::new(),
    };
    request.browser_signature = encode_base64_url(&sign_identity(
        identity_pkcs8,
        &request_transcript(&request),
    )?);
    Ok(KeySession {
        request,
        ephemeral_private_key: Zeroizing::new(
            ephemeral
                .to_pkcs8_der()
                .map_err(|_| error("INVALID_KEY"))?
                .as_bytes()
                .to_vec(),
        ),
    })
}
#[allow(clippy::too_many_arguments)]
pub fn create_key_session_reply(
    request: &KeySessionRequest,
    expected_profile_id: &str,
    browser_identity_spki: &str,
    desktop_identity_pkcs8: &[u8],
    master_key: &[u8; 32],
    replay_cache: &mut NonceReplayCache,
    now: f64,
    entropy: &dyn CryptoEntropy,
) -> DesktopResult<KeySessionReply> {
    if request.profile_id != expected_profile_id {
        return Err(error("PROFILE_MISMATCH"));
    }
    let signature = decode_handoff_base64(&request.browser_signature)
        .map_err(|_| error("INVALID_SIGNATURE"))?;
    verify_identity(
        browser_identity_spki,
        &signature,
        &request_transcript(request),
    )
    .map_err(|_| error("INVALID_SIGNATURE"))?;
    if !replay_cache.accept(&request.nonce, now) {
        return Err(error("REPLAYED"));
    }
    let ephemeral = random_secret_key(entropy)?;
    let desktop_ephemeral_key = public_spki(&ephemeral.public_key())?;
    let expires_at = now + KEY_HANDOFF_TTL_MS;
    let transcript = reply_transcript(request, &desktop_ephemeral_key, expires_at);
    let key = session_key(&ephemeral, &request.browser_ephemeral_key, request)?;
    let nonce = random_array::<12>(entropy)?;
    let ciphertext = encrypt(&*key, &*nonce, master_key, &transcript)?;
    let mut wrapped = Vec::with_capacity(60);
    wrapped.extend_from_slice(&*nonce);
    wrapped.extend_from_slice(&ciphertext);
    let mut reply = KeySessionReply {
        desktop_ephemeral_key,
        wrapped_key: encode_base64_url(&wrapped),
        signature: String::new(),
        expires_at,
    };
    reply.signature = encode_base64_url(&sign_identity(
        desktop_identity_pkcs8,
        &reply_signature_transcript(request, &reply),
    )?);
    Ok(reply)
}
pub fn open_key_session_reply(
    request: &KeySessionRequest,
    reply: &KeySessionReply,
    ephemeral_private_pkcs8: &[u8],
    desktop_identity_spki: &str,
    now: f64,
) -> DesktopResult<Zeroizing<[u8; 32]>> {
    let signature =
        decode_handoff_base64(&reply.signature).map_err(|_| error("INVALID_SIGNATURE"))?;
    verify_identity(
        desktop_identity_spki,
        &signature,
        &reply_signature_transcript(request, reply),
    )
    .map_err(|_| error("INVALID_SIGNATURE"))?;
    if reply.expires_at <= now || reply.expires_at > now + KEY_HANDOFF_TTL_MS + 60_000.0 {
        return Err(error("EXPIRED"));
    }
    let secret =
        SecretKey::from_pkcs8_der(ephemeral_private_pkcs8).map_err(|_| error("INVALID_KEY"))?;
    let key = session_key(&secret, &reply.desktop_ephemeral_key, request)?;
    let wrapped = decode_handoff_base64(&reply.wrapped_key)?;
    if wrapped.len() < 28 {
        return Err(error("UNWRAP_FAILED"));
    }
    let plaintext = decrypt(
        &*key,
        &wrapped[..12],
        &wrapped[12..],
        &reply_transcript(request, &reply.desktop_ephemeral_key, reply.expires_at),
    )
    .map_err(|_| error("UNWRAP_FAILED"))?;
    Ok(Zeroizing::new(
        plaintext
            .as_slice()
            .try_into()
            .map_err(|_| error("UNWRAP_FAILED"))?,
    ))
}
fn random_secret_key(entropy: &dyn CryptoEntropy) -> DesktopResult<SecretKey> {
    for _ in 0..128 {
        let bytes = random_array::<32>(entropy)?;
        if let Ok(secret) = SecretKey::from_slice(&*bytes) {
            return Ok(secret);
        }
    }
    Err(error("INVALID_KEY"))
}
fn public_spki(public: &PublicKey) -> DesktopResult<String> {
    Ok(encode_base64_url(
        public
            .to_public_key_der()
            .map_err(|_| error("INVALID_KEY"))?
            .as_bytes(),
    ))
}
fn identity_public(spki: &str) -> DesktopResult<VerifyingKey> {
    VerifyingKey::from_public_key_der(&decode_handoff_base64(spki)?)
        .map_err(|_| error("INVALID_KEY"))
}
fn session_key(
    private: &SecretKey,
    peer_spki: &str,
    request: &KeySessionRequest,
) -> DesktopResult<Zeroizing<[u8; 32]>> {
    let public = PublicKey::from_public_key_der(&decode_handoff_base64(peer_spki)?)
        .map_err(|_| error("INVALID_KEY"))?;
    let shared = diffie_hellman(private.to_nonzero_scalar(), public.as_affine());
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(
        Some(&decode_handoff_base64(&request.nonce)?),
        shared.raw_secret_bytes(),
    )
    .expand(&handoff_hkdf_info(request), key.as_mut())
    .map_err(|_| error("INVALID_KEY"))?;
    Ok(key)
}
/// WebCrypto handoff uses atob, a distinct contract from sync-contracts.ts.
pub fn decode_handoff_base64(value: &str) -> DesktopResult<Vec<u8>> {
    let mut base64 = value.replace('-', "+").replace('_', "/");
    let padding = (4 - base64.len() % 4) % 4;
    base64.extend(std::iter::repeat_n('=', padding));
    base64.retain(|c| !matches!(c, '\t' | '\n' | '\u{000C}' | '\r' | ' '));
    if base64.len().is_multiple_of(4) {
        if base64.ends_with('=') {
            base64.pop();
        }
        if base64.ends_with('=') {
            base64.pop();
        }
    }
    if base64.len() % 4 == 1
        || base64
            .bytes()
            .any(|b| !(b.is_ascii_alphanumeric() || b == b'+' || b == b'/'))
    {
        return Err(error("INVALID_KEY"));
    }
    if base64.is_empty() {
        return Ok(vec![]);
    }
    decode_base64_url(&base64.replace('+', "-").replace('/', "_"))
        .ok_or_else(|| error("INVALID_KEY"))
}
