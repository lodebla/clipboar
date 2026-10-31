//! End-to-end tests: a spec goes in, a real profile comes out, and the application's
//! own store and crypto crates read it back the way the application reopens it.
use async_trait::async_trait;
use desktop_contracts::{
    ClipboardType, DesktopError, DesktopResult, HistoryPayload, HistoryQuery, HistoryThumbnail,
    ports::{Clock, HistoryStore, IdSource, KeyStore, ThumbnailGenerator},
};
use desktop_crypto::{
    OsEntropy, ProfileCrypto, UnlockSecret, windows_key_store::UnavailableKeyStore,
};
use desktop_e2e_tools::{
    SeedError,
    cli::{self, Streams},
    keystore::MemoryKeyStore,
    schema::SCHEMA,
    seed::{SeedReport, profile_root, seed_profile},
    spec::Spec,
    thumbnails::PIXEL,
};
use desktop_store::{
    FileHistoryStore, StoreOptions, ThumbnailOptions, layout::FileLayout,
    load_crypto_profile_metadata_from_manifest, settings::DesktopSettingsStore,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    ffi::OsString,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};

const NOW: f64 = 1_800_000_000_000.0;
const KEY_HEX: &str = "7777777777777777777777777777777777777777777777777777777777777777";
const PASSPHRASE: &str = "correct horse battery staple";
const RECOVERY_KEY: &str = "desktop-e2e-recovery-key-known-only-to-this-test";

/// Fails when the store tries to make a thumbnail: seeded profiles must already carry
/// valid ones, so the application never regenerates them.
struct NoRegeneration;

#[async_trait]
impl ThumbnailGenerator for NoRegeneration {
    async fn generate(&self, _: &HistoryPayload, _: u64) -> DesktopResult<HistoryThumbnail> {
        Err(DesktopError::new(
            "THUMBNAIL_SOURCE_INVALID",
            "seeded thumbnails must be reused, not regenerated",
        ))
    }
}

struct ReaderClock;

impl Clock for ReaderClock {
    fn now_ms(&self) -> f64 {
        NOW
    }
}

struct ReaderIds;

impl IdSource for ReaderIds {
    fn create_id(&self) -> String {
        "reader-id".into()
    }
}

async fn seed(user_data: &Path, spec: Value) -> Result<SeedReport, SeedError> {
    seed_profile(&Spec::from_value(&spec)?, user_data, NOW).await
}

/// The application's `composeCryptoProfile`: manifest, then crypto with a key store.
fn load_crypto(user_data: &Path, key_store: Arc<dyn KeyStore>) -> ProfileCrypto {
    let manifest = std::fs::read(FileLayout::new(profile_root(user_data)).manifest)
        .expect("the seeder wrote a manifest");
    let manifest: Value = serde_json::from_slice(&manifest).unwrap();
    let metadata = load_crypto_profile_metadata_from_manifest(&manifest).expect("valid manifest");
    ProfileCrypto::load(metadata, key_store, Arc::new(OsEntropy)).unwrap()
}

async fn open_store(user_data: &Path, crypto: ProfileCrypto) -> DesktopResult<FileHistoryStore> {
    let store = FileHistoryStore::new(StoreOptions::new(
        profile_root(user_data),
        "reader".into(),
        Arc::new(crypto),
        Some(ThumbnailOptions {
            generator: Arc::new(NoRegeneration),
            max_width: 640,
            max_height: 480,
            max_bytes: 256 * 1024,
        }),
        Arc::new(ReaderClock),
        Arc::new(ReaderIds),
    ))?;
    store.open().await?;
    Ok(store)
}

async fn open_plain(user_data: &Path) -> FileHistoryStore {
    let crypto = load_crypto(user_data, Arc::new(UnavailableKeyStore));
    open_store(user_data, crypto).await.unwrap()
}

async fn open_encrypted(user_data: &Path) -> FileHistoryStore {
    let crypto = load_crypto(user_data, Arc::new(MemoryKeyStore::from_hex(KEY_HEX).unwrap()));
    assert!(crypto.unlock(UnlockSecret::Windows).await.is_success());
    open_store(user_data, crypto).await.unwrap()
}

