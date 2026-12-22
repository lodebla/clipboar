//! The OCR job state machine behind [`super::OcrBroker`].
//!
//! One hidden window runs at most one job at a time. A job moves through
//! `admitted -> window ready -> submitted -> (heartbeats) -> verdict`, and every verdict leaves the
//! broker consistent:
//!
//! * **result**: the window stays warm (its engine is cached by the page) until the idle timer or
//!   the next job.
//! * **worker failure / protocol violation**: the window is destroyed and a one-second backoff
//!   starts, exactly like `src-electron/ocr/recognizer.ts` discards a failed worker.
//! * **window lost** (destroyed by anyone but the broker): the pending job fails, the backoff
//!   starts, the next job re-creates and re-registers the window.
//! * **watchdog timeout / caller cancellation (the `recognize` future is dropped) / shutdown**:
//!   the window is destroyed (the page may still be recognizing) and late replies are refused.
//!
//! Replies are accepted only from the current window generation for the currently pending job id,
//! so a stale page or a duplicate reply can never complete another job. No state lock is held while
//! calling into a window: a native destroy may re-enter through [`LostCallback`] on the same thread.
use super::image::{ImageFormat, submit_script};
use super::window::{LostCallback, OcrWindow, OcrWindowHost};
use super::{
    OCR_BACKOFF, OCR_IDLE, OCR_JOB_CEILING, OCR_JOB_TIMEOUT, OCR_LANGUAGES, OCR_LOAD_TIMEOUT, OCR_RESULT_LIMIT, code,
};
use crate::ocr_contract::{OcrCompletionSink, OcrReply};
use async_trait::async_trait;
use desktop_contracts::ports::OcrEngine;
use desktop_contracts::{DesktopError, DesktopResult, string_len};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio::time::{Instant, sleep_until, timeout_at};

/// The OCR engine and completion sink over a window host. See the module docs for the lifecycle.
pub struct Broker<H: OcrWindowHost + 'static> {
    shared: Arc<Shared<H>>,
}

impl<H: OcrWindowHost + 'static> Broker<H> {
    /// A broker that creates its hidden windows through `host`.
    pub fn with_host(host: H) -> Self {
        let shared = Arc::new_cyclic(|me| Shared {
            me: me.clone(),
            host,
            turn: tokio::sync::Mutex::new(()),
            state: Mutex::new(State::default()),
        });
        Self { shared }
    }

    /// Destroys the window, fails the pending job with `OCR_STOPPED` and refuses all later work.
    pub fn shutdown(&self) {
        self.shared.shutdown();
    }
}

#[async_trait]
impl<H: OcrWindowHost + 'static> OcrEngine for Broker<H> {
    async fn recognize(&self, image: &[u8], language: &str) -> DesktopResult<String> {
        if language != OCR_LANGUAGES {
            return Err(DesktopError::new(
                code::UNSUPPORTED_LANGUAGE,
                "OCR supports only the ita+eng language set",
            ));
        }
        let format = ImageFormat::detect(image)
            .ok_or_else(|| DesktopError::new(code::INVALID_IMAGE, "Unsupported or oversized OCR image"))?;
        self.shared.run(image, format).await
    }
}

impl<H: OcrWindowHost + 'static> OcrCompletionSink for Broker<H> {
    fn complete(&self, generation: u64, job_id: &str, reply: OcrReply) -> Result<(), String> {
        self.shared.complete(generation, job_id, reply)
    }
}

struct Shared<H> {
    me: Weak<Shared<H>>,
    host: H,
    /// Held for a whole job: callers are served one at a time, in arrival order.
    turn: tokio::sync::Mutex<()>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// The current window, loaded or still loading.
    window: Option<Arc<dyn OcrWindow>>,
    pending: Option<Pending>,
    retry_after: Option<Instant>,
    jobs_started: u64,
    stopped: bool,
    idle_release: Option<JoinHandle<()>>,
}

struct Pending {
    job_id: String,
    generation: u64,
    signals: mpsc::UnboundedSender<Signal>,
}

enum Signal {
    /// The page is alive: re-arms the watchdog.
    Heartbeat,
    Verdict(Verdict),
}

enum Verdict {
    Text(String),
    /// The worker reported a failure, or sent a reply the protocol forbids.
    Failed,
    WindowLost,
    Stopped,
}

/// Cancels the pending job when dropped while it is still pending: a timed-out or abandoned job
/// must not leave a page recognizing an image nobody waits for.
struct JobGuard<'a, H: OcrWindowHost + 'static> {
    shared: &'a Shared<H>,
    job_id: String,
}

impl<H: OcrWindowHost + 'static> Drop for JobGuard<'_, H> {
    fn drop(&mut self) {
        self.shared.cancel(&self.job_id);
    }
}

/// Holds the turn for one `recognize` call and, when it ends, starts the idle countdown for the
/// window that is still warm (if any).
struct Turn<'a, H: OcrWindowHost + 'static> {
    shared: &'a Shared<H>,
    _lock: tokio::sync::MutexGuard<'a, ()>,
}

