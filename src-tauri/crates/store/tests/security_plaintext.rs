mod support;

use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD}};
use desktop_contracts::{ports::{HistoryStore, ThumbnailGenerator}, *};
use desktop_contracts::{link_preview::LinkPreview, sync::{Revision, SyncEnvelope, SyncOperationKind}};
use desktop_crypto::{
    ProfileCrypto,
    clip_id::{clip_id_for, derive_clip_id_key, PLAIN_CLIP_ID_KEY},
};
use desktop_store::{
    FailPoint, FileHistoryStore, ThumbnailOptions, load_crypto_profile_metadata_from_manifest,
    mailbox::{self, MailboxNamespace, MailboxStorage},
};
use serde_json::json;
use std::{fs, path::{Path, PathBuf}, sync::Arc};
use support::*;

fn sentinel(label: &str, nonce: &str) -> String {
    format!("{label}-{nonce}-private-value")
}

fn encoded_forms(value: &str) -> [Vec<u8>; 4] {
    let utf16: Vec<u8> = value.encode_utf16().flat_map(u16::to_le_bytes).collect();
    [
        value.as_bytes().to_vec(),
        utf16,
        STANDARD.encode(value.as_bytes()).into_bytes(),
        URL_SAFE_NO_PAD.encode(value.as_bytes()).into_bytes(),
    ]
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|part| part == needle)
}

fn scan(root: &Path, sentinels: &[String]) -> Vec<PathBuf> {
    fn visit(root: &Path, encoded: &[Vec<u8>], hits: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(root).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let name = name.as_bytes();
            if encoded.iter().any(|needle| contains(name, needle)) {
                hits.push(path.clone());
            }
            let file_type = entry.file_type().unwrap();
            if file_type.is_dir() {
                visit(&path, encoded, hits);
            } else if file_type.is_file() {
                let bytes = fs::read(&path).unwrap();
                if encoded.iter().any(|needle| contains(&bytes, needle)) {
                    hits.push(path);
                }
            }
        }
    }

    let encoded: Vec<Vec<u8>> = sentinels
        .iter()
        .flat_map(|value| encoded_forms(value))
        .collect();
    let mut hits = Vec::new();
    visit(root, &encoded, &mut hits);
    hits
}
fn assert_plaintext_visible(root: &Path, value: &str, surface: &str) {
    assert!(
        !scan(root, &[value.to_owned()]).is_empty(),
        "plain profile did not expose {surface}"
    );
}

fn collect_manifest_strings(value: &serde_json::Value, strings: &mut Vec<String>) {
    match value {
        serde_json::Value::String(value) => strings.push(value.clone()),
        serde_json::Value::Array(values) => {
            for value in values {
                collect_manifest_strings(value, strings);
            }
        }
        serde_json::Value::Object(fields) => {
            for (key, value) in fields {
                strings.push(key.clone());
                collect_manifest_strings(value, strings);
            }
        }
        _ => {}
    }
}

fn assert_raw_profile_cannot_derive_clip_id(root: &Path, content: &str, stored_id: &str) {
    let assert_candidate = |candidate: &[u8], source: &str| {
        assert_ne!(
            clip_id_for(candidate, ClipboardType::Text, content).unwrap().as_str(),
            stored_id,
            "{source} reproduced the encrypted clip ID"
        );
        let derived = derive_clip_id_key(candidate).unwrap();
        assert_ne!(
            clip_id_for(&*derived, ClipboardType::Text, content).unwrap().as_str(),
            stored_id,
            "HKDF of {source} reproduced the encrypted clip ID"
        );
    };

    assert_candidate(PLAIN_CLIP_ID_KEY, "public plain-profile key");
    let mut manifest_strings = Vec::new();
    collect_manifest_strings(&read_json(root.join("manifest.json")), &mut manifest_strings);
    for value in manifest_strings {
        assert_candidate(value.as_bytes(), "manifest string");
        if let Ok(decoded) = URL_SAFE_NO_PAD.decode(value.as_bytes()) {
            assert_candidate(&decoded, "decoded manifest Base64URL value");
        }
    }
    for (name, bytes) in file_bytes(root) {
        let name = name.to_string_lossy();
        assert_candidate(name.as_bytes(), "profile filename");
        assert_candidate(&bytes, "profile file bytes");
    }
}

