use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use clipboard_manager_host::{
    endpoint::Descriptor,
    json, link, mailbox,
    protocol::{self, ChunkAssembler, FrameReader, MAX_FRAME},
};
use hkdf::Hkdf;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Cursor, Read},
    path::PathBuf,
};
use x25519_dalek::{PublicKey, StaticSecret};

fn fixtures() -> Value {
    serde_json::from_str(include_str!("fixtures/typescript-parity.json")).unwrap()
}
fn from_hex(value: &str) -> Vec<u8> {
    (0..value.len())
        .step_by(2)
        .map(|n| u8::from_str_radix(&value[n..n + 2], 16).unwrap())
        .collect()
}
fn operation() -> Value {
    serde_json::from_str(fixtures()["plainMailbox"]["bytesUtf8"].as_str().unwrap()).unwrap()
}
struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("clipboard-rust-test-{}", protocol::new_id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn descriptor(&self, mode: &str, quota: u64) -> Descriptor {
        Descriptor {
            profile_id: "fixture-profile".into(),
            profile_root: self.0.clone(),
            profile_mode: mode.into(),
            endpoint: "unused".into(),
            mailbox_public_key: None,
            quota,
        }
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn frame_encoding_matches_typescript_bytes() {
    let hello =
        json!({"protocolVersion":1,"id":"vector-0001","type":"HELLO","client":{"kind":"chrome"}});
    assert_eq!(
        protocol::encode_frame(&hello, MAX_FRAME).unwrap(),
        from_hex(fixtures()["helloFrameHex"].as_str().unwrap())
    );
}
struct ByteReader(Cursor<Vec<u8>>);
impl Read for ByteReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = buf.len().min(1);
        self.0.read(&mut buf[..count])
    }
}
#[test]
fn framing_handles_split_headers_bodies_and_adjacent_frames() {
    let hello = from_hex(fixtures()["helloFrameHex"].as_str().unwrap());
    let mut input = hello.clone();
    input.extend(hello);
    let mut reader = FrameReader::new(ByteReader(Cursor::new(input)), MAX_FRAME);
    for _ in 0..2 {
        assert_eq!(
            reader.next_frame().unwrap().unwrap().unwrap()["type"],
            "HELLO"
        );
    }
    assert_eq!(reader.next_frame().unwrap(), None);
}
#[test]
fn oversized_frame_is_reported_before_body_then_skipped_streamingly() {
    let hello = from_hex(fixtures()["helloFrameHex"].as_str().unwrap());
    let mut input = ((MAX_FRAME + 1) as u32).to_le_bytes().to_vec();
    input.resize(MAX_FRAME + 5, 0);
    input.extend(hello);
    let mut reader = FrameReader::new(Cursor::new(input), MAX_FRAME);
    assert_eq!(reader.next_frame().unwrap(), Some(Err("FRAME_TOO_LARGE")));
    assert_eq!(
        reader.next_frame().unwrap().unwrap().unwrap()["type"],
        "HELLO"
    );
    assert_eq!(reader.next_frame().unwrap(), None);
}
#[test]
fn malformed_json_and_invalid_utf8_do_not_desynchronize_frames() {
    let mut input = vec![1, 0, 0, 0, b'{', 1, 0, 0, 0, 0xff];
    input.extend(from_hex(fixtures()["helloFrameHex"].as_str().unwrap()));
    let mut reader = FrameReader::new(Cursor::new(input), MAX_FRAME);
    assert_eq!(reader.next_frame().unwrap(), Some(Err("MALFORMED_JSON")));
    assert_eq!(reader.next_frame().unwrap(), Some(Err("MALFORMED_JSON")));
    assert_eq!(
        reader.next_frame().unwrap().unwrap().unwrap()["type"],
        "HELLO"
    );
}
#[test]
fn partial_frame_eof_exits_without_emitting_a_spurious_error() {
    for input in [vec![1, 0], vec![2, 0, 0, 0, b'{']] {
        let mut reader = FrameReader::new(Cursor::new(input), MAX_FRAME);
        assert_eq!(reader.next_frame().unwrap(), None);
    }
}
#[test]
fn validation_matches_typescript_generated_vectors() {
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/typescript-validation.json")).unwrap();
    for vector in vectors {
        let parsed = protocol::parse_message(
            vector["value"].clone(),
            vector["direction"] == "to-host",
            false,
        );
        let result = match parsed {
            Ok(_) => "ok",
            Err(e) => e.code,
        };
        assert_eq!(
            result,
            vector["result"].as_str().unwrap(),
            "{}",
            vector["value"]
        );
    }
}
#[test]
fn operation_validation_normalizes_without_untrusted_extra_fields() {
    let mut op = operation();
    op["unexpected"] = json!("discarded");
    op["clock"]["unexpected"] = json!(true);
    op["encryptedBody"]["unexpected"] = json!(true);
    assert_eq!(protocol::parse_operation(op.clone()).unwrap(), operation());
    op["clock"]["actorId"] = json!("different");
    assert!(protocol::parse_operation(op).is_none());
}
#[test]
fn duplicate_operation_ids_and_plaintext_in_encrypted_profiles_are_rejected() {
    let message = json!({"protocolVersion":1,"id":"push-0001","type":"PUSH_OPERATIONS","operations":[operation(),operation()]});
    assert_eq!(
        protocol::parse_message(message, true, false)
            .unwrap_err()
            .code,
        "INVALID_MESSAGE"
    );
    let message = json!({"protocolVersion":1,"id":"push-0001","type":"PUSH_OPERATIONS","operations":[operation()]});
    assert_eq!(
        protocol::parse_message(message, true, true)
            .unwrap_err()
            .code,
        "PLAINTEXT_IN_ENCRYPTED_PROFILE"
    );
}
#[test]
fn encrypted_operation_aad_nonce_and_auth_tag_are_validated() {
    let mut op = operation();
    op["encryptedBody"] = json!({"mode":"aes-256-gcm","keyVersion":1,"nonce":protocol::encode_base64(&[0;12]),"ciphertext":protocol::encode_base64(&[0;16]),"aad":{"profileId":"profile","recordType":"clip","recordId":"clip-fixture-1","schemaVersion":1}});
    assert!(protocol::parse_operation(op.clone()).is_some());
    for (key, value) in [
        ("nonce", json!("AA")),
        ("ciphertext", json!("AA")),
        ("keyVersion", json!(0)),
    ] {
        let mut bad = op.clone();
        bad["encryptedBody"][key] = value;
        assert!(protocol::parse_operation(bad).is_none());
    }
    op["encryptedBody"]["aad"]["recordType"] = json!("quick-slot");
    assert!(protocol::parse_operation(op).is_none());
}
#[test]
fn vectors_accept_proto_keys_without_losing_them() {
    let value:Value=serde_json::from_str(r#"{"protocolVersion":1,"id":"pull-0001","type":"PULL_OPERATIONS","since":{"__proto__":{"wallTime":1,"counter":0}},"limit":1}"#).unwrap();
    assert!(
        protocol::parse_message(value, true, false).unwrap()["since"]
            .get("__proto__")
            .is_some()
    );
}
#[test]
fn base64_decoder_matches_optional_padding_and_unused_bits() {
    assert_eq!(protocol::decode_base64("e30"), Some(b"{}".to_vec()));
    assert_eq!(protocol::decode_base64("e30="), Some(b"{}".to_vec()));
    assert_eq!(protocol::decode_base64("e31=="), Some(b"{}".to_vec()));
    for invalid in ["", "A", "A=A", "===", "a+b/", "e30==="] {
        assert!(protocol::decode_base64(invalid).is_none(), "{invalid}");
    }
}
#[test]
fn chunk_split_bytes_and_hashes_match_typescript_vectors() {
    let mut op = operation();
    op["fingerprint"] = json!("x".repeat(1_100_000));
    let input = json!({"protocolVersion":1,"id":"transfer-fixture","type":"PUSH_OPERATIONS","operations":[op]});
    assert_eq!(
        json::bytes(&input).len(),
        fixtures()["chunking"]["inputJsonBytes"].as_u64().unwrap() as usize
    );
    let mut n = 0;
    let frames = protocol::split_message(&input, || {
        n += 1;
        format!("chunk-{n:08}")
    })
    .unwrap();
    assert_eq!(frames.len(), 3);
    let mut assembler = ChunkAssembler::default();
    let mut result = None;
    for (index, frame) in frames.iter().enumerate() {
        let digest = format!("{:x}", Sha256::digest(&frame[4..]));
        assert_eq!(digest, fixtures()["chunking"]["chunkHashes"][index]);
        let value: Value = serde_json::from_slice(&frame[4..]).unwrap();
        assert!(frame.len() < MAX_FRAME);
        result = assembler.accept(&value["chunk"]).unwrap();
    }
    assert_eq!(result, Some(input));
}
#[test]
fn chunk_assembly_rejects_order_inconsistency_bad_base64_and_bad_json() {
    let mut a = ChunkAssembler::default();
    assert!(
        a.accept(&json!({"transferId":"transfer-1","index":1,"count":2,"data":"e30"}))
            .is_err()
    );
    assert_eq!(
        a.accept(&json!({"transferId":"transfer-1","index":0,"count":2,"data":"ew"})),
        Ok(None)
    );
    assert!(
        a.accept(&json!({"transferId":"transfer-2","index":1,"count":2,"data":"fQ"}))
            .is_err()
    );
    assert!(
        a.accept(&json!({"transferId":"transfer-1","index":0,"count":2,"data":"A"}))
            .is_err()
    );
    assert_eq!(
        a.accept(&json!({"transferId":"transfer-1","index":0,"count":2,"data":"ew"})),
        Ok(None)
    );
    assert!(
        a.accept(&json!({"transferId":"transfer-1","index":1,"count":2,"data":"ew"}))
            .is_err()
    );
}
#[test]
fn link_hmac_proof_matches_typescript_and_rejects_tampering() {
    let f = fixtures();
    let v = &f["hmac"];
    let secret = from_hex(v["secretHex"].as_str().unwrap());
    let server = v["serverNonce"].as_str().unwrap();
    let client = v["clientNonce"].as_str().unwrap();
    assert_eq!(
        link::proof(&secret, "client", server, client),
        v["clientProof"]
    );
    assert_eq!(
        link::proof(&secret, "server", server, client),
        v["serverProof"]
    );
    assert!(link::verify_proof(
        &secret,
        "server",
        server,
        client,
        v["serverProof"].as_str().unwrap()
    ));
    assert!(!link::verify_proof(
        &secret,
        "client",
        server,
        client,
        v["serverProof"].as_str().unwrap()
    ));
    assert!(!link::verify_proof(
        &secret,
        "server",
        client,
        server,
        v["serverProof"].as_str().unwrap()
    ));
}
#[test]
fn mailbox_names_match_typescript_fixture_and_windows_safe_segments() {
    let f = fixtures();
    for pair in f["safeSegments"].as_array().unwrap() {
        assert_eq!(mailbox::safe_segment(pair[0].as_str().unwrap()), pair[1]);
    }
    assert_eq!(
        mailbox::sealed_name("fixture-profile", "actor-fixture-1", "operation-fixture-1"),
        f["sealedMailbox"]["name"]
    );
    assert_ne!(mailbox::safe_segment("Clip"), mailbox::safe_segment("clip"));
    assert!(mailbox::safe_segment(&"a".repeat(121)).starts_with("%H"));
}
#[test]
fn plain_mailbox_matches_typescript_bytes_and_resends_are_immutable() {
    let temp = Temp::new();
    let descriptor = temp.descriptor("plain", 1 << 20);
    mailbox::write_operations(&descriptor, &[operation()]).unwrap();
    let path = temp
        .0
        .join("mailbox")
        .join(fixtures()["plainMailbox"]["relativeName"].as_str().unwrap());
    let bytes = fs::read(&path).unwrap();
    assert_eq!(
        bytes,
        fixtures()["plainMailbox"]["bytesUtf8"]
            .as_str()
            .unwrap()
            .as_bytes()
    );
    let mut resent = operation();
    resent["encryptedBody"]["body"] = json!("changed");
    mailbox::write_operations(&descriptor, &[resent]).unwrap();
    assert_eq!(fs::read(path).unwrap(), bytes);
}
#[test]
fn mailbox_quota_is_checked_for_whole_batch_and_recovers_after_drain() {
    let temp = Temp::new();
    let mut descriptor = temp.descriptor("plain", 1);
    assert!(matches!(
        mailbox::write_operations(&descriptor, &[operation()]),
        Err(mailbox::MailboxError::Full)
    ));
    assert!(!temp.0.join("mailbox/incoming").exists());
    descriptor.quota = 1 << 20;
    mailbox::write_operations(&descriptor, &[operation()]).unwrap();
    fs::remove_dir_all(temp.0.join("mailbox/incoming")).unwrap();
    mailbox::write_operations(&descriptor, &[operation()]).unwrap();
}
#[test]
fn cached_plain_writer_cannot_publish_after_encryption_cutover() {
    let temp = Temp::new();
    fs::write(
        temp.0.join("manifest.json"),
        br#"{"cipherSuite":"aes-256-gcm"}"#,
    )
    .unwrap();
    assert!(matches!(
        mailbox::write_operations(&temp.descriptor("plain", 1 << 20), &[operation()]),
        Err(mailbox::MailboxError::Busy)
    ));
    assert!(!temp.0.join("mailbox/incoming").exists());
}
#[test]
fn dead_pid_admission_lock_is_reclaimed_and_removed_after_write() {
    let temp = Temp::new();
    fs::create_dir(temp.0.join("mailbox")).unwrap();
    fs::write(temp.0.join("mailbox/.admission.lock"), "2147483647").unwrap();
    mailbox::write_operations(&temp.descriptor("plain", 1 << 20), &[operation()]).unwrap();
    assert!(!temp.0.join("mailbox/.admission.lock").exists());
}
fn open_sealed(record: &[u8], private: &[u8], public: &[u8]) -> Vec<u8> {
    let value: Value = serde_json::from_slice(record).unwrap();
    let ephemeral: [u8; 32] = protocol::decode_base64(value["ephemeralKey"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let private = StaticSecret::from(<[u8; 32]>::try_from(private).unwrap());
    let shared = private.diffie_hellman(&PublicKey::from(ephemeral));
    let mut salt = ephemeral.to_vec();
    salt.extend(public);
    let mut key = [0; 32];
    Hkdf::<Sha256>::new(Some(&salt), shared.as_bytes())
        .expand(b"clipboard-manager/mailbox-seal/v1/aes-256-gcm", &mut key)
        .unwrap();
    let nonce = protocol::decode_base64(value["nonce"].as_str().unwrap()).unwrap();
    let ciphertext = protocol::decode_base64(value["ciphertext"].as_str().unwrap()).unwrap();
    let aad = format!(
        "clipboard-manager-sealed-mailbox/1/{}",
        value["profileId"].as_str().unwrap()
    );
    Aes256Gcm::new_from_slice(&key)
        .unwrap()
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: aad.as_bytes(),
            },
        )
        .unwrap()
}
#[test]
fn typescript_sealed_mailbox_fixture_opens_with_rust_crypto() {
    let f = fixtures();
    let v = &f["sealedMailbox"];
    let opened = open_sealed(
        v["bytesUtf8"].as_str().unwrap().as_bytes(),
        &from_hex(v["recipientPrivateHex"].as_str().unwrap()),
        &from_hex(v["recipientPublicHex"].as_str().unwrap()),
    );
    assert_eq!(
        opened,
        f["plainMailbox"]["bytesUtf8"].as_str().unwrap().as_bytes()
    );
}
#[test]
fn rust_sealed_records_use_exact_envelope_fields_and_hide_identifiers() {
    let f = fixtures();
    let v = &f["sealedMailbox"];
    let public: [u8; 32] = from_hex(v["recipientPublicHex"].as_str().unwrap())
        .try_into()
        .unwrap();
    let temp = Temp::new();
    let mut descriptor = temp.descriptor("encrypted", 1 << 20);
    descriptor.mailbox_public_key = Some(public);
    mailbox::write_operations(&descriptor, &[operation()]).unwrap();
    let bytes = fs::read(
        temp.0
            .join("mailbox/incoming")
            .join(v["name"].as_str().unwrap()),
    )
    .unwrap();
    let text = std::str::from_utf8(&bytes).unwrap();
    for secret in [
        "operation-fixture-1",
        "actor-fixture-1",
        "clip-fixture-1",
        "mailbox-vector",
    ] {
        assert!(!text.contains(secret));
    }
    let record: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(record.as_object().unwrap().len(), 6);
    assert_eq!(
        open_sealed(
            &bytes,
            &from_hex(v["recipientPrivateHex"].as_str().unwrap()),
            &public
        ),
        f["plainMailbox"]["bytesUtf8"].as_str().unwrap().as_bytes()
    );
}
#[test]
fn javascript_json_number_format_and_integer_key_order_are_preserved() {
    let value: Value =
        serde_json::from_str(r#"{"02":2,"2":2,"1":1,"body":[1.0,0.000001,1e-7,-0.0]}"#).unwrap();
    assert_eq!(
        String::from_utf8(json::bytes(&value)).unwrap(),
        r#"{"1":1,"2":2,"02":2,"body":[1,0.000001,1e-7,0]}"#
    );
}
#[test]
fn endpoint_descriptor_is_strict_and_requires_encrypted_recipient_key() {
    let temp = Temp::new();
    let mut value = json!({"schemaVersion":1,"profileId":"p","profileRoot":temp.0,"profileMode":"plain","endpoint":"socket","mailboxQuotaBytes":1});
    assert!(Descriptor::parse(value.clone()).is_some());
    value["extra"] = json!(1);
    assert!(Descriptor::parse(value.clone()).is_none());
    value.as_object_mut().unwrap().remove("extra");
    value["profileMode"] = json!("encrypted");
    assert!(Descriptor::parse(value.clone()).is_none());
    value["mailboxPublicKey"] = json!(protocol::encode_base64(&[1; 32]));
    assert!(Descriptor::parse(value).is_some());
}

#[test]
fn opaque_utf16_ids_and_json_roundtrips_match_typescript_fixtures() {
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/typescript-utf16.json")).unwrap();
    for vector in vectors {
        let wire = vector["json"].as_str().unwrap();
        let parsed = json::parse(wire.as_bytes()).unwrap();
        let value = parsed.as_str().unwrap();
        assert_eq!(json::bytes(&parsed), wire.as_bytes());
        assert_eq!(mailbox::safe_segment(value), vector["segment"]);
        assert_eq!(mailbox::sealed_name("p", value, "op"), vector["sealedName"]);
    }
}
#[test]
fn frame_decoder_ignores_utf8_bom_like_textdecoder() {
    let mut body = b"\xEF\xBB\xBF".to_vec();
    body.extend_from_slice(
        br#"{"protocolVersion":1,"id":"hello-0001","type":"HELLO","client":{"kind":"probe"}}"#,
    );
    let mut frame = (body.len() as u32).to_le_bytes().to_vec();
    frame.extend(body);
    let mut reader = FrameReader::new(Cursor::new(frame), MAX_FRAME);
    assert_eq!(
        reader.next_frame().unwrap().unwrap().unwrap()["type"],
        "HELLO"
    );
}
#[test]
fn valid_json_beyond_serde_default_nesting_limit_remains_valid() {
    let wire = format!("{}0{}", "[".repeat(300), "]".repeat(300));
    let parsed = json::parse(wire.as_bytes()).unwrap();
    assert_eq!(json::bytes(&parsed), wire.as_bytes());
}
#[test]
fn json_at_the_nesting_limit_can_be_normalized_serialized_and_dropped() {
    let wire = format!("{}0.0{}", "[".repeat(512), "]".repeat(512));
    let parsed = json::parse(wire.as_bytes()).unwrap();
    let expected = format!("{}0{}", "[".repeat(512), "]".repeat(512));
    assert_eq!(json::bytes(&parsed), expected.as_bytes());
}

#[test]
fn excessive_json_nesting_is_rejected_before_recursive_value_operations() {
    let wire = format!("{}0{}", "[".repeat(513), "]".repeat(513));
    let mut frame = (wire.len() as u32).to_le_bytes().to_vec();
    frame.extend_from_slice(wire.as_bytes());
    frame.extend(from_hex(fixtures()["helloFrameHex"].as_str().unwrap()));
    let mut reader = FrameReader::new(Cursor::new(frame), MAX_FRAME);
    assert_eq!(reader.next_frame().unwrap(), Some(Err("INVALID_MESSAGE")));
    assert_eq!(
        reader.next_frame().unwrap().unwrap().unwrap()["type"],
        "HELLO"
    );
}

#[test]
fn excessive_object_nesting_and_deep_invalid_utf8_are_rejected_safely() {
    let object = format!("{}0{}", r#"{"a":"#.repeat(513), "}".repeat(513));
    assert_eq!(
        json::parse(object.as_bytes()),
        Err(json::ParseError::NestingTooDeep)
    );
    let mut invalid_utf8 = "[".repeat(513).into_bytes();
    invalid_utf8.extend_from_slice(b"\"\xFF\"");
    invalid_utf8.extend_from_slice("]".repeat(513).as_bytes());
    assert_eq!(
        json::parse(&invalid_utf8),
        Err(json::ParseError::MalformedJson)
    );
}

#[test]
fn json_depth_scan_ignores_brackets_and_escaped_quotes_inside_strings() {
    let literal = format!("{}{}", r#"\"["#.repeat(600), r#"\\{}"#.repeat(600));
    let wire = format!(r#"["{literal}"]"#);
    let parsed = json::parse(wire.as_bytes()).unwrap();
    assert_eq!(json::bytes(&parsed), wire.as_bytes());
}

#[test]
fn malformed_deep_json_still_reports_malformed_json() {
    let wire = "[".repeat(200_000);
    let mut frame = (wire.len() as u32).to_le_bytes().to_vec();
    frame.extend_from_slice(wire.as_bytes());
    let mut reader = FrameReader::new(Cursor::new(frame), MAX_FRAME);
    assert_eq!(reader.next_frame().unwrap(), Some(Err("MALFORMED_JSON")));
}

#[test]
fn live_pid_keeps_an_old_admission_lock_and_times_out_without_stealing() {
    let temp = Temp::new();
    fs::create_dir(temp.0.join("mailbox")).unwrap();
    let lock = temp.0.join("mailbox/.admission.lock");
    fs::write(&lock, std::process::id().to_string()).unwrap();
    let file = fs::OpenOptions::new().write(true).open(&lock).unwrap();
    file.set_times(
        fs::FileTimes::new()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60)),
    )
    .unwrap();
    let start = std::time::Instant::now();
    assert!(matches!(
        mailbox::write_operations(&temp.descriptor("plain", 1 << 20), &[operation()]),
        Err(mailbox::MailboxError::Busy)
    ));
    assert!(start.elapsed() >= std::time::Duration::from_secs(5));
    assert!(lock.exists());
    assert!(!temp.0.join("mailbox/incoming").exists());
}
#[test]
fn stale_unowned_admission_lock_is_reclaimed() {
    let temp = Temp::new();
    fs::create_dir(temp.0.join("mailbox")).unwrap();
    let lock = temp.0.join("mailbox/.admission.lock");
    fs::write(&lock, b"").unwrap();
    let file = fs::OpenOptions::new().write(true).open(&lock).unwrap();
    file.set_times(
        fs::FileTimes::new()
            .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(31)),
    )
    .unwrap();
    mailbox::write_operations(&temp.descriptor("plain", 1 << 20), &[operation()]).unwrap();
    assert!(!lock.exists());
}
#[test]
fn concurrent_writers_do_not_over_admit_mailbox_quota() {
    let temp = Temp::new();
    let mut op = operation();
    op["operationId"] = json!("operation-0");
    let bytes = json::bytes(&op).len() as u64;
    let descriptor = temp.descriptor("plain", bytes * 4);
    let threads: Vec<_> = (0..8)
        .map(|index| {
            let descriptor = descriptor.clone();
            let mut op = op.clone();
            op["operationId"] = json!(format!("operation-{index}"));
            std::thread::spawn(move || mailbox::write_operations(&descriptor, &[op]))
        })
        .collect();
    let success = threads
        .into_iter()
        .map(|thread| thread.join().unwrap())
        .filter(Result::is_ok)
        .count();
    assert_eq!(success, 4);
    let files: Vec<_> = fs::read_dir(temp.0.join("mailbox/incoming/actor-fixture-1"))
        .unwrap()
        .map(|entry| entry.unwrap())
        .collect();
    assert_eq!(files.len(), 4);
    assert_eq!(
        files
            .iter()
            .map(|file| file.metadata().unwrap().len())
            .sum::<u64>(),
        descriptor.quota
    );
}

#[test]
fn whitespace_validation_matches_javascript_trim_not_rust_white_space() {
    // Vectors produced with Node's value.trim().length > 0.
    for (actor, valid) in [
        ("\u{FEFF}", false),
        ("\u{0085}", true),
        (" \t\n", false),
        ("x", true),
    ] {
        let value = json!({"protocolVersion":1,"id":"hello-0001","type":"HELLO","client":{"kind":"chrome","actorId":actor}});
        assert_eq!(protocol::parse_message(value, true, false).is_ok(), valid);
    }
}

#[test]
fn operation_normalization_moves_large_payload_storage_without_copying() {
    let mut op = operation();
    op["encryptedBody"]["body"]["content"] = Value::String("x".repeat(1_500_000));
    let before = op["encryptedBody"]["body"]["content"]
        .as_str()
        .unwrap()
        .as_ptr();
    let parsed = protocol::parse_operation(op).unwrap();
    assert_eq!(
        before,
        parsed["encryptedBody"]["body"]["content"]
            .as_str()
            .unwrap()
            .as_ptr()
    );
    let mut op = operation();
    op["encryptedBody"] = json!({"mode":"aes-256-gcm","keyVersion":1,"nonce":protocol::encode_base64(&[0;12]),"aad":{"profileId":"profile","recordType":"clip","recordId":"clip-fixture-1","schemaVersion":1}});
    op["encryptedBody"]["ciphertext"] = Value::String(protocol::encode_base64(&vec![0; 1_500_000]));
    let before = op["encryptedBody"]["ciphertext"].as_str().unwrap().as_ptr();
    let parsed = protocol::parse_operation(op).unwrap();
    assert_eq!(
        before,
        parsed["encryptedBody"]["ciphertext"]
            .as_str()
            .unwrap()
            .as_ptr()
    );
}
