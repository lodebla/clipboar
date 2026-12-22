//! `resolveTooltipBounds` (tooltip-window.test.ts), `resolveArmoryPlacement`
//! (armory-window.test.ts) and the physical-pixel scale cases.
use super::{DISPLAY1, DISPLAY2, lease, rect};
use crate::overlays::placement::{
    ArmoryPlacement, ArmorySize, ArmoryWindowSettings, preview_bounds, resolve_armory_placement,
    resolve_tooltip_bounds, select_lease_display,
};
use crate::ports::DisplayLayout;
use crate::testing::{display, layout, two_display_layout};
use desktop_contracts::{DesktopSurfaceSettings, TargetLease};

fn settings(change: impl FnOnce(&mut DesktopSurfaceSettings)) -> DesktopSurfaceSettings {
    let mut settings = DesktopSurfaceSettings::default();
    change(&mut settings);
    settings
}

fn scaled(scale: f64) -> DisplayLayout {
    let mut layout = two_display_layout();
    for display in &mut layout.displays {
        display.scale_factor = scale;
    }
    layout
}

// --- resolveTooltipBounds ---

#[test]
fn centers_on_the_display_captured_by_the_target_lease() {
    let bounds =
        resolve_tooltip_bounds(Some(&lease()), &settings(|_| {}), &two_display_layout()).unwrap();
    assert_eq!(bounds, rect(1200.0, 260.0, 720.0, 560.0));
}

#[test]
fn falls_back_to_the_given_display_when_the_lease_monitor_is_unknown_or_absent() {
    let unknown = TargetLease {
        display_id: "\\\\.\\DISPLAY9".into(),
        ..lease()
    };
    let layout = two_display_layout();
    assert_eq!(select_lease_display(Some(&unknown), &layout).unwrap().id, DISPLAY1);
    assert_eq!(select_lease_display(None, &layout).unwrap().id, DISPLAY1);
    assert_eq!(
        resolve_tooltip_bounds(None, &settings(|_| {}), &layout).unwrap(),
        rect(-1920.0 + 600.0, 240.0, 720.0, 560.0)
    );
}

#[test]
fn fails_without_any_display() {
    let empty = layout(vec![]);
    let error = select_lease_display(None, &empty).unwrap_err();
    assert_eq!(error.code, "NO_DISPLAY");
}

#[test]
fn keeps_the_stored_size_per_display_when_centering() {
    let stored = settings(|s| {
        s.tooltip_bounds_by_display
            .insert(DISPLAY2.into(), rect(5.0, 5.0, 1000.0, 600.0));
    });
    assert_eq!(
        resolve_tooltip_bounds(Some(&lease()), &stored, &two_display_layout()).unwrap(),
        rect(1060.0, 240.0, 1000.0, 600.0)
    );
}

#[test]
fn restores_and_clamps_the_last_position_to_the_active_work_area() {
    let stored = settings(|s| {
        s.tooltip_placement = "last-position".into();
        s.tooltip_bounds_by_display
            .insert(DISPLAY2.into(), rect(3000.0, 900.0, 800.0, 5000.0));
    });
    assert_eq!(
        resolve_tooltip_bounds(Some(&lease()), &stored, &two_display_layout()).unwrap(),
        rect(3120.0 - 800.0, 0.0, 800.0, 1080.0)
    );
}

#[test]
fn places_near_the_caret_and_flips_above_it_when_there_is_no_room_below() {
    let near = settings(|s| s.tooltip_placement = "near-caret".into());
    let layout = two_display_layout();
    let below = TargetLease {
        caret_bounds: Some(rect(100.0, 100.0, 2.0, 20.0)),
        ..lease()
    };
    let above = TargetLease {
        caret_bounds: Some(rect(100.0, 900.0, 2.0, 20.0)),
        ..lease()
    };
    assert_eq!(
        resolve_tooltip_bounds(Some(&below), &near, &layout).unwrap(),
        rect(100.0, 128.0, 720.0, 560.0)
    );
    assert_eq!(
        resolve_tooltip_bounds(Some(&above), &near, &layout).unwrap(),
        rect(100.0, 900.0 - 8.0 - 560.0, 720.0, 560.0)
    );
}

#[test]
fn centers_when_near_caret_placement_has_no_caret_bounds() {
    let near = settings(|s| s.tooltip_placement = "near-caret".into());
    assert_eq!(
        resolve_tooltip_bounds(Some(&lease()), &near, &two_display_layout()).unwrap(),
        rect(1200.0, 260.0, 720.0, 560.0)
    );
}

// --- scale factors (physical pixels) ---

#[test]
fn tooltip_default_size_is_logical_and_scales_with_the_display() {
    let defaults = settings(|_| {});
    assert_eq!(
        resolve_tooltip_bounds(Some(&lease()), &defaults, &scaled(1.5)).unwrap(),
        rect(1020.0, 120.0, 1080.0, 840.0)
    );
    // 720x560 logical is 1440x1120 physical: the height is clamped to the work area.
    assert_eq!(
        resolve_tooltip_bounds(Some(&lease()), &defaults, &scaled(2.0)).unwrap(),
        rect(840.0, 0.0, 1440.0, 1080.0)
    );
}

#[test]
fn tooltip_near_caret_gap_scales_with_the_display() {
    let near = settings(|s| s.tooltip_placement = "near-caret".into());
    let caret = TargetLease {
        caret_bounds: Some(rect(100.0, 100.0, 2.0, 20.0)),
        ..lease()
    };
    // 8 logical px become 12 physical px at 150 %.
    assert_eq!(
        resolve_tooltip_bounds(Some(&caret), &near, &scaled(1.5)).unwrap(),
        rect(100.0, 100.0 + 20.0 + 12.0, 1080.0, 840.0)
    );
}