struct SentinelThumbnail(String);

#[async_trait]
impl ThumbnailGenerator for SentinelThumbnail {
    async fn generate(
        &self,
        payload: &HistoryPayload,
        media_revision: u64,
    ) -> DesktopResult<HistoryThumbnail> {
        let data_url = format!("data:image/png;base64,{}", STANDARD.encode(self.0.as_bytes()));
        Ok(HistoryThumbnail {
            id: payload.id.clone(),
            byte_length: data_url.len(),
            data_url,
            width: 1,
            height: 1,
            format: "image/png".into(),
            media_revision: media_revision as f64,
        })
    }
}

fn mailbox_operation(operation_id: &str, actor_id: &str, target_id: &str, body_secret: &str) -> SyncOperation {
    SyncOperation {
        schema_version: 1,
        operation_id: operation_id.into(),
        actor_id: actor_id.into(),
        clock: HybridLogicalClock { wall_time: 200.0, counter: 0.0, actor_id: actor_id.into() },
        kind: SyncOperationKind::PinSet,
        target_id: target_id.into(),
        fingerprint: None,
        encrypted_body: SyncEnvelope::Plain { body: json!({"isPinned": true, "privateMarker": body_secret}) },
    }
}

#[test]
fn security_plaintext_scanner_detects_utf8_utf16_base64_base64url_and_path_controls() {
    let temporary = tempfile::tempdir().unwrap();
    let values = ["control-utf8-abcdef0123456789", "control-utf16-abcdef0123456789", "control-base64-abcdef0123456789", "control-base64url-abcdef0123456789"];
    for (index, value) in values.iter().enumerate() {
        let encoded = encoded_forms(value);
        fs::write(temporary.path().join(format!("control-{index}.bin")), &encoded[index]).unwrap();
    }
    let path_secret = "control-path-abcdef0123456789";
    let directory = temporary.path().join(path_secret);
    fs::create_dir_all(&directory).unwrap();
    fs::write(directory.join("safe.bin"), b"not the sentinel").unwrap();
    assert!(scan(temporary.path(), &values.map(str::to_owned)).len() >= values.len());
    assert_eq!(scan(temporary.path(), &[path_secret.to_owned()]), vec![directory]);
}

