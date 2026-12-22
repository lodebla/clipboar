//! Ports of `tooltip-window.test.ts`, `armory-window.test.ts`, `settings-window.test.ts`
//! and the overlay cases of `app-runtime.test.ts`, plus physical-pixel scale cases.
mod armory;
mod manager;
mod placement;
mod settings_window;
mod tooltip;

use crate::testing::scripted_lease;
use desktop_contracts::{DesktopRectangle, TargetLease};

/// The first test display id (`\\.\DISPLAY1`).
const DISPLAY1: &str = "\\\\.\\DISPLAY1";
/// The second test display id (`\\.\DISPLAY2`), the lease's display.
const DISPLAY2: &str = "\\\\.\\DISPLAY2";

/// A rectangle in physical pixels.
fn rect(x: f64, y: f64, width: f64, height: f64) -> DesktopRectangle {
    DesktopRectangle {
        x,
        y,
        width,
        height,
    }
}

/// The lease of the placement tests: a foreign window on `\\.\DISPLAY2`.
fn lease() -> TargetLease {
    TargetLease {
        id: "lease-1".into(),
        generation: 1.0,
        captured_at: 10.0,
        process_id: 42.0,
        ..scripted_lease()
    }
}
