//! Serial, bounded OCR queue for image clips: port of `src/shared/ocr-queue.ts` and its
//! composition in `src-electron/runtime/app-runtime.ts` (`createOcrQueue` wiring and
//! the "new image clip" enqueue shared by capture and derived images).
//!
//! Only clip ids wait in memory; the original bytes are read immediately before a
//! recognition. At most one job runs at a time, 500 ms after the previous job ended, so
//! recognition never competes with the capture path. Every job re-checks that OCR is
//! still enabled and the clip still exists before it reads the bytes and again before
//! it stores the text, and a job whose generation was invalidated by [`OcrQueue::stop`]
//! is dropped without storing anything.
//!
//! # Engine contract
//!
//! [`OcrQueue`] drives a [`desktop_contracts::ports::OcrEngine`] and relies on three
//! properties the shell's engine provides:
//!
//! * the engine serializes callers and is *cancel-safe*: dropping the `recognize` future
//!   (the 120 s job deadline, [`OcrQueue::stop`]) destroys its worker, the counterpart of
//!   `recognizer.terminate()`, and the next call starts a fresh one;
//! * the engine releases its own worker after 30 s without work, so the queue keeps no
//!   idle timer;
//! * every engine error means "skip this clip": OCR is optional derived work and neither
//!   the image, the text nor the error is ever logged.
use async_trait::async_trait;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, STANDARD_NO_PAD},
};
use clipboard_manager_host::json::utf16;
use desktop_contracts::{
    ClipboardType, DesktopResult, HistoryCommand,
    ports::{HistoryStore, OcrEngine},
    string_len, trim_js,
    validation::slice_utf16,
};
use desktop_store::FileHistoryStore;
use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::sync::watch;

use crate::hub::Hub;

/// Pending clips beyond this many are dropped; they are picked up again by a later capture.
pub const OCR_QUEUE_LIMIT: usize = 16;
/// A recognition that has not finished after this long is abandoned (the engine call is dropped).
pub const OCR_JOB_TIMEOUT_MS: u64 = 120_000;
/// Pause between the moment a clip is queued (or the previous job ended) and the next job.
pub const OCR_YIELD_MS: u64 = 500;
/// The only language set the engine supports.
pub const OCR_LANGUAGE: &str = "ita+eng";
/// Longest stored OCR text in UTF-16 units (`CLIP_FIELD_LIMITS.ocrText`).
pub const OCR_TEXT_LIMIT: usize = 20_000;

/// What the queue needs from the application, evaluated freshly for every job.
///
/// Failures are not reported: a host that cannot answer (locked profile, closed store)
/// answers "no" and the job is skipped.
#[async_trait]
pub trait OcrHost: Send + Sync {
    /// OCR is allowed right now: the setting is on, the profile is unlocked, the app is running.
    async fn enabled(&self) -> bool;
    /// The clip still exists and is an image.
    async fn exists(&self, id: &str) -> bool;
    /// Encoded bytes (PNG, JPEG, ...) of the clip's original image, `None` when unavailable.
    async fn image(&self, id: &str) -> Option<Vec<u8>>;
    /// Stores the recognized text of `id` (a lossless model string) and announces the commit.
    async fn set_text(&self, id: &str, text: String) -> DesktopResult<()>;
}

/// Collaborators of an [`OcrQueue`].
pub struct OcrQueueDeps {
    /// Application state the jobs read and write.
    pub host: Arc<dyn OcrHost>,
    /// The recognizer (the shell's hidden-webview engine in production).
    pub engine: Arc<dyn OcrEngine>,
    /// Runtime that runs the queue's timers and jobs.
    pub runtime: tokio::runtime::Handle,
}

/// The serial OCR queue. Cheap to clone; all clones share one queue.
#[derive(Clone)]
pub struct OcrQueue {
    inner: Arc<Inner>,
}

struct Inner {
    host: Arc<dyn OcrHost>,
    engine: Arc<dyn OcrEngine>,
    runtime: tokio::runtime::Handle,
    state: Mutex<State>,
    /// Bumped by [`OcrQueue::stop`]; a job started under an older value is stale.
    generation: watch::Sender<u64>,
}

#[derive(Default)]
struct State {
    pending: VecDeque<String>,
    queued: HashSet<String>,
    active: bool,
    /// Token of the armed yield timer; a timer whose token no longer matches was cancelled.
    timer: Option<u64>,
    next_timer: u64,
}

