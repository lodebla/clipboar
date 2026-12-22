//! WindowFactory/WindowHandle over Tauri webview windows.
//!
//! * [`spec`]: the static description of the four windows (labels, routes, geometry, flags), the
//!   frozen runtime global injected into every page and the per-window navigation policy;
//! * [`events`]: listener registries, including the application-wide focus signal;
//! * [`displays`]: pure display-layout geometry (monitors, lease display, cursor display);
//! * [`handle`]: [`TauriWindowHandle`], the `WindowHandle` adapter;
//! * [`factory`]: [`TauriWindowFactory`], which builds the windows, registers them with the IPC
//!   authorizer and answers the display and drag queries.
//!
//! Coordinates in this module are physical pixels of the virtual desktop (the space of the
//! lease's `displayBounds`, the monitors' work areas and `WindowHandle::bounds`); only creation
//! sizes in the specs are logical (DIP) because they describe the design, not a placement.
mod displays;
mod events;
mod factory;
mod handle;
mod spec;

pub use displays::{MonitorGeometry, PixelRect, display_layout};
pub use events::AppFocusHub;
pub use factory::{DragProbe, ProfileSetupWindow, TauriWindowFactory, WindowFactoryOptions};
pub use handle::TauriWindowHandle;
pub use spec::{
    ARMORY, NavigationPolicy, PROFILE_SETUP, ROUTE_ARMORY, ROUTE_PROFILE_SETUP, ROUTE_SETTINGS,
    ROUTE_TOOLTIP, RUNTIME_GLOBAL, SETTINGS, TOOLTIP, WindowSpec, profile_setup_background,
    runtime_init_script,
};