#[test]
fn preview_bounds_scale_with_the_display() {
    let layout = scaled(2.0);
    let display = &layout.displays[1];
    assert_eq!(
        preview_bounds(&rect(180.0, 120.0, 800.0, 600.0), display),
        rect(600.0, 76.0, 1920.0, 928.0)
    );
    let unscaled = two_display_layout();
    assert_eq!(
        preview_bounds(&rect(180.0, 120.0, 800.0, 600.0), &unscaled.displays[1]),
        rect(1080.0, 160.0, 960.0, 760.0)
    );
}

// --- resolveArmoryPlacement ---

fn armory_display() -> crate::ports::OverlayDisplay {
    display(DISPLAY1, 0.0, 0.0, 1920.0, 1040.0)
}

fn armory_lease() -> TargetLease {
    TargetLease {
        display_id: DISPLAY1.into(),
        process_id: 7.0,
        ..lease()
    }
}

fn armory(placement: ArmoryPlacement, size: ArmorySize) -> ArmoryWindowSettings {
    ArmoryWindowSettings { placement, size }
}

const BOTTOM_CENTER: (f64, f64, f64, f64) = (560.0, 1040.0 - 360.0 - 20.0, 800.0, 360.0);

#[test]
fn armory_defaults_to_bottom_center_20_px_above_the_work_area_bottom() {
    let placed = resolve_armory_placement(
        armory(ArmoryPlacement::BottomCenter, ArmorySize::Standard),
        Some(&armory_lease()),
        &armory_display(),
    );
    let (x, y, width, height) = BOTTOM_CENTER;
    assert_eq!(placed.mode, "bottom-center");
    assert_eq!(placed.bounds, rect(x, y, width, height));
}

#[test]
fn armory_uses_the_large_hud_bounds_when_the_shared_size_is_large() {
    let placed = resolve_armory_placement(
        armory(ArmoryPlacement::BottomCenter, ArmorySize::Large),
        Some(&armory_lease()),
        &armory_display(),
    );
    assert_eq!(
        placed.bounds,
        rect((1920.0 - 1200.0) / 2.0, 1040.0 - 420.0 - 20.0, 1200.0, 420.0)
    );
}

#[test]
fn armory_falls_back_from_near_caret_to_bottom_center_without_caret_bounds() {
    let near = armory(ArmoryPlacement::NearCaret, ArmorySize::Standard);
    let (x, y, width, height) = BOTTOM_CENTER;
    assert_eq!(
        resolve_armory_placement(near, Some(&armory_lease()), &armory_display()).mode,
        "bottom-center"
    );
    assert_eq!(
        resolve_armory_placement(near, None, &armory_display()).bounds,
        rect(x, y, width, height)
    );
}

#[test]
fn armory_centers_under_the_caret_and_flips_above_near_the_bottom_edge() {
    let near = armory(ArmoryPlacement::NearCaret, ArmorySize::Standard);
    let below = TargetLease {
        caret_bounds: Some(rect(900.0, 200.0, 2.0, 20.0)),
        ..armory_lease()
    };
    let placed = resolve_armory_placement(near, Some(&below), &armory_display());
    assert_eq!(placed.mode, "near-caret");
    assert_eq!(placed.bounds, rect(900.0 - 400.0, 228.0, 800.0, 360.0));

    let above = TargetLease {
        caret_bounds: Some(rect(900.0, 950.0, 2.0, 20.0)),
        ..armory_lease()
    };
    let flipped = resolve_armory_placement(near, Some(&above), &armory_display());
    assert_eq!(flipped.bounds.y, 950.0 - 8.0 - 360.0);
}

#[test]
fn armory_keeps_the_hud_size_and_clamps_it_inside_the_work_area() {
    let near = armory(ArmoryPlacement::NearCaret, ArmorySize::Standard);
    let corner = TargetLease {
        caret_bounds: Some(rect(5.0, 10.0, 2.0, 20.0)),
        ..armory_lease()
    };
    let placed = resolve_armory_placement(near, Some(&corner), &armory_display());
    assert_eq!(placed.bounds.x, 0.0);
    assert_eq!((placed.bounds.width, placed.bounds.height), (800.0, 360.0));
}

#[test]
fn armory_supports_screen_center() {
    let placed = resolve_armory_placement(
        armory(ArmoryPlacement::ScreenCenter, ArmorySize::Standard),
        Some(&armory_lease()),
        &armory_display(),
    );
    assert_eq!(
        placed.bounds,
        rect((1920.0 - 800.0) / 2.0, (1040.0 - 360.0) / 2.0, 800.0, 360.0)
    );
}

#[test]
fn armory_size_and_margins_scale_with_the_display() {
    let mut scaled_display = armory_display();
    scaled_display.scale_factor = 1.5;
    let bottom = resolve_armory_placement(
        armory(ArmoryPlacement::BottomCenter, ArmorySize::Standard),
        None,
        &scaled_display,
    );
    assert_eq!(bottom.bounds, rect(360.0, 1040.0 - 540.0 - 30.0, 1200.0, 540.0));

    scaled_display.scale_factor = 2.0;
    let caret = TargetLease {
        caret_bounds: Some(rect(900.0, 200.0, 2.0, 20.0)),
        ..armory_lease()
    };
    let near = resolve_armory_placement(
        armory(ArmoryPlacement::NearCaret, ArmorySize::Standard),
        Some(&caret),
        &scaled_display,
    );
    assert_eq!(near.bounds, rect(100.0, 200.0 + 20.0 + 16.0, 1600.0, 720.0));
}
