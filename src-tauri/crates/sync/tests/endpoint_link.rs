mod common;
use clipboard_manager_host::{
    endpoint::Descriptor,
    json, link,
    protocol::{self, FrameReader},
};
use common::*;
use desktop_sync::{
    endpoint::{self, EndpointPlatform, NativeSecretProtector, SecretProtector},
    local_link::{MAX_LINK_FRAME_BYTES, valid_link_message},
};
use serde_json::{Value, json as value};
use std::{
    collections::HashMap,
    io::{Cursor, Read},
    path::{Path, PathBuf},
};

#[test]
#[cfg(unix)]
fn endpoint_derivation_and_config_paths_match_actual_ts_vectors() {
    for case in fixture_value("sync-endpoint/endpoints.json")
        .as_array()
        .unwrap()
    {
        let platform = if case["platform"] == "win32" {
            EndpointPlatform::Windows
        } else {
            EndpointPlatform::Unix
        };
        let actual = endpoint::desktop_link_endpoint(
            platform,
            Path::new(case["configDir"].as_str().unwrap()),
            Path::new(case["profileRoot"].as_str().unwrap()),
            Path::new("/fixture"),
        );
        assert_eq!(actual, case["endpoint"].as_str().unwrap());
    }
    for case in fixture_value("sync-endpoint/config-directories.json")
        .as_array()
        .unwrap()
    {
        let platform = if case["platform"] == "win32" {
            EndpointPlatform::Windows
        } else {
            EndpointPlatform::Unix
        };
        let env: HashMap<String, String> = serde_json::from_value(case["env"].clone()).unwrap();
        assert_eq!(
            endpoint::native_host_config_dir(
                platform,
                &env,
                Path::new(case["homeDir"].as_str().unwrap()),
                Path::new("/fixture")
            ),
            PathBuf::from(case["directory"].as_str().unwrap())
        );
    }
    assert_eq!(
        endpoint::resolve_path(Path::new("folder/../Profile"), Path::new("/fixture/root")),
        PathBuf::from("/fixture/root/Profile")
    );
}

#[tokio::test]
async fn descriptors_use_ts_pretty_json_and_one_lf_with_exact_field_order() {
    let temporary = tempfile::tempdir().unwrap();
    for (file, mode, key) in [
        ("plain.json", "plain", None),
        ("encrypted.json", "encrypted", Some([7; 32])),
    ] {
        let descriptor = Descriptor {
            profile_id: "fixture-profile".into(),
            profile_root: "/fixture/profile".into(),
            profile_mode: mode.into(),
            endpoint: "/fixture/cfg/desktop-fixture.sock".into(),
            mailbox_public_key: key,
            quota: endpoint::MAILBOX_QUOTA_BYTES,
        };
        endpoint::write_desktop_endpoint(temporary.path(), &descriptor)
            .await
            .unwrap();
        let bytes = std::fs::read(temporary.path().join(endpoint::DESKTOP_ENDPOINT_FILE)).unwrap();
        assert_eq!(bytes, fixture(&format!("sync-endpoint/{file}")));
        assert!(bytes.ends_with(b"\n"));
        assert!(!bytes.ends_with(b"\n\n"));
    }
}

