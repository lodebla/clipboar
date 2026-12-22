//! Broker behavior against in-memory windows. Paused virtual time, no real sleeps.
//!
//! Ported oracle groups:
//! * `tests/unit/electron/ocr-recognizer.test.ts` ("desktop OCR worker lifecycle"): idle crash and
//!   backoff, active failure then recovery, cancellation ignoring stale replies.
//! * `tests/unit/electron/ocr-worker.test.ts` ("desktop OCR initialization recovery"): a failed
//!   start backs off before a fresh engine is tried.
//! * `tests/unit/bex/ocr-recognizer.test.ts` ("offscreen recognition lifecycle"): a warm window
//!   serves consecutive jobs and is released after the idle period.
//! * `tests/unit/bex/ocr-offscreen.test.ts` ("offscreen OCR initialization"): unavailable runtime.
//!
//! New in the webview design: generation/job binding of replies, heartbeat watchdog and ceiling,
//! the result limit, and native-destroy re-entrancy.
use super::*;
use crate::ocr::WindowError;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::sync::{Notify, watch};
use tokio::time::advance;

const PNG: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Load {
    Immediate,
    /// The page never finishes loading; it fails once the window is destroyed.
    Never,
    Fail,
}

#[derive(Clone)]
enum Open {
    Ready,
    Fail,
    Hang,
    /// Completes when the gate is notified.
    Gated(Arc<Notify>),
}

struct HostState {
    windows: Mutex<Vec<Arc<FakeWindow>>>,
    next_generation: AtomicU64,
    load: Mutex<Load>,
    open: Mutex<Open>,
    open_calls: AtomicUsize,
}

#[derive(Clone)]
struct FakeHost(Arc<HostState>);

impl FakeHost {
    fn new() -> Self {
        Self(Arc::new(HostState {
            windows: Mutex::new(Vec::new()),
            next_generation: AtomicU64::new(0),
            load: Mutex::new(Load::Immediate),
            open: Mutex::new(Open::Ready),
            open_calls: AtomicUsize::new(0),
        }))
    }

    fn set_load(&self, load: Load) {
        *lock(&self.0.load) = load;
    }

    fn set_open(&self, open: Open) {
        *lock(&self.0.open) = open;
    }

    /// How many windows were created.
    fn opened(&self) -> usize {
        lock(&self.0.windows).len()
    }

    fn open_calls(&self) -> usize {
        self.0.open_calls.load(Ordering::SeqCst)
    }

    fn window(&self, index: usize) -> Arc<FakeWindow> {
        lock(&self.0.windows)
            .get(index)
            .cloned()
            .unwrap_or_else(|| panic!("window {index} was never opened"))
    }
}

#[async_trait]
impl OcrWindowHost for FakeHost {
    async fn open(&self, lost: LostCallback) -> Result<Arc<dyn OcrWindow>, WindowError> {
        self.0.open_calls.fetch_add(1, Ordering::SeqCst);
        let open = lock(&self.0.open).clone();
        match open {
            Open::Ready => {}
            Open::Fail => return Err(WindowError("fake open failure")),
            Open::Hang => std::future::pending::<()>().await,
            Open::Gated(gate) => gate.notified().await,
        }
        let (destroyed, _) = watch::channel(false);
        let window = Arc::new(FakeWindow {
            generation: self.0.next_generation.fetch_add(1, Ordering::SeqCst) + 1,
            load: *lock(&self.0.load),
            lost,
            scripts: Mutex::new(Vec::new()),
            eval_fails: AtomicBool::new(false),
            destroyed,
        });
        lock(&self.0.windows).push(window.clone());
        Ok(window)
    }
}

struct FakeWindow {
    generation: u64,
    load: Load,
    lost: LostCallback,
    scripts: Mutex<Vec<String>>,
    eval_fails: AtomicBool,
    destroyed: watch::Sender<bool>,
}

