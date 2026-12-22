use ::windows::Win32::System::Ole::{OleInitialize, OleUninitialize};
use desktop_contracts::{DesktopError, DesktopResult};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU8, Ordering},
    mpsc,
};
use std::time::Duration;

type Job = Box<dyn FnOnce() + Send>;

/// OLE/clipboard/focus calls stay on one dedicated apartment. There is no helper
/// process, inherited stdin, shell command, or request serialization involved.
pub(crate) struct StaThread {
    sender: Mutex<Option<mpsc::Sender<Job>>>,
    thread: Mutex<Option<std::thread::JoinHandle<()>>>,
    request: Mutex<()>,
    work_state: Arc<AtomicU8>,
}
fn unavailable() -> DesktopError {
    DesktopError::new(
        "NATIVE_ADAPTER_UNAVAILABLE",
        "The native adapter is unavailable",
    )
}
impl StaThread {
    pub fn new(name: &str) -> DesktopResult<Self> {
        let (sender, receiver) = mpsc::channel::<Job>();
        let (ready, startup) = mpsc::sync_channel(1);
        let thread = std::thread::Builder::new()
            .name(format!("desktop-{name}-sta"))
            .spawn(move || {
                // SAFETY: This freshly created thread owns the apartment and pairs
                // every successful initialization with one uninitialization.
                if unsafe { OleInitialize(None) }.is_err() {
                    let _ = ready.send(false);
                    return;
                }
                struct Apartment;
                impl Drop for Apartment {
                    fn drop(&mut self) {
                        unsafe {
                            OleUninitialize();
                        }
                    }
                }
                let _apartment = Apartment;
                if ready.send(true).is_err() {
                    return;
                }
                for job in receiver {
                    job();
                }
            })
            .map_err(|_| unavailable())?;
        if startup.recv_timeout(Duration::from_secs(5)) != Ok(true) {
            // A stalled OLE initialization must not turn its deadline into an
            // unbounded join. The unopened worker has no published sender and
            // exits when initialization eventually returns.
            drop(sender);
            drop(thread);
            return Err(unavailable());
        }
        Ok(Self {
            sender: Mutex::new(Some(sender)),
            thread: Mutex::new(Some(thread)),
            request: Mutex::new(()),
            work_state: Arc::new(AtomicU8::new(0)),
        })
    }
    pub fn call<T: Send + 'static>(
        &self,
        job: impl FnOnce() -> DesktopResult<T> + Send + 'static,
    ) -> DesktopResult<T> {
        self.call_timeout(Duration::from_secs(3), job)
    }
    pub fn call_timeout<T: Send + 'static>(
        &self,
        timeout: Duration,
        job: impl FnOnce() -> DesktopResult<T> + Send + 'static,
    ) -> DesktopResult<T> {
        // The response budget begins after prior requests settle, not while
        // waiting in a queue. A timed-out OS call cannot acquire a replacement
        // worker or accumulate unbounded follow-up jobs while it is still live.
        let _request = self.request.lock().map_err(|_| unavailable())?;
        if self.work_state.load(Ordering::SeqCst) == 2 {
            return Err(unavailable());
        }
        let (send, receive) = mpsc::sync_channel(1);
        let completed = self.work_state.clone();
        self.work_state.store(1, Ordering::SeqCst);
        self.sender
            .lock()
            .map_err(|_| unavailable())?
            .as_ref()
            .ok_or_else(unavailable)?
            .send(Box::new(move || {
                let result = job();
                completed.store(0, Ordering::SeqCst);
                let _ = send.send(result);
            }))
            .map_err(|_| {
                self.work_state.store(2, Ordering::SeqCst);
                unavailable()
            })?;
        match receive.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let _ = self
                    .work_state
                    .compare_exchange(1, 2, Ordering::SeqCst, Ordering::SeqCst);
                Err(DesktopError::new(
                    "NATIVE_ADAPTER_TIMEOUT",
                    "The native adapter timed out",
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.work_state.store(2, Ordering::SeqCst);
                Err(unavailable())
            }
        }
    }
}
impl Drop for StaThread {
    fn drop(&mut self) {
        self.sender.get_mut().expect("STA sender mutex").take();
        if let Some(thread) = self.thread.get_mut().expect("STA thread mutex").take()
            && self.work_state.load(Ordering::SeqCst) != 2
        {
            let _ = thread.join();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_jobs_reuse_one_sta_thread_without_serializing_payloads() {
        let worker = StaThread::new("test").unwrap();
        let first = worker.call(|| Ok(std::thread::current().id())).unwrap();
        let second = worker.call(|| Ok(std::thread::current().id())).unwrap();
        assert_eq!(first, second);
        assert_ne!(first, std::thread::current().id());
    }
    #[test]
    fn timed_out_native_call_does_not_admit_replacement_work_until_it_returns() {
        let worker = StaThread::new("deadline-test").unwrap();
        let (release, wait) = mpsc::channel();
        let (finished, done) = mpsc::channel();
        assert!(
            worker
                .call_timeout(Duration::from_millis(1), move || {
                    wait.recv().unwrap();
                    let _ = finished.send(());
                    Ok(())
                })
                .is_err()
        );
        assert!(worker.call(|| Ok(())).is_err());
        release.send(()).unwrap();
        done.recv_timeout(Duration::from_secs(1)).unwrap();
    }
}
