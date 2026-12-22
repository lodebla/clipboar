//! Display layout for placement: monitors, the capture lease's display and the cursor's display.
//!
//! Everything here is pure geometry over plain monitor rectangles so it is tested with fixtures
//! (negative origins, mixed DPI, taskbars); only the `From<&Monitor>` conversion touches Tauri.
//! All coordinates are physical pixels of the virtual desktop, the same space as the lease's
//! `displayBounds` and the work areas the controllers place windows in.
use desktop_contracts::{DesktopRectangle, TargetLease};
use desktop_services::ports::{DisplayLayout, OverlayDisplay};

/// An integer pixel rectangle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PixelRect {
    /// Left edge.
    pub x: i32,
    /// Top edge.
    pub y: i32,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
}

impl PixelRect {
    fn as_rectangle(self) -> DesktopRectangle {
        DesktopRectangle {
            x: f64::from(self.x),
            y: f64::from(self.y),
            width: f64::from(self.width),
            height: f64::from(self.height),
        }
    }
}

/// One monitor as the display layout needs it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MonitorGeometry {
    /// The full monitor rectangle.
    pub bounds: PixelRect,
    /// The part not covered by the taskbar or docks.
    pub work_area: PixelRect,
    /// Physical pixels per logical pixel (1.0 = 100 %).
    pub scale_factor: f64,
}

impl From<&tauri::window::Monitor> for MonitorGeometry {
    fn from(monitor: &tauri::window::Monitor) -> Self {
        let position = monitor.position();
        let size = monitor.size();
        let work = monitor.work_area();
        Self {
            bounds: PixelRect {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
            },
            work_area: PixelRect {
                x: work.position.x,
                y: work.position.y,
                width: work.size.width,
                height: work.size.height,
            },
            scale_factor: monitor.scale_factor(),
        }
    }
}

/// Area of the intersection of two rectangles (0 when they do not overlap).
fn overlap_area(a: &DesktopRectangle, b: &DesktopRectangle) -> f64 {
    let width = (a.x + a.width).min(b.x + b.width) - a.x.max(b.x);
    let height = (a.y + a.height).min(b.y + b.height) - a.y.max(b.y);
    width.max(0.0) * height.max(0.0)
}

/// Squared distance from a point to a rectangle (0 when the point is inside).
fn distance_squared(rect: &DesktopRectangle, (x, y): (f64, f64)) -> f64 {
    let dx = (rect.x - x).max(x - (rect.x + rect.width)).max(0.0);
    let dy = (rect.y - y).max(y - (rect.y + rect.height)).max(0.0);
    dx * dx + dy * dy
}

/// The monitor closest to a point; the first one wins ties (mirrored displays).
fn nearest_monitor(monitors: &[MonitorGeometry], point: (f64, f64)) -> Option<usize> {
    let mut best: Option<(usize, f64)> = None;
    for (index, monitor) in monitors.iter().enumerate() {
        let distance = distance_squared(&monitor.bounds.as_rectangle(), point);
        if best.is_none_or(|(_, closest)| distance < closest) {
            best = Some((index, distance));
        }
    }
    best.map(|(index, _)| index)
}

/// The monitor a lease's physical `displayBounds` sit on: the largest overlap, or the monitor
/// nearest to the bounds' center when they overlap nothing (like `getDisplayMatching`).
fn lease_monitor(monitors: &[MonitorGeometry], bounds: &DesktopRectangle) -> Option<usize> {
    let mut best: Option<(usize, f64)> = None;
    for (index, monitor) in monitors.iter().enumerate() {
        let area = overlap_area(bounds, &monitor.bounds.as_rectangle());
        if area > 0.0 && best.is_none_or(|(_, largest)| area > largest) {
            best = Some((index, area));
        }
    }
    best.map(|(index, _)| index).or_else(|| {
        nearest_monitor(
            monitors,
            (bounds.x + bounds.width / 2.0, bounds.y + bounds.height / 2.0),
        )
    })
}

/// Left-to-right, then top-to-bottom rank of every monitor. It depends only on the monitors'
/// positions, so a display keeps its `display:<n>` key whatever order the OS lists them in.
fn position_ranks(monitors: &[MonitorGeometry]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..monitors.len()).collect();
    order.sort_by_key(|&index| (monitors[index].bounds.x, monitors[index].bounds.y));
    let mut ranks = vec![0; monitors.len()];
    for (rank, index) in order.into_iter().enumerate() {
        ranks[index] = rank;
    }
    ranks
}