impl FakeWindow {
    fn scripts(&self) -> Vec<String> {
        lock(&self.scripts).clone()
    }

    /// The id inside the `nth` submitted `submit("<id>","data:…")` call.
    fn job_id(&self, nth: usize) -> String {
        let scripts = lock(&self.scripts);
        let script = scripts.get(nth).expect("script was submitted");
        let rest = script
            .strip_prefix("window.__ocrRuntime.submit(\"")
            .expect("the fixed submit call");
        rest[..rest.find('"').expect("closing quote")].to_owned()
    }

    fn is_destroyed(&self) -> bool {
        *self.destroyed.borrow()
    }

    /// The native window dies on its own (renderer crash, OS): the host reports it.
    fn crash(&self) {
        self.destroy();
    }

    /// A late duplicate of the lost report, as a slow event loop could deliver.
    fn echo_lost(&self) {
        (self.lost)(self.generation);
    }

    fn fail_eval(&self) {
        self.eval_fails.store(true, Ordering::SeqCst);
    }
}

#[async_trait]
impl OcrWindow for FakeWindow {
    fn generation(&self) -> u64 {
        self.generation
    }

    async fn loaded(&self) -> Result<(), WindowError> {
        match self.load {
            Load::Immediate => Ok(()),
            Load::Fail => Err(WindowError("fake load failure")),
            Load::Never => {
                let mut destroyed = self.destroyed.subscribe();
                let _ = destroyed.wait_for(|destroyed| *destroyed).await;
                Err(WindowError("fake window destroyed before loading"))
            }
        }
    }

    fn eval(&self, script: String) -> Result<(), WindowError> {
        if self.eval_fails.load(Ordering::SeqCst) {
            return Err(WindowError("fake eval failure"));
        }
        lock(&self.scripts).push(script);
        Ok(())
    }

    /// Like a native destroy, the "closed" report arrives synchronously on the caller's stack: it
    /// proves the broker never destroys a window while holding its state lock.
    fn destroy(&self) {
        if !self.destroyed.send_replace(true) {
            (self.lost)(self.generation);
        }
    }
}

type Job = tokio::task::JoinHandle<DesktopResult<String>>;

/// One job the page received: where, and under which identity it may reply.
struct Submitted {
    window: Arc<FakeWindow>,
    generation: u64,
    id: String,
}

struct Harness {
    host: FakeHost,
    broker: Arc<Broker<FakeHost>>,
}

impl Harness {
    fn new() -> Self {
        let host = FakeHost::new();
        Self {
            broker: Arc::new(Broker::with_host(host.clone())),
            host,
        }
    }

    fn recognize(&self) -> Job {
        self.recognize_image(PNG)
    }

    fn recognize_image(&self, image: &'static [u8]) -> Job {
        let broker = self.broker.clone();
        tokio::spawn(async move { broker.recognize(image, "ita+eng").await })
    }

    /// Waits until window `window` received its `nth` job.
    async fn submitted(&self, window: usize, nth: usize) -> Submitted {
        let host = self.host.clone();
        settle_until(move || lock(&host.0.windows).get(window).is_some_and(|w| w.scripts().len() > nth)).await;
        let window = self.host.window(window);
        Submitted {
            generation: window.generation,
            id: window.job_id(nth),
            window,
        }
    }

    fn reply(&self, job: &Submitted, reply: OcrReply) -> Result<(), String> {
        self.broker.complete(job.generation, &job.id, reply)
    }
}

fn text(value: &str) -> OcrReply {
    OcrReply::Result { text: value.to_owned() }
}

/// Lets every runnable task run, bounded.
async fn settle() {
    for _ in 0..32 {
        tokio::task::yield_now().await;
    }
}