fn text_item(id: &str, content: &str, timestamp: f64) -> Value {
    json!({"id": id, "timestamp": timestamp, "type": "text", "content": content,
           "isPinned": false, "source": "desktop"})
}

fn files_under(root: &Path) -> Vec<PathBuf> {
    let (mut found, mut pending) = (Vec::new(), vec![root.to_path_buf()]);
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                pending.push(path);
            } else {
                found.push(path);
            }
        }
    }
    found
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|window| window == needle)
}

fn example(index: usize) -> Value {
    serde_json::from_str::<Value>(SCHEMA).unwrap()["examples"][index].clone()
}

#[tokio::test]
async fn a_plain_seed_is_read_back_by_the_store() {
    let dir = tempfile::tempdir().unwrap();
    let report = seed(
        dir.path(),
        json!({"generate": [
            {"kind": "text", "count": 120, "longEvery": 50,
             "longTemplate": "long {index} {lorem x100}tail-{index}"},
            {"kind": "image", "count": 12, "timestampOffset": -10000, "padding": 64,
             "contentTemplate": "{pixel}#{index}-{padding}original"},
        ]}),
    )
    .await
    .unwrap();
    assert_eq!(
        (report.mode, report.added, report.profile_id.as_str()),
        ("plain", 132, "desktop")
    );
    assert!(report.recovery_key.is_none());
    let line = report.to_json();
    assert_eq!(line["ok"], json!(true));
    assert_eq!(line["added"], json!(132));
    assert!(line.get("recoveryKey").is_none());

    let store = open_plain(dir.path()).await;
    let catalog = store.get_catalog().await.unwrap();
    assert_eq!(catalog.revision as u64, report.revision);
    assert_eq!(catalog.entries.len(), 132);
    let images: Vec<_> = catalog
        .entries
        .iter()
        .filter(|entry| entry.clip_type == ClipboardType::Image)
        .collect();
    assert_eq!(images.len(), 12);
    assert!(images.iter().all(|entry| entry.thumbnail_state == "ready"));
    let entry = |id: &str| catalog.entries.iter().find(|entry| entry.id == id).unwrap();
    assert_eq!(entry("text-5").timestamp, NOW - 5.0);
    assert_eq!(entry("image-5").timestamp, NOW - 10_005.0);

    let page = store.query_history(HistoryQuery::default()).await.unwrap();
    assert_eq!(page.items.len(), 30);
    assert!(page.has_more);
    assert_eq!(page.items[0].id, "text-0");

    let long = store.get_payload("text-50").await.unwrap().unwrap();
    assert_eq!(long.content, format!("long 50 {}tail-50", "lorem ipsum ".repeat(100)));
    let preview = &entry("text-50").preview;
    assert!(preview.starts_with("long 50 lorem ipsum") && !preview.contains("tail-50"));
    let short = store.get_payload("text-51").await.unwrap().unwrap();
    assert_eq!(short.content, "scale text clip number 51");

    let image = store.get_payload("image-3").await.unwrap().unwrap();
    assert_eq!(image.content, format!("{PIXEL}#3-{}original", "A".repeat(64)));
    let thumbnail = store.get_thumbnail("image-3").await.unwrap().unwrap();
    assert_eq!(
        (thumbnail.width, thumbnail.height, thumbnail.format.as_str()),
        (1, 1, "image/png")
    );
    assert_eq!(thumbnail.data_url, format!("{PIXEL}#timage-3"));
    assert_eq!(thumbnail.byte_length, thumbnail.data_url.len());
}