/// Builds the placement layout. The display the lease sits on keeps `lease.displayId` as its id;
/// every other display is `display:<rank>`. `cursor` (physical pixels) selects the fallback
/// display, which is `None` when the cursor position is unknown or there are no monitors.
pub fn display_layout(
    monitors: &[MonitorGeometry],
    cursor: Option<(f64, f64)>,
    lease: Option<&TargetLease>,
) -> DisplayLayout {
    let ranks = position_ranks(monitors);
    let leased = lease
        .filter(|lease| !lease.display_id.trim().is_empty())
        .and_then(|lease| {
            let bounds = lease.display_bounds.as_ref().filter(|bounds| bounds.valid())?;
            Some((lease_monitor(monitors, bounds)?, lease.display_id.as_str()))
        });
    let key = |index: usize| match leased {
        Some((leased_index, display_id)) if leased_index == index => display_id.to_owned(),
        _ => format!("display:{}", ranks[index]),
    };
    let displays = monitors
        .iter()
        .enumerate()
        .map(|(index, monitor)| OverlayDisplay {
            id: key(index),
            work_area: monitor.work_area.as_rectangle(),
            scale_factor: monitor.scale_factor,
        })
        .collect();
    let fallback_display_id = cursor
        .and_then(|point| nearest_monitor(monitors, point))
        .map(key);
    DisplayLayout {
        displays,
        fallback_display_id,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: u32, height: u32) -> PixelRect {
        PixelRect {
            x,
            y,
            width,
            height,
        }
    }

    fn monitor(bounds: PixelRect, work_area: PixelRect, scale_factor: f64) -> MonitorGeometry {
        MonitorGeometry {
            bounds,
            work_area,
            scale_factor,
        }
    }

    /// A monitor whose work area is its bounds minus a 40 px taskbar.
    fn with_taskbar(x: i32, y: i32, width: u32, height: u32, scale: f64) -> MonitorGeometry {
        monitor(rect(x, y, width, height), rect(x, y, width, height - 40), scale)
    }

    fn lease(display_id: &str, display_bounds: Option<(f64, f64, f64, f64)>) -> TargetLease {
        TargetLease {
            id: "lease-1".into(),
            generation: 1.0,
            captured_at: 0.0,
            platform: "windows".into(),
            window_id: "0x10".into(),
            process_id: 100.0,
            executable_name: None,
            display_id: display_id.into(),
            adapter: "windows-keystroke".into(),
            caret_bounds: None,
            display_bounds: display_bounds.map(|(x, y, width, height)| DesktopRectangle {
                x,
                y,
                width,
                height,
            }),
        }
    }

    fn ids(layout: &DisplayLayout) -> Vec<&str> {
        layout.displays.iter().map(|d| d.id.as_str()).collect()
    }

    // Port of overlayDisplaysFor/leaseForPlacement's display selection (app-runtime.ts 1423-1468).
    #[test]
    fn a_single_monitor_is_display_zero_with_its_work_area() {
        let monitors = [with_taskbar(0, 0, 1920, 1080, 1.0)];
        let layout = display_layout(&monitors, Some((100.0, 100.0)), None);
        assert_eq!(ids(&layout), ["display:0"]);
        assert_eq!(
            layout.displays[0].work_area,
            DesktopRectangle {
                x: 0.0,
                y: 0.0,
                width: 1920.0,
                height: 1040.0
            }
        );
        assert_eq!(layout.displays[0].scale_factor, 1.0);
        assert_eq!(layout.fallback_display_id.as_deref(), Some("display:0"));
    }

    #[test]
    fn no_monitors_means_an_empty_layout_and_no_fallback() {
        let layout = display_layout(&[], Some((5.0, 5.0)), Some(&lease("D1", Some((0.0, 0.0, 10.0, 10.0)))));
        assert!(layout.displays.is_empty());
        assert_eq!(layout.fallback_display_id, None);
    }

    #[test]
    fn keys_follow_position_not_enumeration_order_and_negative_origins_sort_first() {
        // The OS lists the primary first; the secondary sits to its left at a negative origin.
        let primary = with_taskbar(0, 0, 2560, 1440, 1.5);
        let left = with_taskbar(-1920, 0, 1920, 1080, 1.0);
        let layout = display_layout(&[primary, left], None, None);
        assert_eq!(ids(&layout), ["display:1", "display:0"]);
        let swapped = display_layout(&[left, primary], None, None);
        assert_eq!(ids(&swapped), ["display:0", "display:1"]);
    }

    #[test]
    fn mixed_dpi_scale_factors_and_work_areas_are_carried_per_display() {
        let monitors = [
            with_taskbar(0, 0, 1920, 1080, 1.0),
            with_taskbar(1920, 0, 2560, 1440, 1.25),
            with_taskbar(4480, 0, 3840, 2160, 1.5),
            with_taskbar(8320, 0, 3840, 2160, 2.0),
        ];
        let layout = display_layout(&monitors, None, None);
        let scales: Vec<f64> = layout.displays.iter().map(|d| d.scale_factor).collect();
        assert_eq!(scales, [1.0, 1.25, 1.5, 2.0]);
        assert_eq!(layout.displays[3].work_area.x, 8320.0);
        assert_eq!(layout.displays[3].work_area.height, 2120.0);
    }

    #[test]
    fn the_lease_display_keeps_the_lease_id_and_others_use_stable_keys() {
        let primary = with_taskbar(0, 0, 2560, 1440, 1.5);
        let left = with_taskbar(-1920, 0, 1920, 1080, 1.0);
        let on_left = lease("\\\\.\\DISPLAY2", Some((-1920.0, 0.0, 1920.0, 1080.0)));
        let layout = display_layout(&[primary, left], None, Some(&on_left));
        assert_eq!(ids(&layout), ["display:1", "\\\\.\\DISPLAY2"]);
        let on_primary = lease("\\\\.\\DISPLAY1", Some((0.0, 0.0, 2560.0, 1440.0)));
        let layout = display_layout(&[primary, left], None, Some(&on_primary));
        assert_eq!(ids(&layout), ["\\\\.\\DISPLAY1", "display:0"]);
    }

    #[test]
    fn the_largest_overlap_decides_when_the_bounds_straddle_two_monitors() {
        let monitors = [
            with_taskbar(0, 0, 1920, 1080, 1.0),
            with_taskbar(1920, 0, 1920, 1080, 1.0),
        ];
        // 300 px on the first monitor, 900 px on the second.
        let straddling = lease("D2", Some((1620.0, 100.0, 1200.0, 500.0)));
        let layout = display_layout(&monitors, None, Some(&straddling));
        assert_eq!(ids(&layout), ["display:0", "D2"]);
    }

    #[test]
    fn bounds_that_overlap_nothing_fall_back_to_the_nearest_monitor() {
        let monitors = [
            with_taskbar(0, 0, 1920, 1080, 1.0),
            with_taskbar(1920, 0, 1920, 1080, 1.0),
        ];
        // A disconnected display far to the right of everything.
        let gone = lease("D9", Some((5000.0, 100.0, 800.0, 600.0)));
        let layout = display_layout(&monitors, None, Some(&gone));
        assert_eq!(ids(&layout), ["display:0", "D9"]);
    }

    #[test]
    fn a_lease_without_usable_bounds_or_id_does_not_rename_any_display() {
        let monitors = [with_taskbar(0, 0, 1920, 1080, 1.0)];
        for lease in [
            lease("D1", None),
            lease("D1", Some((0.0, 0.0, 0.0, 0.0))),
            lease("D1", Some((f64::NAN, 0.0, 10.0, 10.0))),
            lease("  ", Some((0.0, 0.0, 1920.0, 1080.0))),
        ] {
            let layout = display_layout(&monitors, None, Some(&lease));
            assert_eq!(ids(&layout), ["display:0"]);
        }
    }

    #[test]
    fn the_fallback_is_the_display_under_the_cursor_with_the_lease_key_applied() {
        let monitors = [
            with_taskbar(0, 0, 1920, 1080, 1.0),
            with_taskbar(1920, 0, 1920, 1080, 1.0),
        ];
        let on_second = lease("D2", Some((1920.0, 0.0, 1920.0, 1080.0)));
        let layout = display_layout(&monitors, Some((2500.0, 500.0)), Some(&on_second));
        assert_eq!(layout.fallback_display_id.as_deref(), Some("D2"));
        let layout = display_layout(&monitors, Some((10.0, 10.0)), Some(&on_second));
        assert_eq!(layout.fallback_display_id.as_deref(), Some("display:0"));
    }

    #[test]
    fn a_cursor_outside_every_monitor_resolves_to_the_nearest_one() {
        let monitors = [
            with_taskbar(-1920, 0, 1920, 1080, 1.0),
            with_taskbar(0, 0, 1920, 1080, 1.0),
        ];
        let below_left = display_layout(&monitors, Some((-500.0, 5000.0)), None);
        assert_eq!(below_left.fallback_display_id.as_deref(), Some("display:0"));
        let far_right = display_layout(&monitors, Some((9000.0, 10.0)), None);
        assert_eq!(far_right.fallback_display_id.as_deref(), Some("display:1"));
    }

    #[test]
    fn mirrored_monitors_resolve_ties_to_the_first_one() {
        let monitors = [
            with_taskbar(0, 0, 1920, 1080, 1.0),
            with_taskbar(0, 0, 1920, 1080, 1.0),
        ];
        let layout = display_layout(&monitors, Some((10.0, 10.0)), None);
        assert_eq!(layout.fallback_display_id.as_deref(), Some("display:0"));
        let mirrored = lease("D1", Some((0.0, 0.0, 1920.0, 1080.0)));
        let layout = display_layout(&monitors, None, Some(&mirrored));
        assert_eq!(ids(&layout), ["D1", "display:1"]);
    }

    #[test]
    fn no_cursor_means_no_fallback() {
        let monitors = [with_taskbar(0, 0, 1920, 1080, 1.0)];
        assert_eq!(display_layout(&monitors, None, None).fallback_display_id, None);
    }

    #[test]
    fn tiny_work_areas_are_preserved_as_given() {
        let monitors = [monitor(rect(0, 0, 800, 600), rect(0, 0, 640, 8), 1.0)];
        let layout = display_layout(&monitors, None, None);
        assert_eq!(layout.displays[0].work_area.width, 640.0);
        assert_eq!(layout.displays[0].work_area.height, 8.0);
    }
}