async fn settle_until(mut condition: impl FnMut() -> bool) {
    for _ in 0..1_000 {
        if condition() {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("the expected state was never reached");
}

/// Awaits a job; a job stuck forever fails after a virtual hour instead of hanging the test.
async fn finished(job: Job) -> DesktopResult<String> {
    tokio::time::timeout(Duration::from_secs(3600), job)
        .await
        .expect("job finished within a virtual hour")
        .expect("job task did not panic")
}

fn error_code(result: DesktopResult<String>) -> &'static str {
    result.expect_err("the job should fail").code
}

// ---- lifecycle: a warm window serves consecutive jobs (BEX "offscreen recognition lifecycle") ----

#[tokio::test(start_paused = true)]
async fn serves_consecutive_jobs_from_one_warm_window() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    assert_eq!(job.id, "ocr-1");
    assert_eq!(job.window.scripts(), [submit_script("ocr-1", ImageFormat::Png, PNG)]);
    h.reply(&job, text("hello")).expect("first reply");
    assert_eq!(finished(first).await.expect("text"), "hello");

    let second = h.recognize();
    let job = h.submitted(0, 1).await;
    assert_eq!(job.id, "ocr-2");
    h.reply(&job, text("next")).expect("second reply");
    assert_eq!(finished(second).await.expect("text"), "next");
    assert_eq!(h.host.opened(), 1, "the second job reused the warm window");
    assert!(!h.host.window(0).is_destroyed());
}

#[tokio::test(start_paused = true)]
async fn returns_the_page_text_unmodified() {
    // Normalization is the queue's job; the engine hands over exactly what the page recognized.
    let h = Harness::new();
    let job_handle = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("  Line one\n\nline\ttwo  ")).expect("reply");
    assert_eq!(finished(job_handle).await.expect("text"), "  Line one\n\nline\ttwo  ");
}

#[tokio::test(start_paused = true)]
async fn heartbeats_are_accepted_without_completing_the_job() {
    let h = Harness::new();
    let handle = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, OcrReply::Heartbeat).expect("heartbeat");
    h.reply(&job, OcrReply::Heartbeat).expect("heartbeat");
    settle().await;
    assert!(!handle.is_finished());
    h.reply(&job, text("done")).expect("result");
    assert_eq!(finished(handle).await.expect("text"), "done");
}

// ---- admission: language and image checks happen before any window exists ----

#[tokio::test(start_paused = true)]
async fn refuses_other_languages_and_unsupported_images_without_opening_a_window() {
    let h = Harness::new();
    for language in ["eng", "ita", "eng+ita", "ita+eng+fra", "ITA+ENG", ""] {
        let error = h.broker.recognize(PNG, language).await.expect_err("unsupported language");
        assert_eq!(error.code, code::UNSUPPORTED_LANGUAGE, "{language:?}");
    }
    let images: [&[u8]; 4] = [b"", b"plain text", b"<svg xmlns='http://www.w3.org/2000/svg'/>", &[0xFF, 0xD8]];
    for image in images {
        let error = h.broker.recognize(image, "ita+eng").await.expect_err("invalid image");
        assert_eq!(error.code, code::INVALID_IMAGE);
    }
    assert_eq!(h.host.open_calls(), 0);
}

// ---- serialization: one job at a time, in arrival order ----

#[tokio::test(start_paused = true)]
async fn serves_concurrent_callers_one_at_a_time_in_arrival_order() {
    let h = Harness::new();
    let a = h.recognize();
    let a_job = h.submitted(0, 0).await;
    let b = h.recognize();
    let c = h.recognize();
    settle().await;
    assert_eq!(h.host.window(0).scripts().len(), 1, "later callers wait for their turn");

    h.reply(&a_job, text("a")).expect("a");
    assert_eq!(finished(a).await.expect("a"), "a");
    let b_job = h.submitted(0, 1).await;
    settle().await;
    assert_eq!(h.host.window(0).scripts().len(), 2, "c still waits behind b");
    h.reply(&b_job, text("b")).expect("b");
    assert_eq!(finished(b).await.expect("b"), "b");
    let c_job = h.submitted(0, 2).await;
    assert_eq!([a_job.id, b_job.id, c_job.id.clone()], ["ocr-1", "ocr-2", "ocr-3"]);
    h.reply(&c_job, text("c")).expect("c");
    assert_eq!(finished(c).await.expect("c"), "c");
    assert_eq!(h.host.opened(), 1);
}

