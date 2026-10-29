//! Parity checklist (TypeScript-generated vectors live in tests/fixtures):
//! - Protocol 1; exact/direction-aware message keys; canonical error texts below.
//! - Browser frames: u32 LE UTF-8 JSON, 1 MiB cap, streaming skip, recover after bad JSON.
//! - CHUNK: 512 KiB raw slices, 2..=128 chunks, 64 MiB total, ordered single transfer.
//! - HELLO gates requests; profile mode gates PUSH/PULL/ACK; encrypted mode rejects none bodies.
//! - Desktop replies have their request's replyTo, expected type, canonical ERROR and local STATUS.
//! - Handshake 5 s; first connect wait 1.5 s; retry 5 s; request deadline 14 s / timeout 15 s.
//! - Mailbox: compact operation JSON, safe UTF-16 path segments or SHA-256 sealed names;
//!   X25519/HKDF-SHA-256/AES-256-GCM; 512 MiB default; PID lock wait 5 s, stale 30 s, retry 20 ms.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::io::{self, Read};

pub const MAX_FRAME: usize = 1_048_576;
pub const CHUNK_BYTES: usize = 512 * 1024;
pub const MAX_TRANSFER: usize = CHUNK_BYTES * 128;
pub const MAX_LINK_FRAME: usize = MAX_TRANSFER + 64 * 1024;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

pub fn error_text(code: &str) -> Option<&'static str> {
    Some(match code {
        "FRAME_TOO_LARGE" => "Frame exceeds 1 MiB",
        "MALFORMED_JSON" => "Invalid JSON message",
        "INVALID_MESSAGE" => "Malformed message",
        "INVALID_ID" => "Message id is missing or malformed",
        "UNKNOWN_TYPE" => "Unknown or unexpected message type",
        "UNSUPPORTED_VERSION" => "Protocol version is not supported",
        "HANDSHAKE_REQUIRED" => "Send HELLO before other requests",
        "PROFILE_UNKNOWN" => "The profile encryption mode is not known yet",
        "TRANSFER_INVALID" => "Chunked transfer is out of order or too large",
        "PLAINTEXT_IN_ENCRYPTED_PROFILE" => "Encrypted profiles never relay plaintext sync bodies",
        "DESKTOP_UNAVAILABLE" => "The desktop app is not reachable",
        "PROFILE_LOCKED" => "The desktop profile is locked",
        "NOT_PAIRED" => "This browser is not paired with the desktop app",
        "MAILBOX_FULL" => "The offline mailbox is full",
        "RESPONSE_TOO_LARGE" => "Reply exceeds the transfer limit",
        "TIMEOUT" => "The request timed out",
        "INTERNAL" => "Internal relay error",
        _ => return None,
    })
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn message(kind: &str) -> Value {
    json!({"protocolVersion":1,"id":new_id(),"type":kind})
}
pub fn is_id(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        (8..=64).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}
fn bounded(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| crate::json::nonempty(s) && crate::json::utf16(s).count() <= max)
}
fn nonempty(value: &Value) -> bool {
    value.as_str().is_some_and(crate::json::nonempty)
}
fn integer(value: &Value, safe: bool) -> bool {
    value.as_f64().is_some_and(|n| {
        n.is_finite() && n.fract() == 0.0 && (!safe || n.abs() <= MAX_SAFE_INTEGER)
    })
}
fn nonnegative(value: &Value, safe: bool) -> bool {
    integer(value, safe) && value.as_f64().is_some_and(|v| v >= 0.0)
}
fn positive(value: &Value, safe: bool) -> bool {
    nonnegative(value, safe) && value.as_f64().is_some_and(|v| v > 0.0)
}
fn one_of(value: &Value, choices: &[&str]) -> bool {
    value.as_str().is_some_and(|v| choices.contains(&v))
}
fn only(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|m| m.keys().all(|k| keys.contains(&k.as_str())))
}
fn exact(value: &Value, keys: &[&str]) -> bool {
    only(value, keys) && value.as_object().is_some_and(|m| m.len() == keys.len())
}
fn optional(value: &Value, key: &str, check: impl FnOnce(&Value) -> bool) -> bool {
    value.get(key).is_none_or(check)
}
fn base64_syntax(value: &str) -> bool {
    let body = value.trim_end_matches('=');
    !body.is_empty()
        && value.len() - body.len() <= 2
        && body
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn key_material(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.len() <= 2048 && base64_syntax(s))
}