#[tokio::test]
async fn security_encrypted_cutover_and_rotation_hide_every_sensitive_storage_surface() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().join("profile");
    fs::create_dir_all(&root).unwrap();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let content = sentinel("clipboard", &nonce);
    let text_id = sentinel("text-id", &nonce);
    let image_id = sentinel("image-id", &nonce);
    let link_id = sentinel("link-id", &nonce);
    let file_id = sentinel("file-id", &nonce);
    let passphrase = sentinel("passphrase", &nonce);
    let rotated_passphrase = sentinel("rotated-passphrase", &nonce);
    let recovery_key = RECOVERY.to_owned();
    let image_content = sentinel("image-body", &nonce);
    let thumbnail_content = sentinel("thumbnail", &nonce);
    let ocr_text = sentinel("ocr", &nonce);
    let link_url_host = format!("{}.example", sentinel("link-host", &nonce));
    let link_url = format!("https://{link_url_host}/story");
    let link_title = sentinel("link-preview-title", &nonce);
    let file_path = format!("/home/user/{}.txt", sentinel("file-path", &nonce));
    let file_name = format!("{}.txt", sentinel("file-name", &nonce));
    let file_preview = sentinel("file-preview", &nonce);
    let app_name = sentinel("source-app", &nonce);
    let executable = format!("/usr/bin/{}", sentinel("executable", &nonce));
    let window_title = sentinel("window-title", &nonce);
    let source_domain = sentinel("source-domain", &nonce);
    let page_title = sentinel("source-page-title", &nonce);
    let snippet_tag = format!("private-{}", &nonce[..16]);
    let setting_value = sentinel("category-rule", &nonce);
    let mailbox_operation_id = sentinel("mailbox-operation-id", &nonce);
    let mailbox_actor = sentinel("mailbox-actor", &nonce);
    let mailbox_target = sentinel("mailbox-target", &nonce);
    let mailbox_body = sentinel("mailbox-body", &nonce);
    let ack_actor = sentinel("ack-actor", &nonce);
    let protected = vec![
        content.clone(), text_id.clone(), image_id.clone(), link_id.clone(), file_id.clone(),
        passphrase.clone(), rotated_passphrase.clone(), recovery_key.clone(), image_content.clone(),
        thumbnail_content.clone(), ocr_text.clone(), link_url_host.clone(), link_url.clone(), link_title.clone(),
        file_path.clone(), file_name.clone(), file_preview.clone(), app_name.clone(), executable.clone(),
        window_title.clone(), source_domain.clone(), page_title.clone(), snippet_tag.clone(), setting_value.clone(),
        mailbox_operation_id.clone(), mailbox_actor.clone(), mailbox_target.clone(), mailbox_body.clone(), ack_actor.clone(),
        sentinel("journal-operation-id", &nonce),
        sentinel("encrypted-journal-operation-id", &nonce),
    ];

    let crypto = Arc::new(ProfileCrypto::create_plain("security-plaintext-profile").unwrap());
    let mut store_options = options(&root, crypto.clone());
    store_options.thumbnail = Some(ThumbnailOptions {
        generator: Arc::new(SentinelThumbnail(thumbnail_content.clone())),
        max_width: 64,
        max_height: 64,
        max_bytes: 128 * 1024,
    });
    let store = FileHistoryStore::new(store_options).unwrap();
    store.open().await.unwrap();

    let mut text_item = item(&text_id, &content);
    text_item.source_context = Some(SourceContext { domain: source_domain.clone(), page_title: page_title.clone(), favicon_url: None });
    let image_item: ClipboardItem = serde_json::from_value(json!({
        "id": image_id,
        "type": "image",
        "timestamp": NOW + 1.0,
        "content": format!("data:image/png;base64,{}", STANDARD.encode(image_content.as_bytes())),
        "isPinned": false,
        "source": "desktop"
    })).unwrap();
    let link_item: ClipboardItem = serde_json::from_value(json!({
        "id": link_id,
        "type": "link",
        "timestamp": NOW + 2.0,
        "content": link_url,
        "isPinned": false,
        "source": "desktop"
    })).unwrap();
    let file_item: ClipboardItem = serde_json::from_value(json!({
        "id": file_id,
        "type": "file",
        "timestamp": NOW + 3.0,
        "content": file_path,
        "files": [{
            "path": file_path,
            "name": file_name,
            "size": 12,
            "extension": "txt",
            "modifiedAt": NOW,
            "preview": {"kind": "text", "text": file_preview}
        }],
        "sourceApp": {"name": app_name, "executable": executable, "windowTitle": window_title},
        "isPinned": false,
        "source": "desktop"
    })).unwrap();
    store.transact(vec![
        HistoryCommand::Put(text_item),
        HistoryCommand::Put(image_item),
        HistoryCommand::Put(link_item),
        HistoryCommand::Put(file_item),
    ]).await.unwrap();
    store.transact(vec![
        HistoryCommand::SetOcrText { id: image_id.clone(), text: ocr_text.clone() },
        HistoryCommand::SetSnippetTag { id: text_id.clone(), tag: Some(snippet_tag.clone()) },
        HistoryCommand::UpdateSettings(json!({"categoryRules": [{
            "id": "private-rule", "name": setting_value, "regex": setting_value,
            "flags": "i", "targetCategory": "custom", "customCategoryName": setting_value,
            "exclusive": false
        }]})),
    ]).await.unwrap();
    assert!(store.save_link_preview(&link_id, LinkPreview {
        url: format!("https://{link_url_host}/story"), title: Some(link_title.clone()),
        site_name: None, image: None, icon: None,
    }).await.unwrap());
    let operation = mailbox_operation(&mailbox_operation_id, &mailbox_actor, &mailbox_target, &mailbox_body);
    store.persist_mailbox_operation(&operation, MailboxNamespace::Incoming).await.unwrap();
    store.persist_mailbox_operation(&operation, MailboxNamespace::Outgoing).await.unwrap();
    store.persist_mailbox_operation(&operation, MailboxNamespace::DeadLetter).await.unwrap();
    let mut vector = RevisionVector::default();
    vector.insert(ack_actor.clone(), Revision { wall_time: 200.0, counter: 0.0 });
    store.persist_mailbox_acknowledgement(&ack_actor, &vector).await.unwrap();
    for (surface, value) in [
        ("text identifier", text_id.as_str()),
        ("text content", content.as_str()),
        ("image identifier", image_id.as_str()),
        ("image content", image_content.as_str()),
        ("thumbnail content", thumbnail_content.as_str()),
        ("OCR text", ocr_text.as_str()),
        ("link identifier", link_id.as_str()),
        ("link URL", link_url.as_str()),
        ("link preview title", link_title.as_str()),
        ("file identifier", file_id.as_str()),
        ("file path", file_path.as_str()),
        ("file name", file_name.as_str()),
        ("file preview", file_preview.as_str()),
        ("source application name", app_name.as_str()),
        ("source application executable", executable.as_str()),
        ("source window title", window_title.as_str()),
        ("source domain", source_domain.as_str()),
        ("source page title", page_title.as_str()),
        ("snippet tag", snippet_tag.as_str()),
        ("shared settings", setting_value.as_str()),
        ("mailbox operation ID", mailbox_operation_id.as_str()),
        ("mailbox actor", mailbox_actor.as_str()),
        ("mailbox target", mailbox_target.as_str()),
        ("mailbox body", mailbox_body.as_str()),
        ("mailbox acknowledgement actor", ack_actor.as_str()),
    ] {
        assert_plaintext_visible(&root, value, surface);
    }
    assert!(
        scan(&root, &[passphrase.clone(), rotated_passphrase.clone(), recovery_key.clone()]).is_empty(),
        "plaintext credentials appeared in the plain profile"
    );

    // A real plaintext journal contains the operation ID until recovery removes it.
    store.close().await.unwrap();
    drop(store);
    let journal_operation_id = sentinel("journal-operation-id", &nonce);
    let journal_operation = mailbox_operation(&journal_operation_id, &mailbox_actor, &text_id, &mailbox_body);
    let journal_store = FileHistoryStore::new(
        options(&root, crypto.clone()).with_fail_point(FailPoint::AfterJournal),
    ).unwrap();
    journal_store.open().await.unwrap();
    assert_eq!(
        journal_store.apply_operations(vec![journal_operation]).await.unwrap_err().code,
        "INJECTED_CRASH"
    );
    let journal_hits = scan(&root.join("transactions"), &[journal_operation_id]);
    assert_eq!(journal_hits.len(), 1, "the plaintext sentinel must be in the actual journal");
    journal_store.close().await.unwrap();
    drop(journal_store);

    let store = FileHistoryStore::new(options(&root, crypto.clone())).unwrap();
    store.open().await.unwrap();
    assert!(scan(&root, &protected).iter().any(|hit| hit.starts_with(&root)));
    store.enable_encryption(&passphrase, &recovery_key, Arc::new(FixtureKeyStore), Arc::new(Entropy::new(31))).await.unwrap();
    assert!(store.crypto().is_encrypted());
    assert!(scan(&root, &protected).is_empty(), "plaintext survived encryption cutover: {:?}", scan(&root, &protected));
    let text_payload = store.get_payload(&text_id).await.unwrap().unwrap();
    assert_eq!(text_payload.content, content);
    let catalog = store.get_catalog().await.unwrap();
    let text_entry = catalog.entries.iter().find(|entry| entry.id == text_id).unwrap();
    let source_context = text_entry.source_context.as_ref().unwrap();
    assert_eq!(source_context.domain, source_domain);
    assert_eq!(source_context.page_title, page_title);
    let image_entry = catalog.entries.iter().find(|entry| entry.id == image_id).unwrap();
    assert_eq!(image_entry.ocr_text.as_deref(), Some(ocr_text.as_str()));
    assert_eq!(
        store.get_payload(&image_id).await.unwrap().unwrap().content,
        format!("data:image/png;base64,{}", STANDARD.encode(image_content.as_bytes()))
    );
    let file_entry = catalog.entries.iter().find(|entry| entry.id == file_id).unwrap();
    let source_app = file_entry.source_app.as_ref().unwrap();
    assert_eq!(source_app.name, app_name);
    assert_eq!(source_app.executable, executable);
    assert_eq!(source_app.window_title.as_deref(), Some(window_title.as_str()));
    let file = &file_entry.files.as_ref().unwrap()[0];
    assert_eq!(file.path, file_path);
    assert_eq!(file.name, file_name);
    assert_eq!(file.preview.as_ref().unwrap().text.as_deref(), Some(file_preview.as_str()));
    assert_eq!(store.get_payload(&file_id).await.unwrap().unwrap().content, file_path);
    assert_eq!(store.get_thumbnail(&image_id).await.unwrap().unwrap().data_url,
        format!("data:image/png;base64,{}", STANDARD.encode(thumbnail_content.as_bytes())));
    let link_payload = store.get_payload(&link_id).await.unwrap().unwrap();
    assert_eq!(link_payload.content, link_url);
    let link_preview = store.get_link_preview(&link_id).await.unwrap().unwrap();
    assert_eq!(link_preview.url, format!("https://{link_url_host}/story"));
    assert_eq!(link_preview.title.as_deref(), Some(link_title.as_str()));
    assert_eq!(store.get_item_by_snippet_tag(&snippet_tag).await.unwrap().unwrap().id, text_id);
    let settings = store.get_shared_settings().await.unwrap();
    assert_eq!(settings.category_rules[0].custom_category_name.as_deref(), Some(setting_value.as_str()));
    assert_eq!(mailbox::list_incoming_records(&root).unwrap().len(), 1);

    // An interrupted encrypted commit leaves a real journal, but no sentinel
    // from the operation ID or any profile record is readable from disk.
    store.close().await.unwrap();
    drop(store);
    let encrypted_journal_operation_id = sentinel("encrypted-journal-operation-id", &nonce);
    let encrypted_journal = FileHistoryStore::new(
        options(&root, crypto.clone()).with_fail_point(FailPoint::AfterJournal),
    ).unwrap();
    encrypted_journal.open().await.unwrap();
    let mut encrypted_operation = mailbox_operation(
        &encrypted_journal_operation_id,
        &mailbox_actor,
        &text_id,
        &mailbox_body,
    );
    encrypted_operation.encrypted_body = crypto.encrypt_sync_body(
        SyncOperationKind::PinSet,
        &text_id,
        &json!({"isPinned": true, "privateMarker": mailbox_body}),
    ).await.unwrap();
    assert_eq!(
        encrypted_journal.apply_operations(vec![encrypted_operation]).await.unwrap_err().code,
        "INJECTED_CRASH"
    );
    assert!(
        fs::read_dir(root.join("transactions"))
            .unwrap()
            .flatten()
            .any(|entry| {
                let path = entry.path();
                path.is_file()
                    && path.extension().and_then(|extension| extension.to_str()) == Some("journal")
            }),
        "the interrupted encrypted commit must leave its journal"
    );
    assert!(
        scan(&root, &protected).is_empty(),
        "plaintext survived an encrypted journal: {:?}",
        scan(&root, &protected)
    );
    encrypted_journal.close().await.unwrap();
    drop(encrypted_journal);
    let store = FileHistoryStore::new(options(&root, crypto.clone())).unwrap();
    store.open().await.unwrap();
    assert!(scan(&root, &protected).is_empty(), "plaintext reappeared after encrypted-journal recovery");
    store.rotate_passphrase(&passphrase, &rotated_passphrase).await.unwrap();
    assert!(scan(&root, &protected).is_empty(), "plaintext survived passphrase rotation: {:?}", scan(&root, &protected));
    store.crypto().lock();
    assert!(!store.crypto().unlock_with_passphrase(&passphrase).await.is_success());
    assert!(store.crypto().unlock_with_passphrase(&rotated_passphrase).await.is_success());
    store.close().await.unwrap();

    let metadata = load_crypto_profile_metadata_from_manifest(&read_json(root.join("manifest.json"))).unwrap();
    let reopened_crypto = Arc::new(ProfileCrypto::load(metadata, Arc::new(FixtureKeyStore), Arc::new(Entropy::new(32))).unwrap());
    assert!(reopened_crypto.unlock_with_passphrase(&rotated_passphrase).await.is_success());
    let reopened = FileHistoryStore::new(options(&root, reopened_crypto)).unwrap();
    reopened.open().await.unwrap();
    assert_eq!(reopened.get_payload(&text_id).await.unwrap().unwrap().content, content);
    assert_eq!(reopened.get_link_preview(&link_id).await.unwrap().unwrap().title.as_deref(), Some(link_title.as_str()));
    assert!(scan(&root, &protected).is_empty(), "plaintext reappeared after restart: {:?}", scan(&root, &protected));
    reopened.close().await.unwrap();

    let plain_root = temporary.path().join("plain-control");
    let plain = plain_store(&plain_root);
    plain.open().await.unwrap();
    plain.transact(vec![HistoryCommand::Put(item("plain-control-id", &content))]).await.unwrap();
    plain.close().await.unwrap();
    assert!(!scan(&plain_root, &[content]).is_empty(), "plain profile control did not expose its sentinel");
}