// ---- protocol: replies are bound to the window generation and the pending job id ----

#[tokio::test(start_paused = true)]
async fn refuses_replies_from_other_generations_unknown_jobs_and_duplicates() {
    let h = Harness::new();
    assert!(
        h.broker.complete(1, "ocr-1", OcrReply::Heartbeat).is_err(),
        "nothing is pending before the first job"
    );

    let handle = h.recognize();
    let job = h.submitted(0, 0).await;
    let stale = h.broker.complete(job.generation + 1, &job.id, text("stale"));
    assert_eq!(stale, Err("The OCR runtime window is not current".to_owned()));
    let unknown = h.broker.complete(job.generation, "ocr-999", text("unknown"));
    assert_eq!(unknown, Err("Unknown OCR job".to_owned()));
    assert!(h.broker.complete(job.generation + 1, &job.id, OcrReply::Failure).is_err());
    settle().await;
    assert!(!handle.is_finished(), "refused replies must not touch the pending job");

    h.reply(&job, text("ok")).expect("the real reply");
    assert_eq!(finished(handle).await.expect("text"), "ok");
    assert_eq!(
        h.reply(&job, text("again")),
        Err("No OCR job is pending".to_owned()),
        "a duplicate terminal reply"
    );
    assert!(h.reply(&job, OcrReply::Heartbeat).is_err(), "a heartbeat after the result");
}

#[tokio::test(start_paused = true)]
async fn a_reply_for_an_earlier_job_cannot_complete_the_next_one() {
    let h = Harness::new();
    let first = h.recognize();
    let old = h.submitted(0, 0).await;
    h.reply(&old, text("one")).expect("first");
    assert_eq!(finished(first).await.expect("text"), "one");

    let second = h.recognize();
    let current = h.submitted(0, 1).await;
    assert!(h.reply(&old, text("replayed")).is_err());
    settle().await;
    assert!(!second.is_finished());
    h.reply(&current, text("two")).expect("second");
    assert_eq!(finished(second).await.expect("text"), "two");
}

// ---- failure: a worker failure discards the window and backs off (oracle: error/exit/message) ----

#[tokio::test(start_paused = true)]
async fn a_worker_failure_destroys_the_window_and_pauses_for_the_backoff() {
    let h = Harness::new();
    let failing = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, OcrReply::Failure).expect("a failure reply is accepted");
    assert_eq!(error_code(finished(failing).await), code::FAILED);
    assert!(h.host.window(0).is_destroyed());

    assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);
    advance(OCR_BACKOFF - Duration::from_millis(1)).await;
    assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);
    assert_eq!(h.host.opened(), 1, "no window is created during the backoff");

    advance(Duration::from_millis(1)).await;
    let retry = h.recognize();
    let job = h.submitted(1, 0).await;
    h.reply(&job, text("ok")).expect("fresh window reply");
    assert_eq!(finished(retry).await.expect("text"), "ok");
    assert_eq!(h.host.opened(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_window_lost_during_a_job_fails_it_and_a_later_job_recovers() {
    let h = Harness::new();
    let pending = h.recognize();
    let job = h.submitted(0, 0).await;
    h.host.window(0).crash();
    assert_eq!(error_code(finished(pending).await), code::FAILED);
    assert!(h.reply(&job, text("late")).is_err(), "the dead page's reply is refused");

    assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);
    advance(OCR_BACKOFF).await;
    let next = h.recognize();
    let job = h.submitted(1, 0).await;
    h.reply(&job, text("ok")).expect("fresh window reply");
    assert_eq!(finished(next).await.expect("text"), "ok");
}

#[tokio::test(start_paused = true)]
async fn an_idle_crash_pauses_the_engine_and_the_next_job_gets_a_fresh_window() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("hello")).expect("reply");
    assert_eq!(finished(first).await.expect("text"), "hello");

    h.host.window(0).crash();
    assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);
    advance(OCR_BACKOFF).await;
    let next = h.recognize();
    let job = h.submitted(1, 0).await;
    h.reply(&job, text("next")).expect("reply");
    assert_eq!(finished(next).await.expect("text"), "next");
    assert_eq!(h.host.opened(), 2);
}