impl<H: OcrWindowHost + 'static> Drop for Turn<'_, H> {
    fn drop(&mut self) {
        self.shared.arm_idle();
    }
}

impl<H: OcrWindowHost + 'static> Shared<H> {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn run(&self, image: &[u8], format: ImageFormat) -> DesktopResult<String> {
        let _turn = Turn {
            shared: self,
            _lock: self.turn.lock().await,
        };
        self.admit()?;
        let window = self.ensure_window().await?;
        let (job, mut signals) = self.begin(&window)?;
        if window.eval(submit_script(&job.job_id, format, image)).is_err() {
            self.start_backoff();
            return Err(failed("The OCR runtime refused the job"));
        }
        match wait_for_verdict(&mut signals).await? {
            Verdict::Text(text) => Ok(text),
            Verdict::Failed => {
                self.discard(window.generation());
                self.start_backoff();
                Err(failed("OCR recognition failed"))
            }
            Verdict::WindowLost => Err(failed("The OCR runtime window closed")),
            Verdict::Stopped => Err(stopped()),
        }
    }

    /// Refuses work after shutdown and during the backoff; cancels a scheduled idle release.
    fn admit(&self) -> DesktopResult<()> {
        let mut state = self.state();
        if state.stopped {
            return Err(stopped());
        }
        if let Some(until) = state.retry_after {
            if Instant::now() < until {
                return Err(DesktopError::new(code::BACKOFF, "OCR is paused after a failure"));
            }
            state.retry_after = None;
        }
        if let Some(idle) = state.idle_release.take() {
            idle.abort();
        }
        Ok(())
    }

    /// The current window once its page has loaded, creating (and registering) it on first use.
    async fn ensure_window(&self) -> DesktopResult<Arc<dyn OcrWindow>> {
        let deadline = Instant::now() + OCR_LOAD_TIMEOUT;
        let existing = self.state().window.clone();
        let window = match existing {
            Some(window) => window,
            None => self.open_window(deadline).await?,
        };
        match timeout_at(deadline, window.loaded()).await {
            Ok(Ok(())) => Ok(window),
            _ => {
                self.discard(window.generation());
                Err(self.unavailable())
            }
        }
    }

    async fn open_window(&self, deadline: Instant) -> DesktopResult<Arc<dyn OcrWindow>> {
        let window = match timeout_at(deadline, self.host.open(self.lost_callback())).await {
            Ok(Ok(window)) => window,
            _ => return Err(self.unavailable()),
        };
        let was_stopped = {
            let mut state = self.state();
            if !state.stopped {
                state.window = Some(window.clone());
            }
            state.stopped
        };
        if was_stopped {
            window.destroy();
            return Err(stopped());
        }
        Ok(window)
    }

    fn lost_callback(&self) -> LostCallback {
        let me = self.me.clone();
        Arc::new(move |generation| {
            if let Some(shared) = me.upgrade() {
                shared.window_lost(generation);
            }
        })
    }

    /// Registers the pending job for `window`; fails if the window was lost since it loaded.
    fn begin(&self, window: &Arc<dyn OcrWindow>) -> DesktopResult<(JobGuard<'_, H>, mpsc::UnboundedReceiver<Signal>)> {
        let mut state = self.state();
        if state.stopped {
            return Err(stopped());
        }
        let current = state.window.as_ref().map(|current| current.generation());
        if current != Some(window.generation()) {
            return Err(failed("The OCR runtime window closed"));
        }
        state.jobs_started += 1;
        let job_id = format!("ocr-{}", state.jobs_started);
        let (signals, receiver) = mpsc::unbounded_channel();
        state.pending = Some(Pending {
            job_id: job_id.clone(),
            generation: window.generation(),
            signals,
        });
        Ok((JobGuard { shared: self, job_id }, receiver))
    }

    fn complete(&self, generation: u64, job_id: &str, reply: OcrReply) -> Result<(), String> {
        let mut state = self.state();
        let pending = state
            .pending
            .as_ref()
            .ok_or("No OCR job is pending")?;
        if pending.generation != generation {
            return Err("The OCR runtime window is not current".into());
        }
        if pending.job_id != job_id {
            return Err("Unknown OCR job".into());
        }
        let (verdict, outcome) = match reply {
            OcrReply::Heartbeat => {
                // The waiter may have just been cancelled; the heartbeat is still valid.
                let _ = pending.signals.send(Signal::Heartbeat);
                return Ok(());
            }
            OcrReply::Result { text } if string_len(&text) <= OCR_RESULT_LIMIT => (Verdict::Text(text), Ok(())),
            OcrReply::Result { .. } => (Verdict::Failed, Err("The OCR result is too long".to_owned())),
            OcrReply::Failure => (Verdict::Failed, Ok(())),
        };
        if let Some(pending) = state.pending.take() {
            let _ = pending.signals.send(Signal::Verdict(verdict));
        }
        outcome
    }

    /// The native window with `generation` is gone. Ignored when the broker already replaced or
    /// destroyed it (the normal echo of its own `destroy`).
    fn window_lost(&self, generation: u64) {
        let mut state = self.state();
        if state.window.as_ref().map(|window| window.generation()) != Some(generation) {
            return;
        }
        state.window = None;
        state.retry_after = Some(Instant::now() + OCR_BACKOFF);
        if let Some(pending) = state.pending.take_if(|pending| pending.generation == generation) {
            let _ = pending.signals.send(Signal::Verdict(Verdict::WindowLost));
        }
    }

    /// Clears the pending job `job_id` (if still pending) and destroys the window it ran in.
    fn cancel(&self, job_id: &str) {
        let window = {
            let mut state = self.state();
            if state.pending.as_ref().is_some_and(|pending| pending.job_id == job_id) {
                state.pending = None;
                state.window.take()
            } else {
                None
            }
        };
        if let Some(window) = window {
            window.destroy();
        }
    }

    /// Destroys the current window if it is still the one with `generation`.
    fn discard(&self, generation: u64) {
        let window = {
            let mut state = self.state();
            if state.window.as_ref().is_some_and(|window| window.generation() == generation) {
                state.window.take()
            } else {
                None
            }
        };
        if let Some(window) = window {
            window.destroy();
        }
    }

    /// The window could not start. After a shutdown that is the shutdown's doing, not a fault.
    fn unavailable(&self) -> DesktopError {
        if self.state().stopped {
            return stopped();
        }
        self.start_backoff();
        DesktopError::new(code::UNAVAILABLE, "The OCR runtime could not start")
    }

    fn start_backoff(&self) {
        self.state().retry_after = Some(Instant::now() + OCR_BACKOFF);
    }

    fn shutdown(&self) {
        let (window, pending, idle) = {
            let mut state = self.state();
            state.stopped = true;
            (state.window.take(), state.pending.take(), state.idle_release.take())
        };
        if let Some(idle) = idle {
            idle.abort();
        }
        if let Some(pending) = pending {
            let _ = pending.signals.send(Signal::Verdict(Verdict::Stopped));
        }
        if let Some(window) = window {
            window.destroy();
        }
    }

    /// Schedules the release of a warm window after [`OCR_IDLE`] without a job (the oracle's idle
    /// worker termination). A new job cancels the countdown.
    fn arm_idle(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let mut state = self.state();
        let Some(generation) = state.window.as_ref().map(|window| window.generation()).filter(|_| !state.stopped)
        else {
            return;
        };
        if let Some(previous) = state.idle_release.take() {
            previous.abort();
        }
        let me = self.me.clone();
        state.idle_release = Some(runtime.spawn(async move {
            tokio::time::sleep(OCR_IDLE).await;
            if let Some(shared) = me.upgrade() {
                shared.release_idle(generation);
            }
        }));
    }

    fn release_idle(&self, generation: u64) {
        // A running job owns the runtime and re-arms the countdown when it ends.
        let Ok(_turn) = self.turn.try_lock() else {
            return;
        };
        self.state().idle_release = None;
        self.discard(generation);
    }
}