#[tokio::test]
async fn commands_and_settings_cover_the_e2e_seed_families_and_extend_the_profile() {
    let dir = tempfile::tempdir().unwrap();
    let first = seed(dir.path(), example(1)).await.unwrap();
    assert_eq!((first.added, first.mode), (3, "plain"));

    let store = open_plain(dir.path()).await;
    let catalog = store.get_catalog().await.unwrap();
    let ids: BTreeSet<_> = catalog.entries.iter().map(|entry| entry.id.as_str()).collect();
    assert_eq!(
        ids,
        BTreeSet::from(["file-e2e", "older-than-week", "within-week"])
    );
    let entry = |id: &str| catalog.entries.iter().find(|entry| entry.id == id).unwrap();
    let file = entry("file-e2e");
    assert_eq!(file.clip_type, ClipboardType::File);
    assert_eq!(file.files.as_ref().unwrap()[0].name, "relazione  città.txt");
    assert_eq!(file.source_app.as_ref().unwrap().name, "File manager fixture");
    assert!(entry("within-week").is_pinned && !entry("older-than-week").is_pinned);
    let slots = store.get_quick_slots().await.unwrap();
    assert_eq!(
        slots.iter().map(|slot| (slot.slot, slot.item_id.as_str())).collect::<Vec<_>>(),
        [(1, "within-week")]
    );
    let shared = store.get_shared_settings().await.unwrap();
    assert_eq!((shared.theme_name.as_str(), shared.history_limit), ("nord", 500.0));
    let desktop = DesktopSettingsStore::new(dir.path()).get().await.unwrap();
    assert_eq!(desktop.tooltip_placement, "near-caret");
    assert_eq!(desktop.shortcuts["toggleTooltip"], "Ctrl+Alt+K");
    drop(store);

    let second = seed(
        dir.path(),
        json!({"batches": [[
            {"type": "set-snippet-tag", "id": "within-week", "tag": "sig"},
            {"type": "set-language", "id": "older-than-week", "language": "rust"},
            {"type": "delete", "ids": ["file-e2e"]},
            {"type": "add", "item": text_item("late", "added by the second run", NOW)},
        ]]}),
    )
    .await
    .unwrap();
    assert_eq!((second.added, second.profile_id.as_str()), (1, "desktop"));
    assert!(second.revision > first.revision);
    let catalog = open_plain(dir.path()).await.get_catalog().await.unwrap();
    let entry = |id: &str| catalog.entries.iter().find(|entry| entry.id == id);
    assert!(entry("file-e2e").is_none() && entry("late").is_some());
    assert_eq!(entry("within-week").unwrap().snippet_tag.as_deref(), Some("sig"));
    assert_eq!(entry("older-than-week").unwrap().language.as_deref(), Some("rust"));
}

#[tokio::test]
async fn an_empty_spec_creates_an_empty_plain_profile() {
    let dir = tempfile::tempdir().unwrap();
    let report = seed(dir.path(), json!({})).await.unwrap();
    assert_eq!((report.added, report.mode), (0, "plain"));
    let catalog = open_plain(dir.path()).await.get_catalog().await.unwrap();
    assert!(catalog.entries.is_empty());
}

#[tokio::test]
async fn an_invalid_spec_writes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let user_data = dir.path().join("fresh");
    let error = seed(
        &user_data,
        json!({"generate": [{"kind": "text", "count": 20, "timestampBase": 5}]}),
    )
    .await
    .unwrap_err();
    assert_eq!(error.code, "INVALID_SPEC");
    assert!(error.message.starts_with("generate[0]:"), "{error}");
    assert!(!user_data.exists());
}

