//! Ported from `tests/unit/shared/ocr-queue.test.ts` (`new-capture OCR queue`) over a fake
//! host and engine in paused time, plus the store-backed host and the text normalization.
//! The engine's idle release and `terminate()` belong to the shell's OCR engine, so the
//! TypeScript idle-memory assertions have no counterpart here.
mod history_support;

use async_trait::async_trait;
use desktop_contracts::{ClipboardType, DesktopResult, HistoryCommand, ports::HistoryStore};
use desktop_services::ocr_queue::{
    OCR_JOB_TIMEOUT_MS, OCR_LANGUAGE, OCR_QUEUE_LIMIT, OCR_TEXT_LIMIT, OcrHost, OcrQueue,
    OcrQueueDeps, StoreOcrHost, normalize_ocr_text,
};
use history_support::*;
use serde_json::json;
use std::{
    collections::HashSet,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

struct FakeHost {
    enabled: AtomicBool,
    locked: AtomicBool,
    images: Mutex<HashSet<String>>,
    reads: Mutex<Vec<String>>,
    stored: Mutex<Vec<(String, String)>>,
}

impl FakeHost {
    fn stored(&self) -> Vec<(String, String)> {
        lock(&self.stored).clone()
    }
}

#[async_trait]
impl OcrHost for FakeHost {
    async fn enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst) && !self.locked.load(Ordering::SeqCst)
    }
    async fn exists(&self, id: &str) -> bool {
        lock(&self.images).contains(id)
    }
    async fn image(&self, id: &str) -> Option<Vec<u8>> {
        lock(&self.reads).push(id.into());
        lock(&self.images)
            .contains(id)
            .then(|| format!("image:{id}").into_bytes())
    }
    async fn set_text(&self, id: &str, text: String) -> DesktopResult<()> {
        lock(&self.stored).push((id.into(), text));
        Ok(())
    }
}

struct Rig {
    queue: OcrQueue,
    host: Arc<FakeHost>,
    engine: Arc<FakeOcrEngine>,
}

fn rig() -> Rig {
    let host = Arc::new(FakeHost {
        enabled: AtomicBool::new(true),
        locked: AtomicBool::new(false),
        images: Mutex::new((0..40).map(|index| index.to_string()).collect()),
        reads: Mutex::new(Vec::new()),
        stored: Mutex::new(Vec::new()),
    });
    let engine = FakeOcrEngine::new();
    let queue = OcrQueue::new(OcrQueueDeps {
        host: host.clone(),
        engine: engine.clone(),
        runtime: tokio::runtime::Handle::current(),
    });
    Rig {
        queue,
        host,
        engine,
    }
}