#[tokio::test]
async fn secret_is_raw_bytes_or_raw_dpapi_and_is_cross_readable_by_native_host() {
    let temporary = tempfile::tempdir().unwrap();
    let secret: [u8; 32] = std::array::from_fn(|i| i as u8);
    endpoint::write_link_secret(temporary.path(), &secret, &NativeSecretProtector)
        .await
        .unwrap();
    assert_eq!(
        &*endpoint::read_link_secret(temporary.path(), &NativeSecretProtector)
            .await
            .unwrap(),
        &secret
    );
    assert_eq!(
        clipboard_manager_host::endpoint::read_secret(temporary.path()).unwrap(),
        secret
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = temporary.path().join(endpoint::DESKTOP_LINK_SECRET_FILE);
        assert_eq!(
            std::fs::read(&file).unwrap(),
            fixture("sync-endpoint/desktop-link.secret")
        );
        assert_eq!(
            std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(NativeSecretProtector.kind(), "file-permissions");
    }
    #[cfg(windows)]
    {
        assert_eq!(NativeSecretProtector.kind(), "dpapi");
        assert_eq!(
            endpoint::LINK_SECRET_ENTROPY,
            b"clipboard-manager/desktop-link/v1"
        );
    }
    std::fs::write(
        temporary.path().join(endpoint::DESKTOP_LINK_SECRET_FILE),
        b"not-a-secret",
    )
    .unwrap();
    assert!(
        endpoint::read_link_secret(temporary.path(), &NativeSecretProtector)
            .await
            .is_none()
    );
}

#[test]
fn hmac_proofs_match_ts_and_do_not_accept_role_nonce_or_signature_substitution() {
    let vector = fixture_value("sync-link/proofs.json");
    let secret = protocol::decode_base64(vector["secret"].as_str().unwrap()).unwrap();
    let server = vector["serverNonce"].as_str().unwrap();
    let client = vector["clientNonce"].as_str().unwrap();
    let proof = vector["clientProof"].as_str().unwrap();
    assert_eq!(link::proof(&secret, "client", server, client), proof);
    assert_eq!(
        link::proof(&secret, "server", server, client),
        vector["serverProof"]
    );
    assert!(link::verify_proof(&secret, "client", server, client, proof));
    assert!(!link::verify_proof(
        &secret, "server", server, client, proof
    ));
    assert!(!link::verify_proof(
        &secret, "client", client, server, proof
    ));
    assert!(!link::verify_proof(
        &[9; 32], "client", server, client, proof
    ));
    assert!(!link::verify_proof(
        &secret,
        "client",
        server,
        client,
        &proof[..42]
    ));
}

#[test]
fn strict_link_schemas_match_ts_including_deadline_number_rules() {
    for vector in fixture_value("sync-link/messages.json").as_array().unwrap() {
        assert_eq!(
            valid_link_message(&vector["input"]),
            vector["valid"].as_bool().unwrap()
        );
    }
}

#[test]
fn operation_and_native_ack_numeric_domains_match_the_frozen_ts_protocol() {
    for case in fixture_value("sync-link/numeric-domains.json")
        .as_array()
        .unwrap()
    {
        assert_eq!(
            protocol::parse_operation(case["operation"].clone()).is_some(),
            case["operationAccepted"].as_bool().unwrap()
        );
        assert_eq!(
            protocol::parse_message(case["ack"].clone(), false, false).is_ok(),
            case["ackAccepted"].as_bool().unwrap()
        );
    }
}

struct SplitReader<R>(R);
impl<R: Read> Read for SplitReader<R> {
    fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
        let limit = output.len().min(1);
        self.0.read(&mut output[..limit])
    }
}
#[test]
fn native_frame_reader_handles_split_headers_unicode_and_coalesced_frames() {
    let mut bytes = fixture("sync-link/request.frame");
    let request = FrameReader::new(Cursor::new(&bytes), MAX_LINK_FRAME_BYTES)
        .next_frame()
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(request["requestId"], "request-0001");
    assert_eq!(
        protocol::encode_frame(&request, MAX_LINK_FRAME_BYTES).unwrap(),
        bytes
    );
    let event = value!({"link":1,"type":"event","message":{"content":"è😀"}});
    bytes.extend(protocol::encode_frame(&event, MAX_LINK_FRAME_BYTES).unwrap());
    let mut reader = FrameReader::new(SplitReader(Cursor::new(bytes)), MAX_LINK_FRAME_BYTES);
    assert_eq!(reader.next_frame().unwrap().unwrap().unwrap(), request);
    assert_eq!(reader.next_frame().unwrap().unwrap().unwrap(), event);
    assert!(reader.next_frame().unwrap().is_none());
    let encoded = json::bytes(&event);
    assert!(encoded.len() > String::from_utf8(encoded.clone()).unwrap().chars().count());
}

#[test]
fn frame_limits_bad_json_and_host_chunking_are_not_reimplemented() {
    let mut bytes = ((MAX_LINK_FRAME_BYTES + 1) as u32).to_le_bytes().to_vec();
    let mut reader = FrameReader::new(Cursor::new(&bytes), MAX_LINK_FRAME_BYTES);
    assert_eq!(reader.next_frame().unwrap(), Some(Err("FRAME_TOO_LARGE")));
    bytes = vec![1, 0, 0, 0, b'{'];
    assert_eq!(
        FrameReader::new(Cursor::new(bytes), MAX_LINK_FRAME_BYTES)
            .next_frame()
            .unwrap(),
        Some(Err("MALFORMED_JSON"))
    );
    let value = value!({"protocolVersion":1,"id":"message-chunked","type":"PUSH_OPERATIONS","operations":[],"testPadding":"x".repeat(protocol::MAX_FRAME)});
    let parts = protocol::split_message(&value, protocol::new_id).unwrap();
    assert!(parts.len() >= 2);
    let mut assembler = protocol::ChunkAssembler::default();
    let mut completed: Option<Value> = None;
    for part in parts {
        let frame = FrameReader::new(Cursor::new(part), protocol::MAX_FRAME)
            .next_frame()
            .unwrap()
            .unwrap()
            .unwrap();
        completed = assembler.accept(&frame["chunk"]).unwrap();
    }
    assert_eq!(completed.unwrap(), value);
}

#[test]
#[cfg(windows)]
fn windows_descriptor_preserves_lone_utf16_paths_without_leaking_codec_markers() {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    let units = [
        b'C' as u16,
        b':' as u16,
        b'\\' as u16,
        b'p' as u16,
        0xD800,
        0xFDD0,
    ];
    let root = PathBuf::from(std::ffi::OsString::from_wide(&units));
    let descriptor = Descriptor {
        profile_id: "fixture-profile".into(),
        profile_root: root,
        profile_mode: "plain".into(),
        endpoint: r"\\.\pipe\fixture".into(),
        mailbox_public_key: None,
        quota: endpoint::MAILBOX_QUOTA_BYTES,
    };
    let bytes = json::pretty_bytes(&endpoint::descriptor_value(&descriptor));
    assert!(bytes.windows(6).any(|part| part == b"\\ud800"));
    let parsed = Descriptor::parse(json::parse(&bytes).unwrap()).unwrap();
    assert_eq!(
        parsed
            .profile_root
            .as_os_str()
            .encode_wide()
            .collect::<Vec<_>>(),
        units
    );
}