#[tokio::test(start_paused = true)]
async fn a_stale_lost_report_does_not_disturb_the_current_window() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("one")).expect("reply");
    assert_eq!(finished(first).await.expect("text"), "one");
    h.host.window(0).crash();
    advance(OCR_BACKOFF).await;

    let second = h.recognize();
    let job = h.submitted(1, 0).await;
    h.host.window(0).echo_lost();
    h.reply(&job, text("two")).expect("reply");
    assert_eq!(finished(second).await.expect("text"), "two");

    let third = h.recognize();
    let job = h.submitted(1, 1).await;
    h.reply(&job, text("three")).expect("reply");
    assert_eq!(finished(third).await.expect("text"), "three");
    assert_eq!(h.host.opened(), 2, "the stale report started no backoff and no new window");
}

// ---- cancellation: dropping the recognize future stops the page ----

#[tokio::test(start_paused = true)]
async fn a_cancelled_job_destroys_its_window_and_stale_replies_are_ignored() {
    let h = Harness::new();
    let cancelled = h.recognize();
    let stale = h.submitted(0, 0).await;
    cancelled.abort();
    settle().await;
    assert!(stale.window.is_destroyed(), "the page may still be recognizing for nobody");
    assert!(h.reply(&stale, text("stale")).is_err());

    // Cancellation is not a failure: no backoff.
    let next = h.recognize();
    let fresh = h.submitted(1, 0).await;
    assert!(h.reply(&stale, text("stale")).is_err());
    h.reply(&fresh, text("fresh")).expect("fresh reply");
    assert_eq!(finished(next).await.expect("text"), "fresh");
}

#[tokio::test(start_paused = true)]
async fn cancelling_the_running_job_hands_the_turn_to_the_next_caller_on_a_new_window() {
    let h = Harness::new();
    let running = h.recognize();
    let first = h.submitted(0, 0).await;
    let waiting = h.recognize();
    settle().await;
    running.abort();

    let second = h.submitted(1, 0).await;
    assert!(first.window.is_destroyed());
    h.reply(&second, text("second")).expect("reply");
    assert_eq!(finished(waiting).await.expect("text"), "second");
}

#[tokio::test(start_paused = true)]
async fn cancelling_a_queued_caller_does_not_disturb_the_running_job() {
    let h = Harness::new();
    let running = h.recognize();
    let job = h.submitted(0, 0).await;
    let queued = h.recognize();
    settle().await;
    queued.abort();
    settle().await;
    assert!(!job.window.is_destroyed());
    h.reply(&job, text("kept")).expect("reply");
    assert_eq!(finished(running).await.expect("text"), "kept");
    assert_eq!(h.host.window(0).scripts().len(), 1, "the cancelled caller never submitted");
}

// ---- watchdog: silence, heartbeats and the ceiling ----

#[tokio::test(start_paused = true)]
async fn a_silent_job_times_out_destroys_its_window_and_does_not_back_off() {
    let h = Harness::new();
    let silent = h.recognize();
    let job = h.submitted(0, 0).await;
    advance(OCR_JOB_TIMEOUT - Duration::from_millis(1)).await;
    settle().await;
    assert!(!silent.is_finished());
    advance(Duration::from_millis(1)).await;
    assert_eq!(error_code(finished(silent).await), code::TIMEOUT);
    assert!(job.window.is_destroyed());
    assert!(h.reply(&job, text("late")).is_err(), "the abandoned page cannot answer any more");

    let next = h.recognize();
    let job = h.submitted(1, 0).await;
    h.reply(&job, text("ok")).expect("reply");
    assert_eq!(finished(next).await.expect("text"), "ok", "a timeout starts no backoff");
}

