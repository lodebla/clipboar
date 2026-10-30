//! Contract between the IPC layer and the OCR broker.
//!
//! The private `ocr_complete` command (IPC slice) authenticates the caller as the
//! current `ocr-runtime` window and hands the validated reply to the registered
//! [`OcrCompletionSink`] (OCR slice). The two modules never depend on each other.

/// What the hidden OCR worker reports for a submitted job.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OcrReply {
    /// The worker is still recognizing (resets the job's watchdog).
    Heartbeat,
    /// Recognized text, at most 20,000 UTF-16 units (validated by the command).
    Result { text: String },
    /// Recognition failed or the worker refused the job.
    Failure,
}

pub trait OcrCompletionSink: Send + Sync {
    /// `generation` is the registry generation of the calling `ocr-runtime` window.
    /// An error is returned to the worker; it never reaches another surface.
    fn complete(&self, generation: u64, job_id: &str, reply: OcrReply) -> Result<(), String>;
}
