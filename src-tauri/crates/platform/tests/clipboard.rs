use async_trait::async_trait;
use desktop_contracts::ports::ClipboardPort;
use desktop_contracts::{
    CategoryRule, ClipboardItem, ClipboardSnapshot, ClipboardType, DesktopError, DesktopResult,
    FileEntry, SourceApp,
};
use desktop_platform::clipboard::{files::*, source::*, *};
use serde_json::json;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

fn failure() -> DesktopError {
    DesktopError::new("PRIVATE_FAILURE", "private content must not escape")
}
fn observation(text: &str) -> ClipboardObservation {
    ClipboardObservation {
        text: Some(text.into()),
        image: Some(String::new()),
        ..Default::default()
    }
}
#[derive(Default)]
struct Clipboard {
    value: Mutex<ClipboardObservation>,
    sequence: Mutex<Option<u32>>,
    fail: AtomicBool,
    reads: AtomicUsize,
    events: Mutex<Vec<&'static str>>,
}
impl Clipboard {
    fn text(&self, text: &str) {
        *self.value.lock().unwrap() = observation(text);
    }
    fn native(&self, text: &str, sequence: u32, source: CaptureSource, paths: Vec<String>) {
        *self.value.lock().unwrap() = ClipboardObservation {
            sequence: Some(sequence),
            source: Ok(source),
            paths,
            ..observation(text)
        };
        *self.sequence.lock().unwrap() = Some(sequence);
    }
}
impl ClipboardPort for Clipboard {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot> {
        Ok(ClipboardSnapshot { items: Vec::new() })
    }
    fn write_items(&self, _: &[ClipboardItem]) -> DesktopResult<()> {
        Ok(())
    }
    fn file_availability(&self, _: &[FileEntry]) -> DesktopResult<bool> {
        Ok(true)
    }
}
impl ClipboardObserver for Clipboard {
    fn warm(&self) -> DesktopResult<()> {
        self.events.lock().unwrap().push("warm");
        Ok(())
    }
    fn observe(&self) -> DesktopResult<ClipboardObservation> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        self.events.lock().unwrap().push("observe");
        if self.fail.load(Ordering::SeqCst) {
            Err(failure())
        } else {
            Ok(self.value.lock().unwrap().clone())
        }
    }
    fn sequence(&self) -> DesktopResult<Option<u32>> {
        Ok(*self.sequence.lock().unwrap())
    }
}
struct Gate {
    entered: tokio::sync::Semaphore,
    release: tokio::sync::Semaphore,
}
impl Gate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            entered: tokio::sync::Semaphore::new(0),
            release: tokio::sync::Semaphore::new(0),
        })
    }
    async fn block(&self) {
        self.entered.add_permits(1);
        self.release.acquire().await.unwrap().forget();
    }
    async fn entered(&self) {
        self.entered.acquire().await.unwrap().forget();
    }
}
#[derive(Default)]
struct Sink {
    settings: Mutex<WatcherSettings>,
    captures: Mutex<Vec<ClipboardItem>>,
    fail: AtomicBool,
    settings_gate: Mutex<Option<Arc<Gate>>>,
    capture_gate: Mutex<Option<Arc<Gate>>>,
}
#[async_trait]
impl CaptureSink for Sink {
    async fn settings(&self) -> DesktopResult<WatcherSettings> {
        let settings = self.settings.lock().unwrap().clone();
        let gate = self.settings_gate.lock().unwrap().take();
        if let Some(gate) = gate {
            gate.block().await;
        }
        Ok(settings)
    }
    async fn persist_paused(&self, paused: bool) -> DesktopResult<()> {
        self.settings.lock().unwrap().paused = paused;
        Ok(())
    }
    async fn capture(&self, item: ClipboardItem) -> DesktopResult<()> {
        let gate = self.capture_gate.lock().unwrap().take();
        if let Some(gate) = gate {
            gate.block().await;
        }
        if self.fail.swap(false, Ordering::SeqCst) {
            return Err(failure());
        }
        self.captures.lock().unwrap().push(item);
        Ok(())
    }
}
struct FilePort;
impl FileCapturePort for FilePort {
    fn stat(&self, _: &str) -> std::io::Result<FileInfo> {
        Ok(FileInfo {
            size: 12,
            modified_at: 10.0,
            is_file: true,
        })
    }
    fn read_prefix(&self, _: &str, max: usize) -> std::io::Result<Vec<u8>> {
        Ok(b"hello\nworld"[..max.min(11)].to_vec())
    }
}
fn setup() -> (
    Arc<ClipboardWatcher>,
    Arc<Clipboard>,
    Arc<Sink>,
    Arc<WriteSuppression>,
) {
    let clipboard = Arc::new(Clipboard::default());
    clipboard.text("");
    let sink = Arc::new(Sink::default());
    let suppression = Arc::new(WriteSuppression::default());
    let watcher = Arc::new(
        ClipboardWatcher::new(
            clipboard.clone(),
            sink.clone(),
            Fingerprint::new(b"fixture-key").unwrap(),
            suppression.clone(),
        )
        .with_file_capture(Arc::new(FilePort)),
    );
    (watcher, clipboard, sink, suppression)
}
fn app(executable: &str) -> CaptureSource {
    CaptureSource::App(SourceApp {
        name: "Editor".into(),
        executable: executable.into(),
        window_title: Some("Private".into()),
    })
}