impl<H> Drop for Shared<H> {
    fn drop(&mut self) {
        let state = self.state.get_mut().unwrap_or_else(PoisonError::into_inner);
        if let Some(idle) = state.idle_release.take() {
            idle.abort();
        }
        if let Some(window) = state.window.take() {
            window.destroy();
        }
    }
}

/// Waits for the job's verdict. The job fails with `OCR_TIMEOUT` after [`OCR_JOB_TIMEOUT`] without
/// a sign of life (each heartbeat re-arms it) or after [`OCR_JOB_CEILING`] in total: heartbeats
/// prove the page is alive, not that the engine progresses.
async fn wait_for_verdict(signals: &mut mpsc::UnboundedReceiver<Signal>) -> DesktopResult<Verdict> {
    let started = Instant::now();
    let ceiling = started + OCR_JOB_CEILING;
    let mut watchdog = started + OCR_JOB_TIMEOUT;
    loop {
        tokio::select! {
            biased;
            signal = signals.recv() => match signal {
                Some(Signal::Heartbeat) => watchdog = Instant::now() + OCR_JOB_TIMEOUT,
                Some(Signal::Verdict(verdict)) => return Ok(verdict),
                // The pending entry vanished without a verdict; treat the job as failed.
                None => return Ok(Verdict::Failed),
            },
            () = sleep_until(watchdog.min(ceiling)) => {
                return Err(DesktopError::new(code::TIMEOUT, "OCR recognition timed out"));
            }
        }
    }
}

fn failed(message: &'static str) -> DesktopError {
    DesktopError::new(code::FAILED, message)
}

fn stopped() -> DesktopError {
    DesktopError::new(code::STOPPED, "OCR was stopped")
}

#[cfg(test)]
mod tests;