#[tokio::test(start_paused = true)]
async fn each_heartbeat_restarts_the_silence_limit() {
    let h = Harness::new();
    let handle = h.recognize();
    let job = h.submitted(0, 0).await;
    advance(OCR_JOB_TIMEOUT - Duration::from_millis(1)).await;
    h.reply(&job, OcrReply::Heartbeat).expect("heartbeat");
    settle().await;
    advance(OCR_JOB_TIMEOUT - Duration::from_millis(1)).await;
    settle().await;
    assert!(!handle.is_finished(), "alive well past the first limit");

    // One more silent limit after the heartbeat ends the job.
    advance(Duration::from_millis(1)).await;
    assert_eq!(error_code(finished(handle).await), code::TIMEOUT);
}

#[tokio::test(start_paused = true)]
async fn a_job_that_keeps_heartbeating_still_ends_at_the_ceiling() {
    let h = Harness::new();
    let handle = h.recognize();
    let job = h.submitted(0, 0).await;
    let step = Duration::from_secs(100);
    let mut elapsed = Duration::ZERO;
    while elapsed + step < OCR_JOB_CEILING {
        advance(step).await;
        elapsed += step;
        h.reply(&job, OcrReply::Heartbeat).expect("heartbeat");
        settle().await;
        assert!(!handle.is_finished(), "alive at {elapsed:?}");
    }
    advance(OCR_JOB_CEILING - elapsed).await;
    assert_eq!(error_code(finished(handle).await), code::TIMEOUT);
    assert!(job.window.is_destroyed());
    assert!(h.reply(&job, OcrReply::Heartbeat).is_err());
}

// ---- result limit: at most 20,000 UTF-16 units ----

#[tokio::test(start_paused = true)]
async fn results_up_to_the_limit_are_returned_verbatim() {
    for value in [
        "a".repeat(OCR_RESULT_LIMIT),
        "\u{1F600}".repeat(OCR_RESULT_LIMIT / 2),
        String::new(),
    ] {
        let h = Harness::new();
        let handle = h.recognize();
        let job = h.submitted(0, 0).await;
        h.reply(&job, text(&value)).expect("within the limit");
        assert_eq!(finished(handle).await.expect("text"), value);
    }
}

#[tokio::test(start_paused = true)]
async fn longer_results_fail_the_job_and_are_refused_at_the_sink() {
    // An astral character is two UTF-16 units, so 10,001 of them is over the limit.
    for value in ["a".repeat(OCR_RESULT_LIMIT + 1), "\u{1F600}".repeat(OCR_RESULT_LIMIT / 2 + 1)] {
        let h = Harness::new();
        let handle = h.recognize();
        let job = h.submitted(0, 0).await;
        assert_eq!(h.reply(&job, text(&value)), Err("The OCR result is too long".to_owned()));
        let error = finished(handle).await.expect_err("oversized result fails the job");
        assert_eq!(error.code, code::FAILED);
        assert_eq!(error.message, "OCR recognition failed", "no recognized text in errors");
        assert!(job.window.is_destroyed());
        assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);
    }
}

// ---- unavailable runtime (BEX "offscreen OCR initialization", oracle ocr-worker recovery) ----

