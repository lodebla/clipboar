mod common;
use clipboard_manager_host::json;
use common::*;
use desktop_crypto::{decode_base64_url, encode_base64_url, handoff::*};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Frozen {
    now: f64,
    master_key: String,
    browser_identity_public: String,
    browser_identity_private: String,
    desktop_identity_public: String,
    desktop_identity_private: String,
    browser_ephemeral_private: String,
    desktop_ephemeral_private: String,
    browser_fingerprint: String,
    desktop_fingerprint: String,
    request: KeySessionRequest,
    reply: KeySessionReply,
}
fn frozen() -> Frozen {
    model("key-handoff/frozen.json")
}
fn decode(value: &str) -> Vec<u8> {
    decode_handoff_base64(value).unwrap()
}

#[test]
fn real_ts_p1363_signatures_transcripts_der_and_handoff_open() {
    let f = frozen();
    validate_identity_public_key(&f.browser_identity_public).unwrap();
    validate_identity_public_key(&f.desktop_identity_public).unwrap();
    validate_identity_private_key(&decode(&f.browser_identity_private)).unwrap();
    validate_identity_private_key(&decode(&f.desktop_identity_private)).unwrap();
    validate_identity_private_key(&decode(&f.desktop_ephemeral_private)).unwrap();
    assert_eq!(
        identity_fingerprint(&f.browser_identity_public).unwrap(),
        f.browser_fingerprint
    );
    assert_eq!(
        identity_fingerprint(&f.desktop_identity_public).unwrap(),
        f.desktop_fingerprint
    );
    assert_eq!(
        request_transcript(&f.request),
        bytes("key-handoff/request.transcript")
    );
    assert_eq!(
        reply_transcript(
            &f.request,
            &f.reply.desktop_ephemeral_key,
            f.reply.expires_at
        ),
        bytes("key-handoff/reply.transcript")
    );
    assert_eq!(
        reply_signature_transcript(&f.request, &f.reply),
        bytes("key-handoff/signature.transcript")
    );
    assert!(!request_transcript(&f.request).ends_with(b"\n"));
    assert_eq!(decode(&f.request.browser_signature).len(), 64);
    assert_eq!(decode(&f.reply.signature).len(), 64);
    verify_identity(
        &f.browser_identity_public,
        &decode(&f.request.browser_signature),
        &request_transcript(&f.request),
    )
    .unwrap();
    verify_identity(
        &f.desktop_identity_public,
        &decode(&f.reply.signature),
        &reply_signature_transcript(&f.request, &f.reply),
    )
    .unwrap();
    assert_eq!(
        open_key_session_reply(
            &f.request,
            &f.reply,
            &decode(&f.browser_ephemeral_private),
            &f.desktop_identity_public,
            f.now
        )
        .unwrap()
        .to_vec(),
        decode(&f.master_key)
    );
    let message = b"synthetic Rust P1363 signature";
    let signature = sign_identity(&decode(&f.desktop_identity_private), message).unwrap();
    assert_eq!(signature.len(), 64);
    verify_identity(&f.desktop_identity_public, &signature, message).unwrap();
    assert_eq!(
        verify_identity(&f.browser_identity_public, &signature, message)
            .unwrap_err()
            .code,
        "INVALID_SIGNATURE"
    );
    assert!(validate_identity_public_key("invalid").is_err());
    assert!(validate_identity_private_key(b"invalid").is_err());
    assert_eq!(
        verify_identity(&f.desktop_identity_public, &[0; 70], message)
            .unwrap_err()
            .code,
        "INVALID_SIGNATURE"
    );
}

#[test]
fn rust_identity_request_reply_and_open_are_complete_public_operations() {
    let browser = generate_identity_key_pair(&SequenceEntropy::new(0x11)).unwrap();
    let desktop = generate_identity_key_pair(&SequenceEntropy::new(0x22)).unwrap();
    let session = create_key_session_request(
        "profile",
        "pairing",
        &browser.private_key,
        &SequenceEntropy::new(0x33),
    )
    .unwrap();
    let mut cache = NonceReplayCache::default();
    let reply = create_key_session_reply(
        &session.request,
        "profile",
        &browser.public_key,
        &desktop.private_key,
        &[0x77; 32],
        &mut cache,
        1700000000000.5,
        &SequenceEntropy::new(0x44),
    )
    .unwrap();
    let key = open_key_session_reply(
        &session.request,
        &reply,
        &session.ephemeral_private_key,
        &desktop.public_key,
        1700000000000.5,
    )
    .unwrap();
    assert_eq!(*key, [0x77; 32]);
    assert_eq!(
        generate_pairing_code(&SequenceEntropy::new(0x1f)).unwrap(),
        "ZZZZZZZZ"
    );
    assert!(pairing_codes_equal("12345678", "12345678"));
    assert!(!pairing_codes_equal("12345678", "12345679"));
    assert!(!pairing_codes_equal("123", "1234"));
}

