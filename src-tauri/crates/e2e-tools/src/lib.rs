//! Profile seeding tools for the Tauri WebdriverIO E2E harness and the performance
//! harness.
//!
//! The `seed-profile` binary writes a *real* profile directory with the application's
//! own store and crypto crates (no mocks of the on-disk format): the history under
//! `<userData>/profile` and the per-device settings under `<userData>/settings`.
//! The harness runs it before launching the app, so specs start from a known history
//! instead of driving the UI to create one.
//!
//! ```text
//! seed-profile --user-data <DIR> --spec <FILE|-> [--verbose]
//! seed-profile --print-schema
//! ```
//!
//! * [`spec`] documents the spec (`encryption`, `settings`, `batches`, `generate`) and
//!   validates it strictly before anything is written; [`schema`] embeds its JSON
//!   Schema with an example per E2E seed family.
//! * [`command`] and [`generate`] build the history: explicit commands, and
//!   deterministic bulk clips from [`template`]s (the scale and performance seeds).
//! * [`seed`] writes the profile; [`cli`] is the command line over it.
//! * [`keystore`] is the in-memory stand-in for DPAPI the harness wraps encrypted
//!   profiles with; the application must unwrap with the same format and key
//!   (`CLIPBOARD_DESKTOP_E2E_KEY`).
//! * [`thumbnails`] derives deterministic 1x1 thumbnails for image clips, because the
//!   real generator rejects the URL-fragment image bodies the scale specs use.
//!
//! Nothing here depends on Tauri or the network.
pub mod cli;
pub mod command;
pub mod error;
pub mod generate;
pub mod keystore;
pub mod schema;
pub mod seed;
pub mod settings;
pub mod spec;
pub mod template;
pub mod thumbnails;

pub use error::SeedError;
pub use seed::{SeedReport, seed_profile};
pub use spec::Spec;
