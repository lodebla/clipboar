use crate::{encode_base64_url, error};
use clipboard_manager_host::json;
use desktop_contracts::{ClipboardType, DesktopResult, validation::normalize_content};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use zeroize::Zeroizing;

pub const PLAIN_CLIP_ID_KEY: &[u8] = b"clipboard-manager/clip-id/v1/plain-profile";
pub fn derive_clip_id_key(master: &[u8]) -> DesktopResult<Zeroizing<[u8; 32]>> {
    let mut key = Zeroizing::new([0; 32]);
    Hkdf::<Sha256>::new(Some(&[]), master)
        .expand(b"clipboard-manager/clip-id/v1", key.as_mut())
        .map_err(|_| error("INVALID_KEY"))?;
    Ok(key)
}
pub fn clip_id_for(key: &[u8], clip_type: ClipboardType, content: &str) -> DesktopResult<String> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| error("INVALID_KEY"))?;
    mac.update(clip_type.as_str().as_bytes());
    mac.update(b"\n");
    let normalized = normalize_content(content, clip_type);
    json::feed_utf8(&normalized, |bytes| mac.update(bytes));
    Ok(format!(
        "c-{}",
        encode_base64_url(&mac.finalize().into_bytes()[..16])
    ))
}