#[tokio::test(start_paused = true)]
async fn a_page_that_never_loads_is_unavailable_after_the_load_timeout_then_backs_off() {
    let h = Harness::new();
    h.host.set_load(Load::Never);
    let handle = h.recognize();
    settle().await;
    advance(OCR_LOAD_TIMEOUT - Duration::from_millis(1)).await;
    settle().await;
    assert!(!handle.is_finished());
    advance(Duration::from_millis(1)).await;
    assert_eq!(error_code(finished(handle).await), code::UNAVAILABLE);
    assert!(h.host.window(0).is_destroyed());
    assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);

    h.host.set_load(Load::Immediate);
    advance(OCR_BACKOFF).await;
    let next = h.recognize();
    let job = h.submitted(1, 0).await;
    h.reply(&job, text("ok")).expect("reply");
    assert_eq!(finished(next).await.expect("text"), "ok");
}

#[tokio::test(start_paused = true)]
async fn a_page_that_fails_to_load_is_unavailable_at_once() {
    let h = Harness::new();
    h.host.set_load(Load::Fail);
    assert_eq!(error_code(finished(h.recognize()).await), code::UNAVAILABLE);
    assert!(h.host.window(0).is_destroyed());
    assert!(h.host.window(0).scripts().is_empty(), "no job reached a page that never loaded");
}

#[tokio::test(start_paused = true)]
async fn a_window_that_cannot_be_created_is_unavailable_then_backs_off() {
    let h = Harness::new();
    h.host.set_open(Open::Fail);
    assert_eq!(error_code(finished(h.recognize()).await), code::UNAVAILABLE);
    assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);
    assert_eq!(h.host.open_calls(), 1);

    h.host.set_open(Open::Ready);
    advance(OCR_BACKOFF).await;
    let next = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("ok")).expect("reply");
    assert_eq!(finished(next).await.expect("text"), "ok");
}

#[tokio::test(start_paused = true)]
async fn window_creation_that_hangs_is_unavailable_after_the_load_timeout() {
    let h = Harness::new();
    h.host.set_open(Open::Hang);
    let handle = h.recognize();
    settle().await;
    advance(OCR_LOAD_TIMEOUT).await;
    assert_eq!(error_code(finished(handle).await), code::UNAVAILABLE);
    assert_eq!(h.host.opened(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_page_that_refuses_the_script_fails_the_job_and_backs_off() {
    let h = Harness::new();
    let warm = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("warm")).expect("reply");
    assert_eq!(finished(warm).await.expect("text"), "warm");

    h.host.window(0).fail_eval();
    let error = finished(h.recognize()).await.expect_err("eval failure");
    assert_eq!(error.code, code::FAILED);
    assert!(!error.message.contains("data:"), "{}", error.message);
    assert!(h.host.window(0).is_destroyed());
    assert_eq!(error_code(finished(h.recognize()).await), code::BACKOFF);
}

// ---- shutdown ----

#[tokio::test(start_paused = true)]
async fn shutdown_stops_the_pending_job_destroys_the_window_and_refuses_more_work() {
    let h = Harness::new();
    let pending = h.recognize();
    let job = h.submitted(0, 0).await;
    h.broker.shutdown();
    assert_eq!(error_code(finished(pending).await), code::STOPPED);
    assert!(job.window.is_destroyed());
    assert!(h.reply(&job, text("late")).is_err());
    assert_eq!(error_code(finished(h.recognize()).await), code::STOPPED);
    advance(OCR_BACKOFF * 2).await;
    assert_eq!(error_code(finished(h.recognize()).await), code::STOPPED, "shutdown is permanent");
    assert_eq!(h.host.opened(), 1);
    h.broker.shutdown();
}

#[tokio::test(start_paused = true)]
async fn shutdown_while_idle_destroys_the_warm_window_and_its_countdown() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("warm")).expect("reply");
    assert_eq!(finished(first).await.expect("text"), "warm");
    h.broker.shutdown();
    assert!(h.host.window(0).is_destroyed());
    advance(OCR_IDLE * 2).await;
    settle().await;
    assert_eq!(error_code(finished(h.recognize()).await), code::STOPPED);
}