fn decoded_base64_len(value: &str) -> Option<usize> {
    let body = value.trim_end_matches('=');
    (base64_syntax(value) && body.len() % 4 != 1).then_some(body.len() * 3 / 4)
}

/// Match sync-contracts' permissive optional padding and unused low bits.
pub fn decode_base64(value: &str) -> Option<Vec<u8>> {
    if !base64_syntax(value) {
        return None;
    }
    let body = value.trim_end_matches('=');
    if body.len() % 4 == 1 {
        return None;
    }
    let mut result = Vec::with_capacity(body.len() * 3 / 4);
    let mut acc = 0_u32;
    let mut bits = 0;
    for byte in body.bytes() {
        let digit = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            result.push((acc >> bits) as u8);
        }
    }
    Some(result)
}
pub fn encode_base64(value: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(value)
}

/// Endpoint descriptors use Node Buffer's lenient base64url decoding, unlike wire envelopes.
pub fn decode_node_base64(value: &str) -> Vec<u8> {
    let mut result = Vec::with_capacity(value.len() * 3 / 4);
    let mut acc = 0_u32;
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
        acc = (acc << 6) | u32::from(digit);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            result.push((acc >> bits) as u8);
        }
    }
    result
}

fn vector(value: &Value) -> bool {
    value.as_object().is_some_and(|m| {
        m.len() <= 1024
            && m.iter().all(|(actor, c)| {
                crate::json::nonempty(actor)
                    && crate::json::utf16(actor).count() <= 128
                    && exact(c, &["wallTime", "counter"])
                    && nonnegative(&c["wallTime"], true)
                    && nonnegative(&c["counter"], true)
            })
    })
}

/// Normalizes by moving fields: image/ciphertext bodies are never deep-copied.
pub fn parse_operation(value: Value) -> Option<Value> {
    if !value.is_object() || value["schemaVersion"] != 1 {
        return None;
    }
    let record_type = match value["kind"].as_str()? {
        "clip-upsert" | "clip-delete" | "clip-replace" | "pin-set" | "language-set" | "ocr-set"
        | "snippet-set" => "clip",
        "slot-assign" | "slot-remove" => "quick-slot",
        "shared-setting-set" => "shared-setting",
        _ => return None,
    };
    if !["operationId", "actorId", "targetId"]
        .iter()
        .all(|k| nonempty(&value[k]))
    {
        return None;
    }
    let clock = &value["clock"];
    if !clock.is_object()
        || !clock["wallTime"]
            .as_f64()
            .is_some_and(|n| n.is_finite() && n >= 0.0)
        || !nonnegative(&clock["counter"], false)
        || !nonempty(&clock["actorId"])
        || clock["actorId"] != value["actorId"]
    {
        return None;
    }
    let body = &value["encryptedBody"];
    let encrypted = match body["mode"].as_str()? {
        "none" if body.get("body").is_some() => false,
        "aes-256-gcm" => {
            let aad = &body["aad"];
            if !positive(&body["keyVersion"], false)
                || decoded_base64_len(body["nonce"].as_str()?).is_none_or(|n| n != 12)
                || decoded_base64_len(body["ciphertext"].as_str()?).is_none_or(|n| n < 16)
                || !aad.is_object()
                || !["profileId", "recordType", "recordId"]
                    .iter()
                    .all(|k| nonempty(&aad[k]))
                || !positive(&aad["schemaVersion"], false)
                || aad["recordId"] != value["targetId"]
                || aad["recordType"] != record_type
            {
                return None;
            }
            true
        }
        _ => return None,
    };
    if !optional(&value, "fingerprint", nonempty) {
        return None;
    }
    let mut parsed = select_fields(
        value,
        &[
            "schemaVersion",
            "operationId",
            "actorId",
            "clock",
            "kind",
            "targetId",
            "fingerprint",
            "encryptedBody",
        ],
    );
    parsed["clock"] = select_fields(parsed["clock"].take(), &["wallTime", "counter", "actorId"]);
    let body_keys: &[&str] = if encrypted {
        &["mode", "keyVersion", "nonce", "ciphertext", "aad"]
    } else {
        &["mode", "body"]
    };
    parsed["encryptedBody"] = select_fields(parsed["encryptedBody"].take(), body_keys);
    if encrypted {
        parsed["encryptedBody"]["aad"] = select_fields(
            parsed["encryptedBody"]["aad"].take(),
            &["profileId", "recordType", "recordId", "schemaVersion"],
        );
    }
    Some(parsed)
}

