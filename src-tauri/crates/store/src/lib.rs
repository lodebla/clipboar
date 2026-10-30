//! Durable desktop system of record, compatible with the existing TypeScript profile.
pub mod atomic;
mod crypto_migration;
pub mod layout;
mod link_preview;
pub mod mailbox;
pub mod migration;
mod order;
pub mod query;
mod recovery;
mod repository;
pub mod search;
mod serialization;
pub mod settings;
mod transaction;
pub mod types;

pub use link_preview::{LinkPreview, parse_saved_link_preview};
pub use repository::{FileHistoryStore, StoreOptions, ThumbnailOptions};
pub use types::{FailPoint, load_crypto_profile_metadata_from_manifest};