impl OcrQueue {
    /// Creates an empty queue. Nothing runs until [`OcrQueue::enqueue`].
    pub fn new(deps: OcrQueueDeps) -> Self {
        Self {
            inner: Arc::new(Inner {
                host: deps.host,
                engine: deps.engine,
                runtime: deps.runtime,
                state: Mutex::new(State::default()),
                generation: watch::Sender::new(0),
            }),
        }
    }

    /// Queues an image clip for recognition. Ignored while the id is already queued or
    /// running and while [`OCR_QUEUE_LIMIT`] ids are waiting.
    pub fn enqueue(&self, id: &str) {
        let mut state = self.inner.state();
        if state.queued.contains(id) || state.pending.len() >= OCR_QUEUE_LIMIT {
            return;
        }
        state.queued.insert(id.to_owned());
        state.pending.push_back(id.to_owned());
        Inner::schedule(&self.inner, &mut state);
    }

    /// Drops every queued id and cancels the running job: its engine call is dropped
    /// and its result is never stored. The queue stays usable and accepts new ids.
    pub fn stop(&self) {
        let mut state = self.inner.state();
        state.timer = None;
        state.pending.clear();
        state.queued.clear();
        self.inner
            .generation
            .send_modify(|generation| *generation += 1);
    }
}

impl Inner {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn generation(&self) -> u64 {
        *self.generation.borrow()
    }

    /// Arms the yield timer for the next job. A no-op while a job runs, a timer is armed
    /// or nothing waits.
    fn schedule(inner: &Arc<Self>, state: &mut State) {
        if state.active || state.timer.is_some() || state.pending.is_empty() {
            return;
        }
        state.next_timer += 1;
        let token = state.next_timer;
        state.timer = Some(token);
        let inner = Arc::clone(inner);
        let runtime = inner.runtime.clone();
        drop(runtime.spawn(async move {
            tokio::time::sleep(Duration::from_millis(OCR_YIELD_MS)).await;
            if inner.fire(token) {
                inner.run().await;
            }
        }));
    }

    /// Consumes the timer when it is still the armed one.
    fn fire(&self, token: u64) -> bool {
        let mut state = self.state();
        if state.timer != Some(token) {
            return false;
        }
        state.timer = None;
        true
    }

    async fn run(self: &Arc<Self>) {
        let (id, epoch) = {
            let mut state = self.state();
            let Some(id) = state.pending.pop_front() else {
                return;
            };
            state.active = true;
            (id, self.generation())
        };
        let _finish = Finish {
            inner: self,
            id: &id,
            epoch,
        };
        self.process(&id, epoch).await;
    }

    async fn process(&self, id: &str, epoch: u64) {
        if !self.current(epoch) || !self.host.enabled().await || !self.host.exists(id).await {
            return;
        }
        let Some(image) = self.host.image(id).await.filter(|bytes| !bytes.is_empty()) else {
            return;
        };
        if !self.current(epoch) || !self.host.enabled().await {
            return;
        }
        let Some(text) = self.recognize(&image, epoch).await else {
            return;
        };
        if !self.current(epoch) || !self.host.enabled().await || !self.host.exists(id).await {
            return;
        }
        // OCR is optional derived work: a failed store is dropped like any engine error.
        let _ = self.host.set_text(id, normalize_ocr_text(&text)).await;
    }

    fn current(&self, epoch: u64) -> bool {
        self.generation() == epoch
    }

    /// One engine call bounded by the job deadline and by the queue generation. `None`
    /// means skipped: failed, timed out or cancelled (the engine call is dropped).
    async fn recognize(&self, image: &[u8], epoch: u64) -> Option<String> {
        let mut changed = self.generation.subscribe();
        let cancelled = async {
            let _ = changed.wait_for(|generation| *generation != epoch).await;
        };
        let call = tokio::time::timeout(
            Duration::from_millis(OCR_JOB_TIMEOUT_MS),
            self.engine.recognize(image, OCR_LANGUAGE),
        );
        tokio::select! {
            biased;
            () = cancelled => None,
            outcome = call => outcome.ok()?.ok(),
        }
    }
}

/// The `finally` of a job: runs even when the job panics.
struct Finish<'a> {
    inner: &'a Arc<Inner>,
    id: &'a str,
    epoch: u64,
}

impl Drop for Finish<'_> {
    fn drop(&mut self) {
        let mut state = self.inner.state();
        let current = self.inner.current(self.epoch);
        if current {
            state.queued.remove(self.id);
        }
        state.active = false;
        if current || !state.pending.is_empty() {
            Inner::schedule(self.inner, &mut state);
        }
    }
}