#[tokio::test]
async fn captures_desktop_text_with_shared_categories_and_without_fabricated_context() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    clipboard.text("hello");
    watcher.poll_at(250).await;
    let item = sink.captures.lock().unwrap()[0].clone();
    assert_eq!(
        (item.clip_type, item.source.as_str(), item.content.as_str()),
        (ClipboardType::Text, "desktop", "hello")
    );
    assert!(!item.id.is_empty());
    assert_eq!(item.timestamp, 250.0);
    assert!(!item.is_pinned);
    assert!(item.source_context.is_none());
}
#[tokio::test]
async fn exclusive_and_nonexclusive_custom_category_metadata_survive_capture() {
    for exclusive in [true, false] {
        let (watcher, clipboard, sink, _) = setup();
        sink.settings.lock().unwrap().category_rules = vec![CategoryRule {
            id: "r".into(),
            name: "Tag".into(),
            regex: "^TAG:".into(),
            flags: String::new(),
            target_category: "custom".into(),
            custom_category_name: Some("Special".into()),
            exclusive,
        }];
        watcher.start_at(0);
        clipboard.text("TAG: text");
        watcher.poll_at(250).await;
        let item = sink.captures.lock().unwrap()[0].clone();
        assert_eq!(item.custom_category.as_deref(), Some("Special"));
        assert_eq!(
            item.exclusive_category.as_deref(),
            exclusive.then_some("Special")
        );
    }
}
#[tokio::test]
async fn code_language_is_preserved_and_images_skip_text_classification() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    clipboard.text("const value = 1; console.log(value);");
    watcher.poll_at(250).await;
    assert_eq!(
        sink.captures.lock().unwrap()[0].language.as_deref(),
        Some("javascript")
    );
    clipboard.value.lock().unwrap().image = Some("data:image/png;base64,fixture".into());
    watcher.poll_at(500).await;
    let image = sink.captures.lock().unwrap()[1].clone();
    assert_eq!(image.clip_type, ClipboardType::Image);
    assert!(image.language.is_none());
}
#[tokio::test]
async fn deduplication_survives_physical_format_transitions() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    clipboard.text("a");
    watcher.poll_at(250).await;
    watcher.poll_at(500).await;
    *clipboard.value.lock().unwrap() = ClipboardObservation {
        text: Some(String::new()),
        image: Some("image".into()),
        ..Default::default()
    };
    watcher.poll_at(750).await;
    clipboard.text("a");
    watcher.poll_at(1000).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 2);
}
#[tokio::test]
async fn warm_baseline_and_first_success_after_failed_baseline_are_not_captures() {
    for failed in [false, true] {
        let (watcher, clipboard, sink, _) = setup();
        clipboard.text("preexisting");
        clipboard.fail.store(failed, Ordering::SeqCst);
        watcher.start_at(0);
        clipboard.fail.store(false, Ordering::SeqCst);
        watcher.poll_at(250).await;
        assert!(sink.captures.lock().unwrap().is_empty());
        clipboard.text("new");
        watcher.poll_at(500).await;
        assert_eq!(sink.captures.lock().unwrap().len(), 1);
    }
}
#[tokio::test]
async fn failed_individual_formats_adopt_their_first_success_separately() {
    let (watcher, clipboard, sink, _) = setup();
    clipboard.value.lock().unwrap().image = None;
    watcher.start_at(0);
    clipboard.text("new-text");
    clipboard.value.lock().unwrap().image = Some("existing-image".into());
    watcher.poll_at(250).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 1);
    assert_eq!(
        sink.captures.lock().unwrap()[0].clip_type,
        ClipboardType::Text
    );
}
#[tokio::test]
async fn running_stop_and_inflight_poll_invalidation_prevent_later_image_capture() {
    let (watcher, clipboard, sink, _) = setup();
    assert!(!watcher.status().running);
    watcher.start_at(0);
    let gate = Gate::new();
    *sink.capture_gate.lock().unwrap() = Some(gate.clone());
    clipboard.text("new");
    clipboard.value.lock().unwrap().image = Some("image".into());
    let polling = {
        let watcher = watcher.clone();
        tokio::spawn(async move {
            watcher.poll_at(250).await;
        })
    };
    gate.entered().await;
    watcher.stop();
    gate.release.add_permits(1);
    polling.await.unwrap();
    assert!(!watcher.status().running);
    assert_eq!(sink.captures.lock().unwrap().len(), 1);
    let reads = clipboard.reads.load(Ordering::SeqCst);
    watcher.poll_at(1000).await;
    assert_eq!(clipboard.reads.load(Ordering::SeqCst), reads);
}
#[tokio::test]
async fn adaptive_cadence_has_burst_active_idle_and_activation_boundaries() {
    let (watcher, clipboard, _, _) = setup();
    watcher.start_at(0);
    watcher.poll_at(2999).await;
    assert_eq!(watcher.status().cadence_ms, 250);
    watcher.poll_at(3000).await;
    assert_eq!(watcher.status().cadence_ms, 750);
    watcher.poll_at(60_000).await;
    assert_eq!(watcher.status().cadence_ms, 2000);
    watcher.activate_at(60_001);
    assert_eq!(watcher.status().cadence_ms, 250);
    watcher.poll_at(120_001).await;
    clipboard.text("change");
    watcher.poll_at(122_001).await;
    assert_eq!(watcher.status().cadence_ms, 250);
}
#[tokio::test]
async fn capture_failure_sets_symbolic_status_and_retries_the_same_value() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    sink.fail.store(true, Ordering::SeqCst);
    clipboard.text("value");
    watcher.poll_at(250).await;
    assert_eq!(
        watcher.status().last_error_code,
        Some("CLIPBOARD_CAPTURE_FAILED")
    );
    watcher.poll_at(500).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 1);
    assert_eq!(watcher.status().last_capture_at, Some(500));
}
#[tokio::test]
async fn persisted_pause_remembers_values_and_resume_seeds_current_clipboard() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    watcher.set_paused(true, 10).await.unwrap();
    assert!(sink.settings.lock().unwrap().paused);
    clipboard.text("while-paused");
    watcher.poll_at(2000).await;
    assert_eq!(watcher.status().cadence_ms, 2000);
    clipboard.text("on-resume");
    watcher.set_paused(false, 2100).await.unwrap();
    watcher.poll_at(2350).await;
    assert!(sink.captures.lock().unwrap().is_empty());
    clipboard.text("after");
    watcher.poll_at(2600).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 1);
}
#[tokio::test]
async fn startup_persisted_pause_stays_paused_until_resume() {
    let (watcher, clipboard, sink, _) = setup();
    sink.settings.lock().unwrap().paused = true;
    watcher.start_at(0);
    clipboard.text("not-captured");
    watcher.poll_at(250).await;
    assert!(watcher.status().paused);
    assert!(sink.captures.lock().unwrap().is_empty());
    watcher.set_paused(false, 300).await.unwrap();
    clipboard.text("captured");
    watcher.poll_at(550).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 1);
}
#[tokio::test]
async fn newer_pause_notification_wins_over_stale_settings_and_blocks_capture() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    clipboard.text("new");
    let gate = Gate::new();
    *sink.settings_gate.lock().unwrap() = Some(gate.clone());
    let polling = {
        let watcher = watcher.clone();
        tokio::spawn(async move {
            watcher.poll_at(250).await;
        })
    };
    gate.entered().await;
    watcher.notify_pause(true, 100);
    gate.release.add_permits(1);
    polling.await.unwrap();
    assert!(watcher.status().paused);
    assert!(sink.captures.lock().unwrap().is_empty());
}
#[tokio::test]
async fn newer_resume_notification_wins_over_stale_startup_pause_snapshot() {
    let (watcher, _, sink, _) = setup();
    sink.settings.lock().unwrap().paused = true;
    watcher.start_at(0);
    let gate = Gate::new();
    *sink.settings_gate.lock().unwrap() = Some(gate.clone());
    let polling = {
        let watcher = watcher.clone();
        tokio::spawn(async move {
            watcher.poll_at(250).await;
        })
    };
    gate.entered().await;
    watcher.notify_pause(false, 100);
    gate.release.add_permits(1);
    polling.await.unwrap();
    assert!(!watcher.status().paused);
}
#[tokio::test]
async fn suppression_is_one_shot_type_matched_and_seen_survives_expiry() {
    let (watcher, clipboard, sink, suppression) = setup();
    watcher.start_at(0);
    let fingerprint = Fingerprint::new(b"fixture-key").unwrap();
    suppression.arm("text", fingerprint.digest("write"), 5000);
    clipboard.text("write");
    clipboard.value.lock().unwrap().image = Some("write".into());
    watcher.poll_at(250).await;
    watcher.poll_at(6000).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 1);
    assert_eq!(
        sink.captures.lock().unwrap()[0].clip_type,
        ClipboardType::Image
    );
}
#[tokio::test]
async fn source_metadata_ignored_apps_and_same_value_in_later_allowed_revision() {
    let (watcher, clipboard, sink, _) = setup();
    sink.settings.lock().unwrap().ignored_apps = vec!["c:/blocked.exe".into()];
    watcher.start_at(0);
    clipboard.native("value", 1, app("C:\\blocked.exe"), Vec::new());
    watcher.poll_at(250).await;
    assert!(sink.captures.lock().unwrap().is_empty());
    watcher.poll_at(500).await;
    clipboard.native("value", 2, app("C:\\Editor.EXE"), Vec::new());
    watcher.poll_at(750).await;
    let item = sink.captures.lock().unwrap()[0].clone();
    assert_eq!(item.source_app.unwrap().executable, "C:\\Editor.EXE");
}
#[tokio::test]
async fn source_lookup_failure_or_timeout_keeps_capture_without_metadata() {
    for outcome in [SourceOutcome::Timeout, SourceOutcome::Failed] {
        let (watcher, clipboard, sink, _) = setup();
        watcher.start_at(0);
        clipboard.text("value");
        clipboard.value.lock().unwrap().source = Err(outcome);
        watcher.poll_at(250).await;
        assert!(sink.captures.lock().unwrap()[0].source_app.is_none());
    }
}
#[tokio::test]
async fn stale_or_mismatched_native_revisions_never_capture() {
    for explicitly_stale in [true, false] {
        let (watcher, clipboard, sink, _) = setup();
        watcher.start_at(0);
        clipboard.native("new", 1, app("C:\\editor.exe"), Vec::new());
        clipboard.value.lock().unwrap().stale = explicitly_stale;
        *clipboard.sequence.lock().unwrap() = Some(2);
        watcher.poll_at(250).await;
        assert!(sink.captures.lock().unwrap().is_empty());
    }
}
#[tokio::test]
async fn sampled_metadata_does_not_change_during_later_persistence() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    clipboard.native("new", 1, app("C:\\old.exe"), Vec::new());
    let gate = Gate::new();
    *sink.capture_gate.lock().unwrap() = Some(gate.clone());
    let polling = {
        let watcher = watcher.clone();
        tokio::spawn(async move {
            watcher.poll_at(250).await;
        })
    };
    gate.entered().await;
    clipboard.native("later", 2, app("C:\\new.exe"), Vec::new());
    gate.release.add_permits(1);
    polling.await.unwrap();
    assert_eq!(
        sink.captures.lock().unwrap()[0]
            .source_app
            .as_ref()
            .unwrap()
            .executable,
        "C:\\old.exe"
    );
}
#[tokio::test]
async fn warm_native_file_baselines_cover_startup_resume_and_new_first_poll() {
    let (watcher, clipboard, sink, _) = setup();
    clipboard.native(
        "",
        1,
        CaptureSource::NoOwner,
        vec!["C:\\initial.txt".into()],
    );
    watcher.prepare();
    assert_eq!(&clipboard.events.lock().unwrap()[..2], &["warm", "observe"]);
    watcher.start_at(0);
    clipboard.native(
        "",
        2,
        CaptureSource::NoOwner,
        vec!["C:\\new.txt".into(), "C:\\second.txt".into()],
    );
    watcher.poll_at(250).await;
    assert_eq!(
        sink.captures.lock().unwrap()[0]
            .files
            .as_ref()
            .unwrap()
            .len(),
        2
    );
    watcher.set_paused(true, 300).await.unwrap();
    clipboard.native("", 3, CaptureSource::NoOwner, vec!["C:\\resume.txt".into()]);
    watcher.set_paused(false, 400).await.unwrap();
    watcher.poll_at(650).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 1);
    clipboard.native("", 4, CaptureSource::NoOwner, vec!["C:\\after.txt".into()]);
    watcher.poll_at(900).await;
    assert_eq!(sink.captures.lock().unwrap().len(), 2);
}
#[tokio::test]
async fn literal_lossless_marker_is_encoded_only_once_at_capture_boundary() {
    let (watcher, clipboard, sink, _) = setup();
    watcher.start_at(0);
    clipboard.text("literal \u{fdd0}d800");
    watcher.poll_at(250).await;
    assert_eq!(
        desktop_platform::images::native_text(&sink.captures.lock().unwrap()[0].content),
        "literal \u{fdd0}d800"
    );
}