fn select_fields(mut value: Value, keys: &[&str]) -> Value {
    let fields = value.as_object_mut().expect("validated object");
    let mut selected = serde_json::Map::with_capacity(keys.len());
    for key in keys {
        if let Some((key, value)) = fields.shift_remove_entry(*key) {
            selected.insert(key, value);
        }
    }
    Value::Object(selected)
}

#[derive(Debug, PartialEq)]
pub struct ParseError {
    pub code: &'static str,
    pub reply_to: Option<String>,
}

pub fn parse_message(
    mut value: Value,
    to_host: bool,
    encrypted: bool,
) -> Result<Value, ParseError> {
    let reply_to = if is_id(&value["id"]) {
        value["id"].as_str().map(String::from)
    } else {
        None
    };
    let fail = |code| ParseError {
        code,
        reply_to: reply_to.clone(),
    };
    if !value.is_object() || !positive(&value["protocolVersion"], true) {
        return Err(fail("INVALID_MESSAGE"));
    }
    if value["protocolVersion"] != 1 {
        return Err(fail("UNSUPPORTED_VERSION"));
    }
    if reply_to.is_none() {
        return Err(fail("INVALID_ID"));
    }
    let (kind, keys): (&str, &[&str]) = match value["type"].as_str().unwrap_or("") {
        "HELLO" if to_host => ("HELLO", &["client", "profile"]),
        "STATUS" if !to_host => ("STATUS", &["status"]),
        "PAIR_REQUEST" if to_host => ("PAIR_REQUEST", &["pairing"]),
        "PAIR_RESULT" if !to_host => ("PAIR_RESULT", &["result"]),
        "OPEN_KEY_SESSION" => ("OPEN_KEY_SESSION", &["session"]),
        "PUSH_OPERATIONS" => ("PUSH_OPERATIONS", &["operations"]),
        "PULL_OPERATIONS" if to_host => ("PULL_OPERATIONS", &["since", "limit"]),
        "ACK" => ("ACK", &["ack"]),
        "LOCK" => ("LOCK", &["reason"]),
        "DIAGNOSTICS" => ("DIAGNOSTICS", &["diagnostics"]),
        "ERROR" if !to_host => ("ERROR", &["error"]),
        "CHUNK" => ("CHUNK", &["chunk"]),
        _ => return Err(fail("UNKNOWN_TYPE")),
    };
    if !optional(&value, "replyTo", is_id) {
        return Err(fail("INVALID_ID"));
    }
    if !value.as_object().is_some_and(|m| {
        m.keys().all(|k| {
            ["protocolVersion", "id", "type", "replyTo"].contains(&k.as_str())
                || keys.contains(&k.as_str())
        })
    }) {
        return Err(fail("INVALID_MESSAGE"));
    }
    let valid = match kind {
        "HELLO" => {
            let c = &value["client"];
            only(c, &["kind", "actorId", "extensionVersion"])
                && one_of(&c["kind"], &["chrome", "edge", "firefox", "probe"])
                && optional(c, "actorId", |v| bounded(v, 128))
                && optional(c, "extensionVersion", |v| bounded(v, 32))
                && optional(&value, "profile", |p| {
                    only(p, &["profileId", "mode"])
                        && bounded(&p["profileId"], 128)
                        && one_of(&p["mode"], &["plain", "encrypted"])
                })
        }
        "STATUS" => {
            let s = &value["status"];
            exact(s, &["hostVersion", "desktop", "mailbox", "profile"])
                && bounded(&s["hostVersion"], 32)
                && one_of(&s["desktop"], &["live", "offline"])
                && one_of(&s["mailbox"], &["available", "full", "unavailable"])
                && one_of(&s["profile"], &["plain", "encrypted", "unknown"])
        }
        "PAIR_REQUEST" => {
            let p = &value["pairing"];
            exact(p, &["browserIdentityKey", "browserLabel", "pairingCode"])
                && key_material(&p["browserIdentityKey"])
                && bounded(&p["browserLabel"], 64)
                && p["pairingCode"].as_str().is_some_and(|s| {
                    (6..=12).contains(&s.len())
                        && s.bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                })
        }
        "PAIR_RESULT" => {
            let r = &value["result"];
            only(
                r,
                &[
                    "status",
                    "pairingId",
                    "desktopIdentityKey",
                    "pairingGeneration",
                    "profileId",
                    "expiresAt",
                ],
            ) && one_of(
                &r["status"],
                &["pending", "approved", "rejected", "revoked"],
            ) && optional(r, "pairingId", is_id)
                && optional(r, "desktopIdentityKey", key_material)
                && optional(r, "pairingGeneration", |v| nonnegative(v, true))
                && optional(r, "expiresAt", |v| nonnegative(v, true))
                && optional(r, "profileId", |v| bounded(v, 128))
                && (r["status"] != "approved"
                    || ["pairingId", "desktopIdentityKey", "profileId"]
                        .iter()
                        .all(|k| r.get(k).is_some()))
        }
        "OPEN_KEY_SESSION" => {
            let s = &value["session"];
            let keys = if to_host {
                &[
                    "profileId",
                    "pairingId",
                    "browserEphemeralKey",
                    "nonce",
                    "browserSignature",
                ][..]
            } else {
                &[
                    "profileId",
                    "pairingId",
                    "browserEphemeralKey",
                    "nonce",
                    "browserSignature",
                    "desktopEphemeralKey",
                    "wrappedKey",
                    "signature",
                    "expiresAt",
                ][..]
            };
            exact(s, keys)
                && bounded(&s["profileId"], 128)
                && is_id(&s["pairingId"])
                && ["browserEphemeralKey", "nonce", "browserSignature"]
                    .iter()
                    .all(|k| key_material(&s[k]))
                && (to_host
                    || (["desktopEphemeralKey", "wrappedKey", "signature"]
                        .iter()
                        .all(|k| key_material(&s[k]))
                        && nonnegative(&s["expiresAt"], true)))
        }
        "PUSH_OPERATIONS" => {
            if let Some(ops) = value["operations"].as_array_mut() {
                if ops.len() > 256 {
                    return Err(fail("INVALID_MESSAGE"));
                }
                let unique = {
                    let mut seen = std::collections::HashSet::with_capacity(ops.len());
                    ops.iter()
                        .all(|op| op["operationId"].as_str().is_some_and(|id| seen.insert(id)))
                };
                unique
                    && ops.iter_mut().all(|op| {
                        if let Some(parsed) = parse_operation(op.take()) {
                            *op = parsed;
                            true
                        } else {
                            false
                        }
                    })
            } else {
                false
            }
        }
        "PULL_OPERATIONS" => {
            vector(&value["since"])
                && positive(&value["limit"], true)
                && value["limit"].as_f64().is_some_and(|n| n <= 256.0)
        }
        "ACK" => {
            let a = &value["ack"];
            only(a, &["actorId", "vector", "operationIds"])
                && bounded(&a["actorId"], 128)
                && vector(&a["vector"])
                && optional(a, "operationIds", |v| {
                    v.as_array()
                        .is_some_and(|a| a.len() <= 256 && a.iter().all(|v| bounded(v, 128)))
                })
        }
        "LOCK" => optional(&value, "reason", |v| {
            one_of(v, &["user", "revoked", "desktop-locked"])
        }),
        "DIAGNOSTICS" => {
            if to_host {
                value.get("diagnostics").is_none()
            } else {
                value["diagnostics"].as_object().is_some_and(|m| {
                    m.len() <= 32
                        && m.iter().all(|(k, v)| {
                            !k.is_empty()
                                && k.len() <= 40
                                && k.as_bytes()[0].is_ascii_alphabetic()
                                && k.bytes().all(|b| b.is_ascii_alphanumeric())
                                && (v.is_boolean()
                                    || v.as_f64().is_some_and(f64::is_finite)
                                    || v.as_str()
                                        .is_some_and(|s| crate::json::utf16(s).count() <= 128))
                        })
                })
            }
        }
        "ERROR" => {
            let e = &value["error"];
            only(e, &["code", "message", "retryable", "supportedVersions"])
                && e["code"].as_str().and_then(error_text).is_some()
                && bounded(&e["message"], 256)
                && e["retryable"].is_boolean()
                && optional(e, "supportedVersions", |v| {
                    v.as_array()
                        .is_some_and(|a| a.len() <= 16 && a.iter().all(|v| positive(v, true)))
                })
        }
        "CHUNK" => {
            let c = &value["chunk"];
            exact(c, &["transferId", "index", "count", "data"])
                && is_id(&c["transferId"])
                && positive(&c["count"], true)
                && c["count"]
                    .as_f64()
                    .is_some_and(|n| (2.0..=128.0).contains(&n))
                && nonnegative(&c["index"], true)
                && c["index"].as_u64() < c["count"].as_u64()
                && c["data"]
                    .as_str()
                    .is_some_and(|s| s.len() <= CHUNK_BYTES * 4 / 3 + 5 && base64_syntax(s))
        }
        _ => false,
    };
    if !valid {
        return Err(fail("INVALID_MESSAGE"));
    }
    if encrypted
        && kind == "PUSH_OPERATIONS"
        && value["operations"]
            .as_array()
            .is_some_and(|a| a.iter().any(|op| op["encryptedBody"]["mode"] == "none"))
    {
        return Err(fail("PLAINTEXT_IN_ENCRYPTED_PROFILE"));
    }
    Ok(value)
}