#[test]
fn request_profile_signature_replay_and_reply_expiry_fail_closed() {
    let f = frozen();
    let identity = decode(&f.desktop_identity_private);
    let master: [u8; 32] = decode(&f.master_key).try_into().unwrap();
    let mut cache = NonceReplayCache::default();
    assert_eq!(
        create_key_session_reply(
            &f.request,
            "wrong-profile",
            &f.browser_identity_public,
            &identity,
            &master,
            &mut cache,
            f.now,
            &SequenceEntropy::new(0x44)
        )
        .unwrap_err()
        .code,
        "PROFILE_MISMATCH"
    );
    let mut request = f.request.clone();
    request.pairing_id = "tampered".into();
    assert_eq!(
        create_key_session_reply(
            &request,
            &request.profile_id,
            &f.browser_identity_public,
            &identity,
            &master,
            &mut cache,
            f.now,
            &SequenceEntropy::new(0x44)
        )
        .unwrap_err()
        .code,
        "INVALID_SIGNATURE"
    );
    let reply = create_key_session_reply(
        &f.request,
        &f.request.profile_id,
        &f.browser_identity_public,
        &identity,
        &master,
        &mut cache,
        f.now,
        &SequenceEntropy::new(0x44),
    )
    .unwrap();
    assert_eq!(
        create_key_session_reply(
            &f.request,
            &f.request.profile_id,
            &f.browser_identity_public,
            &identity,
            &master,
            &mut cache,
            f.now + 1.0,
            &SequenceEntropy::new(0x44)
        )
        .unwrap_err()
        .code,
        "REPLAYED"
    );
    assert_eq!(
        open_key_session_reply(
            &f.request,
            &reply,
            &decode(&f.browser_ephemeral_private),
            &f.desktop_identity_public,
            reply.expires_at
        )
        .unwrap_err()
        .code,
        "EXPIRED"
    );
    assert!(
        open_key_session_reply(
            &f.request,
            &reply,
            &decode(&f.browser_ephemeral_private),
            &f.desktop_identity_public,
            reply.expires_at - 0.5
        )
        .is_ok()
    );
    assert!(
        open_key_session_reply(
            &f.request,
            &reply,
            &decode(&f.browser_ephemeral_private),
            &f.desktop_identity_public,
            f.now - 60_000.0
        )
        .is_ok()
    );
    assert_eq!(
        open_key_session_reply(
            &f.request,
            &reply,
            &decode(&f.browser_ephemeral_private),
            &f.desktop_identity_public,
            f.now - 60_000.5
        )
        .unwrap_err()
        .code,
        "EXPIRED"
    );
    for mutation in 0..4 {
        let mut changed = reply.clone();
        match mutation {
            0 => changed.expires_at += 1.0,
            1 => changed.wrapped_key.push('A'),
            2 => changed.desktop_ephemeral_key = f.browser_identity_public.clone(),
            _ => {
                let mut signature = decode(&changed.signature);
                signature[0] ^= 1;
                changed.signature = encode_base64_url(&signature);
            }
        }
        assert_eq!(
            open_key_session_reply(
                &f.request,
                &changed,
                &decode(&f.browser_ephemeral_private),
                &f.desktop_identity_public,
                f.now
            )
            .unwrap_err()
            .code,
            "INVALID_SIGNATURE"
        );
    }
    // Authenticate a reply with corrupt ciphertext: verification succeeds, AEAD fails.
    let mut changed = reply.clone();
    let mut wrapped = decode(&changed.wrapped_key);
    wrapped[20] ^= 1;
    changed.wrapped_key = encode_base64_url(&wrapped);
    changed.signature = encode_base64_url(
        &sign_identity(&identity, &reply_signature_transcript(&f.request, &changed)).unwrap(),
    );
    assert_eq!(
        open_key_session_reply(
            &f.request,
            &changed,
            &decode(&f.browser_ephemeral_private),
            &f.desktop_identity_public,
            f.now
        )
        .unwrap_err()
        .code,
        "UNWRAP_FAILED"
    );
    let mut cache = NonceReplayCache::new(KEY_HANDOFF_TTL_MS);
    assert!(cache.accept("nonce", f.now));
    assert!(!cache.accept("nonce", f.now + KEY_HANDOFF_TTL_MS - 0.5));
    assert!(cache.accept("nonce", f.now + KEY_HANDOFF_TTL_MS));
}

#[test]
#[ignore = "Runs the genuine TypeScript reader; integrator: cargo test -p desktop-crypto --test handoff rust_reply_is_verified_and_opened_by_real_ts -- --ignored"]
fn rust_reply_is_verified_and_opened_by_real_ts() {
    let f = frozen();
    let private = decode(&f.desktop_identity_private);
    let master: [u8; 32] = decode(&f.master_key).try_into().unwrap();
    let reply = create_key_session_reply(
        &f.request,
        &f.request.profile_id,
        &f.browser_identity_public,
        &private,
        &master,
        &mut NonceReplayCache::default(),
        f.now,
        &SequenceEntropy::new(0x44),
    )
    .unwrap();
    let message = "Rust synthetic P-256 signature ☕";
    let signature = encode_base64_url(&sign_identity(&private, message.as_bytes()).unwrap());
    let generated = generate_identity_key_pair(&SequenceEntropy::new(0x55)).unwrap();
    let result = serde_json::json!({"request":f.request,"reply":reply,"message":message,"signature":signature,"identityPublic":generated.public_key,"identityPrivate":encode_base64_url(&generated.private_key)});
    let temp = tempfile::tempdir().unwrap();
    let filename = temp.path().join("rust-handoff.json");
    std::fs::write(&filename, json::bytes(&result)).unwrap();
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let script = "const { verifyRustHandoff } = await import('./scripts/rust-fixtures/handoff.ts'); await verifyRustHandoff(process.env.DESKTOP_HANDOFF_FILE);";
    let output = std::process::Command::new("node")
        .args(["--import", "tsx", "--input-type=module", "-e", script])
        .env("DESKTOP_HANDOFF_FILE", &filename)
        .current_dir(root)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(decode_base64_url(&signature).unwrap().len(), 64);
}
