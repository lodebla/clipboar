mod common;
use clipboard_manager_host::{json, mailbox};
use common::*;
use desktop_crypto::{decode_base64_url, mailbox_seal::*};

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
