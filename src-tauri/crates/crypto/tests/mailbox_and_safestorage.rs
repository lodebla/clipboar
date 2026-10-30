mod common;
use clipboard_manager_host::{json, mailbox};
use common::*;
use desktop_contracts::ports::KeyStore;
use desktop_crypto::{decode_base64_url, mailbox_seal::*, windows_key_store::*};
use std::sync::Arc;

#[test]
fn genuine_ts_x25519_derivation_open_and_host_seal_are_compatible() {
    let f = value("sealed-mailbox/frozen.json");
    let profile = f["profileId"].as_str().unwrap();
    let key: [u8; 32] = decode_base64_url(f["mailboxKey"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let keys = derive_mailbox_sealing_keys(&key).unwrap();
    assert_eq!(
        keys.private_key.to_vec(),
        decode_base64_url(f["recipientPrivateKey"].as_str().unwrap()).unwrap()
    );
    assert_eq!(
        keys.public_key.to_vec(),
        decode_base64_url(f["recipientPublicKey"].as_str().unwrap()).unwrap()
    );
    let sealed = bytes("sealed-mailbox/operation.sealed");
    let plaintext = bytes("sealed-mailbox/operation.plain.json");
    assert_eq!(
        *open_mailbox_record(profile, &keys, &sealed).unwrap(),
        plaintext
    );
    assert!(!sealed.ends_with(b"\n"));
    assert!(!plaintext.ends_with(b"\n"));
    let fields: Vec<_> = json::parse(&sealed)
        .unwrap()
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    assert_eq!(
        fields,
        [
            "format",
            "version",
            "profileId",
            "ephemeralKey",
            "nonce",
            "ciphertext"
        ]
    );
    let host = seal_mailbox_record(profile, &keys.public_key, &plaintext).unwrap();
    assert_eq!(
        *open_mailbox_record(profile, &keys, &host).unwrap(),
        plaintext
    );
    assert_eq!(
        mailbox::sealed_name(
            profile,
            f["actorId"].as_str().unwrap(),
            f["operationId"].as_str().unwrap()
        ),
        f["sealedName"].as_str().unwrap()
    );
    let plain_name = format!(
        "{}/{}.json",
        mailbox::safe_segment(f["actorId"].as_str().unwrap()),
        mailbox::safe_segment(f["operationId"].as_str().unwrap())
    );
    assert_eq!(plain_name, f["plainName"].as_str().unwrap());
    assert!(open_mailbox_record("wrong-profile", &keys, &sealed).is_err());
    assert!(
        open_mailbox_record(
            profile,
            &derive_mailbox_sealing_keys(&[0xff; 32]).unwrap(),
            &sealed
        )
        .is_err()
    );
    for mutation in 0..9 {
        let mut changed = json::parse(&sealed).unwrap();
        match mutation {
            0 => {
                changed["extra"] = true.into();
            }
            1 => {
                changed.as_object_mut().unwrap().shift_remove("nonce");
            }
            2 => changed["version"] = 2.into(),
            3 => changed["format"] = "wrong-format".into(),
            4 => changed["ephemeralKey"] = desktop_crypto::encode_base64_url(&[0; 32]).into(),
            5 => changed["nonce"] = "AA".into(),
            6 => changed["ciphertext"] = "AA".into(),
            7 => {
                let mut data = decode_base64_url(changed["ciphertext"].as_str().unwrap()).unwrap();
                data[0] ^= 1;
                changed["ciphertext"] = desktop_crypto::encode_base64_url(&data).into();
            }
            _ => changed["profileId"] = "".into(),
        }
        assert!(
            open_mailbox_record(profile, &keys, &json::bytes(&changed)).is_err(),
            "mutation {mutation}"
        );
    }
    assert!(open_mailbox_record(profile, &keys, &[0xff, 0xfe]).is_err());
}

#[test]
fn real_ts_safestorage_adapter_bytes_and_local_state_unwrap_path_match() {
    let f = value("envelopes/fixtures.json");
    let safe = &f["safeStorage"];
    let key: [u8; 32] = decode_base64_url(safe["key"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let nonce: [u8; 12] = decode_base64_url(safe["nonce"].as_str().unwrap())
        .unwrap()
        .try_into()
        .unwrap();
    let expected = decode_base64_url(safe["value"].as_str().unwrap()).unwrap();
    let purpose = safe["purpose"].as_str().unwrap();
    let blob = bytes("envelopes/safe-storage.v10");
    assert_eq!(
        encode_safe_storage_v10(&key, purpose, &expected, &nonce).unwrap(),
        blob
    );
    assert_eq!(
        *decode_safe_storage_v10(&key, purpose, &blob).unwrap(),
        expected
    );
    assert!(decode_safe_storage_v10(&key, "other-purpose", &blob).is_err());
    assert!(decode_safe_storage_v10(&[0xff; 32], purpose, &blob).is_err());
    let mut changed = blob.clone();
    changed[0] = b'x';
    assert!(decode_safe_storage_v10(&key, purpose, &changed).is_err());
    let mut changed = blob.clone();
    changed[20] ^= 1;
    assert!(decode_safe_storage_v10(&key, purpose, &changed).is_err());
    for end in [0, 3, 14, 28] {
        assert!(decode_safe_storage_v10(&key, purpose, &blob[..end]).is_err());
    }
    let local = bytes("envelopes/safe-storage-local-state.json");
    assert_eq!(
        *unwrap_local_state_key(&local, |blob| {
            assert_eq!(blob, b"synthetic-protected-os-key");
            Ok(key.to_vec())
        })
        .unwrap(),
        key
    );
    assert!(unwrap_local_state_key(b"{}", |_| panic!("must not call DPAPI")).is_err());
    assert!(unwrap_local_state_key(&local, |_| Ok(vec![0; 31])).is_err());
    assert!(
        unwrap_local_state_key(&local, |_| Err(desktop_contracts::DesktopError::new(
            "CORRUPT_WINDOWS_KEY_BLOB",
            "synthetic failure"
        )))
        .is_err()
    );
}

#[cfg(not(windows))]
#[tokio::test]
async fn production_key_stores_fail_closed_on_linux_even_with_valid_fixture_data() {
    let unavailable = UnavailableKeyStore;
    assert!(!unavailable.available());
    assert_eq!(
        unavailable
            .protect("purpose", &[1; 32])
            .await
            .unwrap_err()
            .code,
        "WINDOWS_KEY_STORE_UNAVAILABLE"
    );
    assert_eq!(
        unavailable
            .unprotect("purpose", &[1; 60])
            .await
            .unwrap_err()
            .code,
        "WINDOWS_KEY_STORE_UNAVAILABLE"
    );
    assert_eq!(
        LegacySafeStorageKeyStore::open_existing(
            &fixture("envelopes/safe-storage-local-state.json"),
            Arc::new(SequenceEntropy::new(1))
        )
        .err()
        .unwrap()
        .code,
        "WINDOWS_KEY_STORE_UNAVAILABLE"
    );
}

#[cfg(windows)]
#[tokio::test]
#[ignore = "Same-user Windows Electron/Rust cross-read; set DESKTOP_SAFESTORAGE_LOCAL_STATE and DESKTOP_SAFESTORAGE_BLOB"]
async fn native_windows_reads_electron_and_writes_a_v10_blob_for_electron() {
    let local = std::path::PathBuf::from(
        std::env::var_os("DESKTOP_SAFESTORAGE_LOCAL_STATE")
            .expect("Electron private userData Local State"),
    );
    let blob = std::path::PathBuf::from(
        std::env::var_os("DESKTOP_SAFESTORAGE_BLOB").expect("Electron same-user fixture blob"),
    );
    let purpose = std::env::var("DESKTOP_SAFESTORAGE_PURPOSE").unwrap();
    let store =
        LegacySafeStorageKeyStore::open_existing(&local, Arc::new(desktop_crypto::OsEntropy))
            .unwrap();
    let value = store
        .unprotect(&purpose, &std::fs::read(&blob).unwrap())
        .await
        .unwrap();
    assert_eq!(value, [0x77; 32]);
    std::fs::write(
        blob.with_extension("rust-v10"),
        store.protect(&purpose, &value).await.unwrap(),
    )
    .unwrap();
}