pub fn expected_reply(kind: &str) -> &'static str {
    match kind {
        "PAIR_REQUEST" => "PAIR_RESULT",
        "OPEN_KEY_SESSION" => "OPEN_KEY_SESSION",
        "PUSH_OPERATIONS" => "ACK",
        "PULL_OPERATIONS" => "PUSH_OPERATIONS",
        "ACK" | "LOCK" | "HELLO" => "STATUS",
        "DIAGNOSTICS" => "DIAGNOSTICS",
        _ => "",
    }
}

pub fn encode_frame(value: &Value, max: usize) -> Option<Vec<u8>> {
    let mut frame = vec![0; 4];
    crate::json::append(value, &mut frame);
    let length = frame.len() - 4;
    if length > max {
        return None;
    }
    frame[..4].copy_from_slice(&(length as u32).to_le_bytes());
    Some(frame)
}

/// Reads the oversized body in bounded slices on subsequent calls, never allocating it.
pub struct FrameReader<R> {
    reader: R,
    max: usize,
    skip: u64,
}
impl<R: Read> FrameReader<R> {
    pub fn new(reader: R, max: usize) -> Self {
        Self {
            reader,
            max,
            skip: 0,
        }
    }
    pub fn next_frame(&mut self) -> io::Result<Option<Result<Value, &'static str>>> {
        if self.skip > 0 {
            let mut skip_buf = [0; 8192];
            while self.skip > 0 {
                let count = self.skip.min(skip_buf.len() as u64) as usize;
                let n = self.reader.read(&mut skip_buf[..count])?;
                if n == 0 {
                    return Ok(None);
                }
                self.skip -= n as u64;
            }
        }
        let mut header = [0; 4];
        match self.reader.read_exact(&mut header) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(e) => return Err(e),
        }
        let len = u32::from_le_bytes(header) as usize;
        if len > self.max {
            self.skip = len as u64;
            return Ok(Some(Err("FRAME_TOO_LARGE")));
        }
        let mut body = vec![0; len];
        match self.reader.read_exact(&mut body) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(e) => return Err(e),
        }
        Ok(Some(crate::json::parse_frame(&body).map_err(
            |error| match error {
                crate::json::ParseError::MalformedJson => "MALFORMED_JSON",
                crate::json::ParseError::NestingTooDeep => "INVALID_MESSAGE",
            },
        )))
    }
}