#[test]
fn dropfiles_preserves_unicode_whitespace_and_registered_filename_w() {
    let paths = ["C:\\日本語\\ a.txt ", "C:\\foto.png"];
    let text = format!("{}\0\0", paths.join("\0"));
    let raw: Vec<_> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut header = [0u8; 20];
    header[..4].copy_from_slice(&20u32.to_le_bytes());
    header[16..].copy_from_slice(&1u32.to_le_bytes());
    assert_eq!(
        parse_windows_file_drop(&[header.as_slice(), &raw].concat(), false),
        paths
    );
    assert_eq!(parse_windows_file_drop(&raw, true), paths);
}
#[test]
fn dropfiles_rejects_malformed_offsets_odd_utf16_unsafe_paths_and_partial_lists() {
    assert!(parse_windows_file_drop(&[0; 20], false).is_empty());
    assert!(parse_windows_file_drop(&[1], true).is_empty());
    for text in [
        "C:\\a\nb\0",
        "relative\0",
        "C:\\safe\0relative\0",
        "C:\\unterminated",
    ] {
        let bytes: Vec<_> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert!(parse_windows_file_drop(&bytes, true).is_empty());
    }
}
#[test]
fn text_preview_caps_lines_units_and_removes_bom() {
    let text = (0..45)
        .map(|i| i.to_string())
        .collect::<Vec<_>>()
        .join("\r\n");
    assert_eq!(extract_text_file_preview(&text).lines().count(), 40);
    assert_eq!(extract_text_file_preview(&"x".repeat(5000)).len(), 4096);
    assert_eq!(extract_text_file_preview("\u{feff}hello"), "hello");
}
#[test]
fn file_descriptions_limit_preview_reads_and_keep_unreadable_references() {
    struct Port;
    impl FileCapturePort for Port {
        fn stat(&self, path: &str) -> std::io::Result<FileInfo> {
            Ok(FileInfo {
                size: if path.contains("large") {
                    1_048_577
                } else {
                    12
                },
                modified_at: 10.0,
                is_file: true,
            })
        }
        fn read_prefix(&self, path: &str, max: usize) -> std::io::Result<Vec<u8>> {
            assert!(max <= 16 * 1024);
            if path.contains("unreadable") {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
            Ok(b"hello\nworld".to_vec())
        }
    }
    let paths = [
        "C:\\a.ts",
        "C:\\b.png",
        "C:\\c.zip",
        "C:\\large.txt",
        "C:\\unreadable.txt",
    ]
    .map(str::to_owned);
    let files = describe_clipboard_files(&paths, &Port);
    assert_eq!(files.len(), 5);
    let kinds: Vec<_> = files
        .iter()
        .map(|file| file.preview.as_ref().unwrap().kind.as_str())
        .collect();
    assert_eq!(kinds, ["text", "image", "none", "none", "none"]);
}
#[test]
fn file_availability_rechecks_exact_paths_after_deletion() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("città  report.txt ");
    std::fs::write(&path, "text").unwrap();
    let files = describe_clipboard_files(&[path.to_str().unwrap().into()], &NativeFileCapture);
    assert!(are_files_available(&files));
    std::fs::remove_file(path).unwrap();
    assert!(!are_files_available(&files));
    assert!(!are_files_available(&[]));
}
#[test]
fn native_snapshot_preserves_owner_and_unicode_paths_and_ownerless_outcome() {
    let snapshot = parse_native_snapshot(&json!({"sequence":9,"source":{"name":"Editor","executable":"C:\\Editor.EXE","windowTitle":"Private"},"paths":["C:\\日本語\\ a.txt ","C:\\b.png"]})).unwrap();
    assert_eq!(snapshot.paths, ["C:\\日本語\\ a.txt ", "C:\\b.png"]);
    assert!(matches!(snapshot.source, Ok(CaptureSource::App(_))));
    let ownerless =
        parse_native_snapshot(&json!({"sequence":10,"source":null,"paths":[]})).unwrap();
    assert_eq!(ownerless.source, Ok(CaptureSource::NoOwner));
}
#[test]
fn native_snapshot_rejects_any_unsafe_path_and_distinguishes_stale_from_unavailable() {
    assert!(
        parse_native_snapshot(
            &json!({"sequence":1,"source":null,"paths":["C:\\safe.txt","bad\npath"]})
        )
        .is_err()
    );
    assert!(parse_native_snapshot(&json!("stale")).unwrap().stale);
    assert!(parse_native_snapshot(&json!(null)).is_err());
}
#[tokio::test]
async fn source_classification_matches_ignored_apps_excludes_self_and_bounds_queries() {
    let value =
        json!({"name":"Editor","executable":"C:\\Apps\\Editor.EXE","windowTitle":"Private title"});
    let result = resolve_capture_source(
        async { Ok(value.clone()) },
        &["c:/apps/editor.exe".into()],
        std::time::Duration::from_millis(10),
    )
    .await;
    assert!(result.ignored);
    assert_eq!(result.outcome, SourceOutcome::Ok);
    assert!(result.app.is_some());
    assert!(classify_source(Ok(CaptureSource::OwnProcess), &[]).ignored);
    assert_eq!(
        classify_source(Ok(CaptureSource::NoOwner), &[]).outcome,
        SourceOutcome::NoOwner
    );
    assert_eq!(
        resolve_capture_source(async { Err(()) }, &[], std::time::Duration::from_millis(10))
            .await
            .outcome,
        SourceOutcome::Failed
    );
    assert_eq!(
        resolve_capture_source(
            std::future::pending(),
            &[],
            std::time::Duration::from_millis(1)
        )
        .await
        .outcome,
        SourceOutcome::Timeout
    );
    assert!(parse_source(&json!({"name":"","executable":""})).is_err());
}
#[test]
fn keyed_fingerprints_and_suppression_are_stable_private_type_matched_and_expiring() {
    assert!(Fingerprint::new(b"").is_err());
    let fingerprint = Fingerprint::new(b"secret").unwrap();
    let value = fingerprint.digest("private");
    assert_eq!(value.len(), 64);
    assert_eq!(value, fingerprint.digest("private"));
    assert_ne!(value, Fingerprint::new(b"other").unwrap().digest("private"));
    let suppression = WriteSuppression::default();
    suppression.arm("text", value.clone(), 5000);
    assert!(!suppression.should_suppress("image", &value, 1));
    assert!(suppression.should_suppress("text", &value, 4999));
    assert!(!suppression.should_suppress("text", &value, 4999));
    suppression.arm("text", value.clone(), 5000);
    assert!(!suppression.should_suppress("text", &value, 5000));
}