#[tokio::test(start_paused = true)]
async fn shutdown_while_the_page_loads_is_reported_as_stopped() {
    let h = Harness::new();
    h.host.set_load(Load::Never);
    let handle = h.recognize();
    settle().await;
    h.broker.shutdown();
    settle().await;
    assert_eq!(error_code(finished(handle).await), code::STOPPED);
    assert!(h.host.window(0).is_destroyed());
}

#[tokio::test(start_paused = true)]
async fn a_window_created_after_shutdown_is_destroyed_immediately() {
    let h = Harness::new();
    let gate = Arc::new(Notify::new());
    h.host.set_open(Open::Gated(gate.clone()));
    let handle = h.recognize();
    settle().await;
    h.broker.shutdown();
    gate.notify_one();
    assert_eq!(error_code(finished(handle).await), code::STOPPED);
    assert!(h.host.window(0).is_destroyed());
}

#[tokio::test(start_paused = true)]
async fn dropping_the_broker_destroys_its_window() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("warm")).expect("reply");
    assert_eq!(finished(first).await.expect("text"), "warm");
    let window = h.host.window(0);
    let Harness { host: _host, broker } = h;
    drop(broker);
    assert!(window.is_destroyed());
}

// ---- idle release ----

#[tokio::test(start_paused = true)]
async fn a_warm_window_is_released_after_the_idle_period_without_a_backoff() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("one")).expect("reply");
    assert_eq!(finished(first).await.expect("text"), "one");

    advance(OCR_IDLE - Duration::from_millis(1)).await;
    settle().await;
    assert!(!h.host.window(0).is_destroyed());
    advance(Duration::from_millis(1)).await;
    settle().await;
    assert!(h.host.window(0).is_destroyed());

    let second = h.recognize();
    let job = h.submitted(1, 0).await;
    h.reply(&job, text("two")).expect("reply");
    assert_eq!(finished(second).await.expect("text"), "two", "releasing an idle window is not a failure");
}

#[tokio::test(start_paused = true)]
async fn a_new_job_restarts_the_idle_countdown() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("one")).expect("reply");
    assert_eq!(finished(first).await.expect("text"), "one");

    advance(Duration::from_secs(20)).await;
    let second = h.recognize();
    let job = h.submitted(0, 1).await;
    h.reply(&job, text("two")).expect("reply");
    assert_eq!(finished(second).await.expect("text"), "two");

    // The first countdown would have fired at +30 s; the second one runs until +50 s.
    advance(Duration::from_secs(15)).await;
    settle().await;
    assert!(!h.host.window(0).is_destroyed());
    advance(Duration::from_secs(14)).await;
    settle().await;
    assert!(!h.host.window(0).is_destroyed());
    advance(Duration::from_secs(1)).await;
    settle().await;
    assert!(h.host.window(0).is_destroyed());
    assert_eq!(h.host.opened(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_job_in_flight_is_never_released_as_idle() {
    let h = Harness::new();
    let first = h.recognize();
    let job = h.submitted(0, 0).await;
    h.reply(&job, text("one")).expect("reply");
    assert_eq!(finished(first).await.expect("text"), "one");

    advance(OCR_IDLE - Duration::from_secs(1)).await;
    let second = h.recognize();
    let job = h.submitted(0, 1).await;
    advance(Duration::from_secs(60)).await;
    settle().await;
    assert!(!job.window.is_destroyed(), "heartbeat-less but within the silence limit");
    h.reply(&job, text("two")).expect("reply");
    assert_eq!(finished(second).await.expect("text"), "two");
}

// ---- type-level contract ----

#[test]
fn the_broker_is_usable_as_the_engine_port_and_the_completion_sink() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Broker<FakeHost>>();
    let broker = Arc::new(Broker::with_host(FakeHost::new()));
    let _engine: Arc<dyn OcrEngine> = broker.clone();
    let _sink: Arc<dyn OcrCompletionSink> = broker;
}