pub fn split_message(value: &Value, mut id: impl FnMut() -> String) -> Option<Vec<Vec<u8>>> {
    let frame = encode_frame(value, MAX_TRANSFER)?;
    if frame.len() <= MAX_FRAME {
        return Some(vec![frame]);
    }
    let bytes = &frame[4..];
    let count = bytes.len().div_ceil(CHUNK_BYTES);
    bytes.chunks(CHUNK_BYTES).enumerate().map(|(index, bytes)| {
        let mut chunk = json!({"protocolVersion":1,"id":id(),"type":"CHUNK","chunk":{"transferId":value["id"],"index":index,"count":count}});
        chunk["chunk"]["data"] = Value::String(encode_base64(bytes));
        encode_frame(&chunk, MAX_FRAME)
    }).collect()
}

#[derive(Debug, PartialEq, Eq)]
pub enum ChunkError {
    InvalidTransfer,
    InvalidMessage,
}
#[derive(Default)]
pub struct ChunkAssembler {
    transfer_id: String,
    count: u64,
    next: u64,
    bytes: Vec<u8>,
}
impl ChunkAssembler {
    pub fn accept(&mut self, c: &Value) -> Result<Option<Value>, ChunkError> {
        let index = c["index"].as_u64().ok_or(ChunkError::InvalidTransfer)?;
        if index == 0 {
            *self = Self::default();
        }
        let consistent = index == self.next
            && (self.transfer_id.is_empty()
                || (c["transferId"] == self.transfer_id && c["count"] == self.count));
        let bytes = if consistent {
            c["data"].as_str().and_then(decode_base64)
        } else {
            None
        };
        let Some(bytes) = bytes.filter(|b| self.bytes.len() + b.len() <= MAX_TRANSFER) else {
            *self = Self::default();
            return Err(ChunkError::InvalidTransfer);
        };
        self.transfer_id = c["transferId"]
            .as_str()
            .ok_or(ChunkError::InvalidTransfer)?
            .to_owned();
        self.count = c["count"].as_u64().ok_or(ChunkError::InvalidTransfer)?;
        self.next = index + 1;
        self.bytes.extend(bytes);
        if self.next < self.count {
            return Ok(None);
        }
        let result = crate::json::parse_frame(&self.bytes).map_err(|error| match error {
            crate::json::ParseError::MalformedJson => ChunkError::InvalidTransfer,
            crate::json::ParseError::NestingTooDeep => ChunkError::InvalidMessage,
        });
        *self = Self::default();
        result.map(Some)
    }
}