#[test]
fn native_file_write_passes_exact_unicode_paths_without_code_or_fallback() {
    let paths = ["C:\\日本語\\ a.txt ", "C:\\quoted 'name'\\second.png"].map(str::to_owned);
    let mut observed = Vec::new();
    write_file_list(&paths, |paths| {
        observed = paths.to_vec();
        Ok(())
    })
    .unwrap();
    assert_eq!(observed, paths);
}
#[test]
fn all_native_file_write_failure_modes_are_symbolic_and_never_execute_a_fallback() {
    for kind in [
        std::io::ErrorKind::NotFound,
        std::io::ErrorKind::PermissionDenied,
        std::io::ErrorKind::BrokenPipe,
        std::io::ErrorKind::Other,
    ] {
        let error = write_file_list(&["C:\\private.txt".into()], |_| {
            Err(std::io::Error::new(kind, "private native output"))
        })
        .unwrap_err();
        assert_eq!(error.code, "FILE_CLIPBOARD_WRITE_FAILED");
        assert!(!error.message.contains("private"));
    }
}
#[test]
fn file_previews_keep_js_trailing_cr_and_surrogate_slice_semantics() {
    assert_eq!(extract_text_file_preview("a\r"), "a\r");
    let preview = extract_text_file_preview(&("x".repeat(4095) + "🦀"));
    assert_eq!(desktop_contracts::string_len(&preview), 4096);
    assert_eq!(
        clipboard_manager_host::json::utf16(&preview).last(),
        Some(0xd83e)
    );
}
