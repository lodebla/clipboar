//! Desktop endpoint, authenticated native-host links, sync delivery and pairing.
//! Wire and persisted JSON always use the native-host compatibility codec.
pub mod endpoint;
pub mod local_link;
pub mod pairing;
pub mod service;

pub use pairing::{PairingOptions, PairingService};
pub use service::{DesktopSync, SyncOptions};