/// Collapses whitespace runs to one space, trims, caps the text at [`OCR_TEXT_LIMIT`]
/// UTF-16 units and never leaves a lone high surrogate at the cut.
///
/// Works on lossless model strings: lone surrogates arrive and leave in the host codec's
/// `U+FDD0` convention, so the cap counts UTF-16 units like the TypeScript original.
pub fn normalize_ocr_text(text: &str) -> String {
    let mut collapsed = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if is_js_space(c) {
            if !in_space {
                collapsed.push(' ');
            }
            in_space = true;
        } else {
            collapsed.push(c);
            in_space = false;
        }
    }
    let mut capped = slice_utf16(trim_js(&collapsed), OCR_TEXT_LIMIT);
    if utf16(&capped)
        .last()
        .is_some_and(|unit| (0xD800..=0xDBFF).contains(&unit))
    {
        capped = slice_utf16(&capped, string_len(&capped) - 1);
    }
    capped
}

/// ECMAScript `\s`: the set `String.prototype.trim` removes.
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// [`OcrHost`] over the profile store: reads the setting, catalog and payloads of the
/// real repository and commits recognized text through the single writer.
pub struct StoreOcrHost {
    store: FileHistoryStore,
    hub: Arc<Hub>,
}

impl StoreOcrHost {
    /// Binds the host to a store and the hub that announces its commits.
    pub fn new(store: FileHistoryStore, hub: Arc<Hub>) -> Self {
        Self { store, hub }
    }
}

#[async_trait]
impl OcrHost for StoreOcrHost {
    async fn enabled(&self) -> bool {
        !self.store.crypto().is_locked()
            && self
                .store
                .get_shared_settings()
                .await
                .is_ok_and(|shared| shared.ocr_enabled)
    }

    async fn exists(&self, id: &str) -> bool {
        self.store.get_catalog().await.is_ok_and(|catalog| {
            catalog
                .entries
                .iter()
                .any(|entry| entry.id == id && entry.clip_type == ClipboardType::Image)
        })
    }

    async fn image(&self, id: &str) -> Option<Vec<u8>> {
        let payload = self.store.get_payload(id).await.ok()??;
        if payload.clip_type != ClipboardType::Image {
            return None;
        }
        data_url_bytes(&payload.content)
    }

    async fn set_text(&self, id: &str, text: String) -> DesktopResult<()> {
        let commit = self
            .store
            .transact(vec![HistoryCommand::SetOcrText {
                id: id.to_owned(),
                text,
            }])
            .await?;
        self.hub.history_changed(&commit, false);
        Ok(())
    }
}

/// Decodes the bytes of a base64 `data:image/*` URL.
fn data_url_bytes(content: &str) -> Option<Vec<u8>> {
    let (header, data) = content.split_once(',')?;
    if !header.get(..5)?.eq_ignore_ascii_case("data:") {
        return None;
    }
    let mut parameters = header[5..].split(';');
    let mime = parameters.next()?;
    if !mime.get(..6)?.eq_ignore_ascii_case("image/")
        || !parameters.any(|parameter| parameter.eq_ignore_ascii_case("base64"))
    {
        return None;
    }
    let compact: Vec<u8> = data
        .bytes()
        .filter(|byte| !byte.is_ascii_whitespace())
        .collect();
    STANDARD
        .decode(&compact)
        .or_else(|_| STANDARD_NO_PAD.decode(&compact))
        .ok()
        .filter(|bytes| !bytes.is_empty())
}

/// Queues the image clips among `ids` that have no OCR text yet when OCR is enabled:
/// the tail of every commit that adds an image (capture, derived image). Store errors
/// are ignored: OCR is optional derived work.
pub(crate) async fn enqueue_new_images(store: &FileHistoryStore, queue: &OcrQueue, ids: &[String]) {
    let Ok(shared) = store.get_shared_settings().await else {
        return;
    };
    if !shared.ocr_enabled {
        return;
    }
    let Ok(catalog) = store.get_catalog().await else {
        return;
    };
    for id in ids {
        let is_new_image = catalog.entries.iter().any(|entry| {
            entry.id == *id && entry.clip_type == ClipboardType::Image && entry.ocr_text.is_none()
        });
        if is_new_image {
            queue.enqueue(id);
        }
    }
}