#[tokio::test]
async fn an_encrypted_seed_opens_with_the_harness_key_and_hides_the_plaintext() {
    let dir = tempfile::tempdir().unwrap();
    let report = seed(
        dir.path(),
        json!({
            "encryption": {"profileId": "recovery-profile", "passphrase": PASSPHRASE,
                           "keyHex": KEY_HEX, "recoveryKey": RECOVERY_KEY},
            "batches": [[{"type": "add", "item":
                text_item("recovered-clip", "history recovered with key", NOW)}]],
            "generate": [{"kind": "text", "count": 5, "idPrefix": "secret-",
                          "contentTemplate": "encrypted needle {index}"}],
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        (report.mode, report.profile_id.as_str(), report.added),
        ("encrypted", "recovery-profile", 6)
    );
    assert!(report.recovery_key.is_none());

    for file in files_under(dir.path()) {
        let bytes = std::fs::read(&file).unwrap();
        for secret in [
            "history recovered with key",
            "encrypted needle",
            PASSPHRASE,
            RECOVERY_KEY,
        ] {
            assert!(!contains(&bytes, secret.as_bytes()), "{file:?} leaks {secret:?}");
        }
    }

    let store = open_encrypted(dir.path()).await;
    let payload = store.get_payload("recovered-clip").await.unwrap().unwrap();
    assert_eq!(payload.content, "history recovered with key");
    assert_eq!(store.get_catalog().await.unwrap().entries.len(), 6);
    drop(store);

    let wrong_key = load_crypto(dir.path(), Arc::new(MemoryKeyStore::new([8; 32])));
    assert_eq!(
        wrong_key.unlock(UnlockSecret::Windows).await.error_code(),
        Some("CORRUPT_WRAPPING_SLOT")
    );
    let no_key_store = load_crypto(dir.path(), Arc::new(UnavailableKeyStore));
    assert_eq!(
        no_key_store.unlock(UnlockSecret::Windows).await.error_code(),
        Some("WINDOWS_KEY_STORE_UNAVAILABLE")
    );
    // Opening an encrypted profile needs an available key store; the passphrase slot
    // must unlock the master key without the DPAPI slot.
    let by_passphrase = load_crypto(dir.path(), Arc::new(MemoryKeyStore::from_hex(KEY_HEX).unwrap()));
    assert!(by_passphrase
        .unlock(UnlockSecret::Passphrase(PASSPHRASE))
        .await
        .is_success());
    let store = open_store(dir.path(), by_passphrase).await.unwrap();
    assert!(store.get_payload("secret-4").await.unwrap().is_some());
}

#[tokio::test]
async fn a_generated_recovery_key_is_returned_and_the_encrypted_profile_can_be_extended() {
    let dir = tempfile::tempdir().unwrap();
    let encryption = json!({"profileId": "e2e-locked", "passphrase": PASSPHRASE, "keyHex": KEY_HEX});
    let first = seed(
        dir.path(),
        json!({"encryption": encryption,
               "batches": [[{"type": "add", "item":
                   text_item("secret-1", "encrypted secret clip", NOW)}]]}),
    )
    .await
    .unwrap();
    let recovery_key = first.recovery_key.clone().expect("a generated recovery key");
    assert_eq!(recovery_key.len(), 47);
    assert_eq!(first.to_json()["recoveryKey"], json!(recovery_key));
    let by_recovery = load_crypto(dir.path(), Arc::new(UnavailableKeyStore));
    assert!(by_recovery
        .unlock(UnlockSecret::RecoveryKey(&recovery_key))
        .await
        .is_success());

    let second = seed(
        dir.path(),
        json!({"encryption": encryption, "generate": [{"kind": "text", "count": 3}]}),
    )
    .await
    .unwrap();
    assert!(second.recovery_key.is_none());
    assert_eq!((second.added, second.profile_id.as_str()), (3, "e2e-locked"));
    assert!(second.revision > first.revision);
    let store = open_encrypted(dir.path()).await;
    assert_eq!(store.get_catalog().await.unwrap().entries.len(), 4);
    drop(store);

    let mismatch = |spec: Value| {
        let user_data = dir.path().to_owned();
        async move { seed(&user_data, spec).await.unwrap_err().code }
    };
    assert_eq!(mismatch(json!({})).await, "PROFILE_MODE_MISMATCH");
    let other_id = json!({"profileId": "another", "passphrase": PASSPHRASE, "keyHex": KEY_HEX});
    assert_eq!(mismatch(json!({"encryption": other_id})).await, "PROFILE_MISMATCH");
    let other_key = json!({"profileId": "e2e-locked", "passphrase": PASSPHRASE,
                           "keyHex": "8".repeat(64)});
    assert_eq!(
        mismatch(json!({"encryption": other_key})).await,
        "CORRUPT_WRAPPING_SLOT"
    );

    let plain = tempfile::tempdir().unwrap();
    seed(plain.path(), json!({})).await.unwrap();
    let error = seed(plain.path(), json!({"encryption": encryption})).await.unwrap_err();
    assert_eq!(error.code, "PROFILE_MODE_MISMATCH");
}

#[test]
fn the_performance_examples_match_the_typescript_seed_formulas() {
    let spec = Spec::from_value(&example(2)).unwrap();
    let [texts, images] = &spec.generators[..] else {
        panic!("two generators expected");
    };
    assert_eq!((texts.batches().count(), images.batches().count()), (20, 5));
    let lorem = "lorem ipsum ".repeat(400);
    for index in 0..10_000u32 {
        let clip = texts.item(index, NOW);
        let expected = if index % 100 == 0 {
            format!("scale text clip number {index} {lorem}full-body-tail-{index}")
        } else {
            format!("scale text clip number {index}")
        };
        assert_eq!(clip.id, format!("text-{index}"));
        assert_eq!(clip.content, expected);
        assert_eq!(clip.timestamp, NOW - f64::from(index));
        assert!(!clip.is_pinned);
        assert_eq!(clip.source, "desktop");
    }
    let padding = "A".repeat(32_768);
    for index in 0..500u32 {
        let clip = images.item(index, NOW);
        assert_eq!(clip.id, format!("image-{index}"));
        assert_eq!(clip.content, format!("{PIXEL}#{index}-{padding}full-image-original"));
        assert_eq!(clip.timestamp, NOW - 10_000.0 - f64::from(index));
        assert_eq!(clip.clip_type, ClipboardType::Image);
    }
}

/// Seeds the scale and performance mix (10,000 text clips with 100 long ones, 500
/// images with 32 KiB bodies) and prints the phase timings:
/// `cargo test -p desktop-e2e-tools --test seed -- --ignored --nocapture`.
#[tokio::test]
#[ignore = "writes 10,500 clips; slow in debug builds"]
async fn the_full_performance_seed_writes_ten_thousand_text_and_five_hundred_image_clips() {
    let dir = tempfile::tempdir().unwrap();
    let report = seed(dir.path(), example(2)).await.unwrap();
    for (label, elapsed) in &report.timings {
        println!("{label}: {:.1} ms", elapsed.as_secs_f64() * 1000.0);
    }
    assert_eq!(report.added, 10_500);
    let catalog = open_plain(dir.path()).await.get_catalog().await.unwrap();
    let count = |kind| catalog.entries.iter().filter(|entry| entry.clip_type == kind).count();
    assert_eq!((count(ClipboardType::Text), count(ClipboardType::Image)), (10_000, 500));
}

fn run_cli(args: &[&str], stdin: &str) -> (u8, String, String) {
    let mut input = Cursor::new(stdin.as_bytes().to_vec());
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    let code = cli::run(
        args.iter().map(OsString::from),
        Streams {
            stdin: &mut input,
            stdout: &mut stdout,
            stderr: &mut stderr,
        },
    );
    (
        code,
        String::from_utf8(stdout).unwrap(),
        String::from_utf8(stderr).unwrap(),
    )
}

#[test]
fn the_cli_prints_one_json_line_and_exits_zero() {
    let dir = tempfile::tempdir().unwrap();
    let user_data = dir.path().to_str().unwrap();
    let spec = r#"{"generate": [{"kind": "text", "count": 3}]}"#;
    let (code, stdout, stderr) = run_cli(&["--user-data", user_data, "--spec", "-"], spec);
    assert_eq!((code, stderr.as_str()), (0, ""));
    assert_eq!(stdout.lines().count(), 1);
    let line: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(
        line,
        json!({"ok": true, "revision": line["revision"], "added": 3,
               "mode": "plain", "profileId": "desktop"})
    );
    assert!(line["revision"].as_u64().unwrap() >= 1);

    let (code, _, stderr) = run_cli(&["--user-data", user_data, "--spec", "-", "--verbose"], spec);
    assert_eq!(code, 0);
    assert!(stderr.contains("open profile:") && stderr.contains("generate[0] text x3:"), "{stderr}");
    assert!(stderr.contains("total:") && stderr.contains(" ms"), "{stderr}");
}

#[test]
fn the_cli_reports_failures_by_code_without_leaking_secrets() {
    let dir = tempfile::tempdir().unwrap();
    let user_data = dir.path().join("untouched");
    let user_data = user_data.to_str().unwrap();
    let args = ["--user-data", user_data, "--spec", "-"];

    let (code, stdout, stderr) = run_cli(&args, r#"{"generate": [{"kind": "link", "count": 1}]}"#);
    assert_eq!(code, 1);
    assert_eq!(stdout, "{\"ok\":false,\"error\":\"INVALID_SPEC\"}\n");
    assert!(stderr.contains("generate[0]: unknown variant `link`"), "{stderr}");

    let leaky = r#"{"encryption": {"profileId": "p", "passphrase": "hunter2hunter2", "keyHex": "hunter2hunter2"}}"#;
    let (code, stdout, stderr) = run_cli(&args, leaky);
    assert_eq!(code, 1);
    assert!(!format!("{stdout}{stderr}").contains("hunter2"), "{stdout}{stderr}");

    let (code, stdout, _) = run_cli(&args, "not json");
    assert_eq!((code, stdout.as_str()), (1, "{\"ok\":false,\"error\":\"INVALID_SPEC\"}\n"));

    let missing = dir.path().join("missing.json");
    let (code, stdout, stderr) =
        run_cli(&["--user-data", user_data, "--spec", missing.to_str().unwrap()], "");
    assert_eq!((code, stdout.as_str()), (1, "{\"ok\":false,\"error\":\"SPEC_UNREADABLE\"}\n"));
    assert!(stderr.contains("missing.json"), "{stderr}");

    let (code, stdout, stderr) = run_cli(&["--colour"], "");
    assert_eq!((code, stdout.as_str()), (2, "{\"ok\":false,\"error\":\"USAGE\"}\n"));
    assert!(stderr.contains("unknown option `--colour`") && stderr.contains("--help"), "{stderr}");
    assert!(!Path::new(user_data).exists());
}

#[test]
fn the_cli_prints_the_schema_and_the_help() {
    let (code, stdout, stderr) = run_cli(&["--print-schema"], "");
    assert_eq!((code, stderr.as_str()), (0, ""));
    assert_eq!(stdout, SCHEMA);
    let schema: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(schema["$schema"], "https://json-schema.org/draft/2020-12/schema");

    let (code, stdout, _) = run_cli(&["--help"], "");
    assert_eq!(code, 0);
    assert!(stdout.contains("USAGE:") && stdout.contains("--user-data <DIR>"));

    let (code, printed, stderr) = run_cli(&["--print-example", "1"], "");
    assert_eq!((code, stderr.as_str(), printed.lines().count()), (0, "", 1));
    assert_eq!(serde_json::from_str::<Value>(&printed).unwrap(), example(1));
    let dir = tempfile::tempdir().unwrap();
    let (code, stdout, _) = run_cli(
        &["--user-data", dir.path().to_str().unwrap(), "--spec", "-"],
        &printed,
    );
    assert_eq!(code, 0, "{stdout}");
    assert_eq!(serde_json::from_str::<Value>(&stdout).unwrap()["added"], json!(3));

    let (code, stdout, _) = run_cli(&["--print-example", "9"], "");
    assert_eq!((code, stdout.as_str()), (2, "{\"ok\":false,\"error\":\"USAGE\"}\n"));
}

#[test]
fn the_binary_reads_the_spec_from_stdin_and_sets_its_exit_code() {
    let dir = tempfile::tempdir().unwrap();
    let run = |spec: &str| {
        let mut child = Command::new(env!("CARGO_BIN_EXE_seed-profile"))
            .arg("--user-data")
            .arg(dir.path())
            .args(["--spec", "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(spec.as_bytes()).unwrap();
        child.wait_with_output().unwrap()
    };

    let output = run(r#"{"generate": [{"kind": "image", "count": 2}]}"#);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let line: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!((line["ok"].clone(), line["added"].clone()), (json!(true), json!(2)));

    let output = run(r#"{"unknown": 1}"#);
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(output.stdout, b"{\"ok\":false,\"error\":\"INVALID_SPEC\"}\n");
}