/// Lets `ms` of paused time pass; timers fire in order and every woken task runs.
async fn advance(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

fn degrade(rig: &Rig, state: &str) {
    match state {
        "deleted" => {
            lock(&rig.host.images).remove("0");
        }
        "disabled" => rig.host.enabled.store(false, Ordering::SeqCst),
        _ => rig.host.locked.store(true, Ordering::SeqCst),
    }
}

// "runs serially, deduplicates pending ids and writes metadata without recapture"
#[tokio::test(start_paused = true)]
async fn runs_serially_deduplicates_pending_ids_and_stores_text() {
    let rig = rig();
    rig.queue.enqueue("0");
    rig.queue.enqueue("0");
    rig.queue.enqueue("1");
    advance(1000).await;
    assert_eq!(rig.engine.call_count(), 1);
    assert_eq!(
        rig.engine.call(0),
        (b"image:0".to_vec(), OCR_LANGUAGE.to_owned())
    );
    rig.engine.resolve(0, "  Ciao\t mondo\n\n Hello  ");
    advance(1000).await;
    assert_eq!(
        rig.host.stored(),
        [("0".to_owned(), "Ciao mondo Hello".to_owned())]
    );
    assert_eq!(rig.engine.call_count(), 2);
    rig.engine.resolve(1, "second");
    advance(1000).await;
    assert_eq!(rig.host.stored().len(), 2);
    rig.queue.stop();
}

// A clip that is running counts as queued until it ends.
#[tokio::test(start_paused = true)]
async fn ignores_an_id_that_is_already_running() {
    let rig = rig();
    rig.queue.enqueue("0");
    advance(1000).await;
    rig.queue.enqueue("0");
    rig.engine.resolve(0, "text");
    advance(5000).await;
    assert_eq!(rig.engine.call_count(), 1);
    rig.queue.stop();
}

// "skips %s clips before reading original bytes"
#[tokio::test(start_paused = true)]
async fn skips_deleted_disabled_and_locked_clips_before_reading_bytes() {
    for state in ["deleted", "disabled", "locked"] {
        let rig = rig();
        rig.queue.enqueue("0");
        degrade(&rig, state);
        advance(1000).await;
        assert_eq!(rig.engine.call_count(), 0, "{state}");
        assert!(lock(&rig.host.reads).is_empty(), "{state}");
        assert!(rig.host.stored().is_empty(), "{state}");
        rig.queue.stop();
    }
}

// "discards a result when %s during recognition"
#[tokio::test(start_paused = true)]
async fn discards_a_result_when_the_clip_is_deleted_or_ocr_stops_during_recognition() {
    for state in ["deleted", "disabled", "locked"] {
        let rig = rig();
        rig.queue.enqueue("0");
        advance(1000).await;
        degrade(&rig, state);
        rig.engine.resolve(0, "private text");
        advance(1000).await;
        assert!(rig.host.stored().is_empty(), "{state}");
        rig.queue.stop();
    }
}

// "caps text at 20,000 UTF-16 units" (idle worker release is owned by the engine)
#[tokio::test(start_paused = true)]
async fn caps_text_at_twenty_thousand_utf16_units() {
    let rig = rig();
    rig.queue.enqueue("0");
    advance(1000).await;
    rig.engine.resolve(0, &"x".repeat(OCR_TEXT_LIMIT + 10));
    advance(1000).await;
    assert_eq!(
        rig.host.stored(),
        [("0".to_owned(), "x".repeat(OCR_TEXT_LIMIT))]
    );
    rig.queue.stop();
}

// "bounds pending work and cancels without storing a stale result"
#[tokio::test(start_paused = true)]
async fn bounds_pending_work_and_cancels_without_storing_a_stale_result() {
    let rig = rig();
    for index in 0..40 {
        rig.queue.enqueue(&index.to_string());
    }
    advance(1000).await;
    for index in 0..OCR_QUEUE_LIMIT {
        rig.engine.resolve(index, "text");
        advance(1000).await;
    }
    assert_eq!(rig.engine.call_count(), OCR_QUEUE_LIMIT);
    rig.queue.enqueue("39");
    advance(1000).await;
    assert_eq!(rig.engine.call_count(), OCR_QUEUE_LIMIT + 1);
    rig.queue.stop();
    advance(1).await;
    assert_eq!(
        rig.engine.cancelled(),
        1,
        "stop drops the running recognition"
    );
    rig.engine.resolve(OCR_QUEUE_LIMIT, "stale");
    advance(1000).await;
    assert_eq!(rig.host.stored().len(), OCR_QUEUE_LIMIT);
}

// `stop` leaves the queue usable.
#[tokio::test(start_paused = true)]
async fn accepts_new_clips_after_a_stop() {
    let rig = rig();
    rig.queue.enqueue("0");
    rig.queue.enqueue("1");
    advance(1000).await;
    rig.queue.stop();
    advance(5000).await;
    assert_eq!(rig.engine.call_count(), 1, "the dropped clip never runs");
    rig.queue.enqueue("2");
    advance(1000).await;
    rig.engine.resolve(1, "fresh");
    advance(1000).await;
    assert_eq!(rig.host.stored(), [("2".to_owned(), "fresh".to_owned())]);
}

// "never cuts a surrogate pair when capping"
#[tokio::test(start_paused = true)]
async fn never_cuts_a_surrogate_pair_when_capping() {
    let rig = rig();
    rig.queue.enqueue("0");
    advance(1000).await;
    rig.engine
        .resolve(0, &format!("{}😀 tail", "x".repeat(19_999)));
    advance(1000).await;
    assert_eq!(rig.host.stored(), [("0".to_owned(), "x".repeat(19_999))]);
    rig.queue.stop();
}

// "abandons a hung recognition at the job deadline, releases the engine and continues"
#[tokio::test(start_paused = true)]
async fn abandons_a_hung_recognition_at_the_deadline_and_continues() {
    let rig = rig();
    rig.queue.enqueue("0");
    rig.queue.enqueue("1");
    advance(1000).await;
    assert_eq!(rig.engine.call_count(), 1);
    advance(OCR_JOB_TIMEOUT_MS).await;
    assert_eq!(rig.engine.cancelled(), 1, "the hung engine call is dropped");
    assert!(rig.host.stored().is_empty());
    advance(1000).await;
    assert_eq!(rig.engine.call_count(), 2);
    rig.engine.resolve(1, "next clip");
    advance(1000).await;
    assert_eq!(
        rig.host.stored(),
        [("1".to_owned(), "next clip".to_owned())]
    );
    rig.queue.stop();
}

// Every engine error means "skip this clip": nothing is stored and the queue continues.
#[tokio::test(start_paused = true)]
async fn skips_a_clip_the_engine_fails_on() {
    let rig = rig();
    rig.queue.enqueue("0");
    rig.queue.enqueue("1");
    advance(1000).await;
    rig.engine.fail(0, "OCR_FAILED");
    advance(1000).await;
    assert!(rig.host.stored().is_empty());
    rig.engine.resolve(1, "after failure");
    advance(1000).await;
    assert_eq!(
        rig.host.stored(),
        [("1".to_owned(), "after failure".to_owned())]
    );
    rig.queue.stop();
}

#[test]
fn normalization_follows_ecmascript_whitespace_and_the_utf16_cap() {
    assert_eq!(
        normalize_ocr_text("  Ciao\t mondo\n\n Hello  "),
        "Ciao mondo Hello"
    );
    assert_eq!(normalize_ocr_text("a\u{00A0}\u{3000}b\u{FEFF}"), "a b");
    assert_eq!(normalize_ocr_text(" \n\t "), "");
    assert_eq!(normalize_ocr_text(""), "");
    assert_eq!(normalize_ocr_text("ünï💡"), "ünï💡");
    assert_eq!(
        normalize_ocr_text(&"y".repeat(30_000)),
        "y".repeat(OCR_TEXT_LIMIT)
    );
    // 19,999 units then a pair: the pair would be cut in half, so it is dropped whole.
    let near_limit = format!("{}💡 tail", "x".repeat(19_999));
    assert_eq!(normalize_ocr_text(&near_limit), "x".repeat(19_999));
}

#[tokio::test]
async fn the_store_host_reads_settings_catalog_and_original_bytes() {
    let harness = Harness::plain().await;
    let host = StoreOcrHost::new(harness.store.clone(), harness.hub.clone());
    let url = image_url(b"png-bytes");
    harness
        .seed(vec![
            clip("image", ClipboardType::Image, &url, 2.0),
            text("note", "just text", 1.0),
        ])
        .await;
    harness.events.drain();

    assert!(host.enabled().await);
    assert!(host.exists("image").await);
    assert!(!host.exists("note").await, "only images are recognized");
    assert!(!host.exists("absent").await);
    assert_eq!(host.image("image").await, Some(b"png-bytes".to_vec()));
    assert_eq!(host.image("note").await, None);
    assert_eq!(host.image("absent").await, None);

    host.set_text("image", "Fattura 42".into()).await.unwrap();
    let catalog = harness.store.get_catalog().await.unwrap();
    let entry = catalog
        .entries
        .iter()
        .find(|entry| entry.id == "image")
        .unwrap();
    assert_eq!(entry.ocr_text.as_deref(), Some("Fattura 42"));
    assert_eq!(harness.events.drain(), [invalidated(catalog.revision)]);

    harness
        .store
        .transact(vec![HistoryCommand::UpdateSettings(
            json!({ "ocrEnabled": false }),
        )])
        .await
        .unwrap();
    assert!(!host.enabled().await);
}
