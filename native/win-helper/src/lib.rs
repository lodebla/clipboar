//! Windows clipboard and foreground operations, with portable protocol/encoding
//! modules so callers can link the same implementation without a subprocess.

pub mod activation;
pub mod dpapi_io;
pub mod mode;
pub mod protocol;
pub mod write_files;

#[cfg(windows)]
pub mod clipboard;
#[cfg(windows)]
pub mod paste;
#[cfg(windows)]
pub mod runtime;
#[cfg(windows)]
mod win32;