#[tokio::test]
async fn security_encrypted_content_id_has_no_raw_profile_key_oracle() {
    let temporary = tempfile::tempdir().unwrap();
    let root = temporary.path().join("profile");
    fs::create_dir_all(&root).unwrap();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let content = sentinel("content-id-oracle", &nonce);
    let passphrase = sentinel("content-id-passphrase", &nonce);
    let crypto = Arc::new(ProfileCrypto::create_plain("content-id-oracle-profile").unwrap());
    let store = FileHistoryStore::new(options(&root, crypto.clone())).unwrap();
    store.open().await.unwrap();
    store
        .enable_encryption(
            &passphrase,
            RECOVERY,
            Arc::new(FixtureKeyStore),
            Arc::new(Entropy::new(41)),
        )
        .await
        .unwrap();

    let content_id = crypto.clip_id(ClipboardType::Text, &content).await.unwrap();
    store
        .transact(vec![HistoryCommand::Put(item(&content_id, &content))])
        .await
        .unwrap();
    assert!(
        store
            .get_catalog()
            .await
            .unwrap()
            .entries
            .iter()
            .any(|entry| entry.id == content_id),
        "the encrypted store must contain the content-derived ID"
    );

    let master_key = crypto.export_master_key().unwrap();
    let clip_id_key = derive_clip_id_key(&*master_key).unwrap();
    assert_eq!(
        clip_id_for(&*clip_id_key, ClipboardType::Text, &content).unwrap(),
        content_id,
        "the unlocked profile key must reproduce its content-derived ID"
    );
    assert!(
        scan(&root, std::slice::from_ref(&content_id)).is_empty(),
        "the encrypted content-derived ID must not appear in raw profile data"
    );
    assert_raw_profile_cannot_derive_clip_id(&root, &content, &content_id);
    store.close().await.unwrap();
}
