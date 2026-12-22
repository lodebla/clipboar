//! Pure placement math for the Tooltip and Quick Armory windows.
//!
//! Ports `selectLeaseDisplay`, `clampToWorkArea`, `resolveTooltipBounds`,
//! `displayForBounds` and the Tooltip preview geometry of
//! `src-electron/windows/tooltip-window.ts`, and `resolveArmoryPlacement` of
//! `armory-window.ts`.
//!
//! Everything here is expressed in **physical pixels**: work areas, caret bounds and
//! the returned rectangles share the virtual-desktop pixel space of
//! [`WindowHandle::set_bounds`](crate::ports::WindowHandle::set_bounds). The oracle's
//! logical sizes and margins are multiplied by the scale factor of the display the
//! window lands on and rounded, so at scale 1.0 every number equals the Electron one.
use crate::ports::{DisplayLayout, OverlayDisplay};
use desktop_contracts::{
    DesktopError, DesktopRectangle, DesktopResult, DesktopSurfaceSettings, TargetLease,
};

/// A width/height pair. The constants below are logical; [`Size::scaled`] converts
/// them to physical pixels for one display.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size {
    /// Horizontal extent.
    pub width: f64,
    /// Vertical extent.
    pub height: f64,
}

impl Size {
    /// A size from its two sides.
    pub const fn new(width: f64, height: f64) -> Self {
        Self { width, height }
    }

    /// Logical size to physical pixels on a display with `scale_factor`, each side
    /// rounded like `Math.round`.
    pub fn scaled(self, scale_factor: f64) -> Self {
        Self {
            width: js_round(self.width * scale_factor),
            height: js_round(self.height * scale_factor),
        }
    }
}

/// Default Tooltip size (logical pixels).
pub const TOOLTIP_DEFAULT_SIZE: Size = Size::new(720.0, 560.0);
/// Smallest Tooltip size a placement may produce (logical pixels).
pub const TOOLTIP_MIN_SIZE: Size = Size::new(360.0, 280.0);
/// Largest Tooltip size while a preview is open (logical pixels, before the work-area cap).
pub const TOOLTIP_PREVIEW_MAX_SIZE: Size = Size::new(960.0, 760.0);
/// Gap between the caret and a near-caret Tooltip/Armory (logical pixels).
pub const CARET_GAP: f64 = 8.0;
/// Preview width cap as a fraction of the display work area.
pub const PREVIEW_WIDTH_FRACTION: f64 = 0.92;
/// Preview height cap as a fraction of the display work area.
pub const PREVIEW_HEIGHT_FRACTION: f64 = 0.86;
/// Standard Quick Armory size (logical pixels).
pub const ARMORY_STANDARD_SIZE: Size = Size::new(800.0, 360.0);
/// Large Quick Armory size (logical pixels).
pub const ARMORY_LARGE_SIZE: Size = Size::new(1200.0, 420.0);
/// Distance between the bottom-centered Armory and the work-area bottom (logical pixels).
pub const ARMORY_BOTTOM_MARGIN: f64 = 20.0;

/// `Math.round`: halves round toward positive infinity (`2.5` becomes `3`, `-2.5` becomes `-2`).
pub fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// The display's scale factor, with a broken platform value treated as 100 %.
fn scale_of(display: &OverlayDisplay) -> f64 {
    if display.scale_factor.is_finite() && display.scale_factor > 0.0 {
        display.scale_factor
    } else {
        1.0
    }
}

/// Where the Tooltip opens (`DesktopSurfaceSettings::tooltip_placement`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TooltipPlacement {
    /// Centered on the display of the captured target (the default).
    ActiveMonitorCenter,
    /// Below (or above) the text caret of the captured target.
    NearCaret,
    /// Where the user last left the Tooltip on that display.
    LastPosition,
}

impl TooltipPlacement {
    /// Parses the persisted setting; an unknown value behaves like the default.
    pub fn from_setting(value: &str) -> Self {
        match value {
            "near-caret" => Self::NearCaret,
            "last-position" => Self::LastPosition,
            _ => Self::ActiveMonitorCenter,
        }
    }
}

/// Where the Quick Armory opens (`DesktopSurfaceSettings::armory_placement`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArmoryPlacement {
    /// Centered above the bottom edge of the work area (the default).
    BottomCenter,
    /// Centered under (or above) the text caret; bottom-center without a caret.
    NearCaret,
    /// Centered in the work area.
    ScreenCenter,
}

impl ArmoryPlacement {
    /// Parses the persisted setting; an unknown value behaves like the default.
    pub fn from_setting(value: &str) -> Self {
        match value {
            "near-caret" => Self::NearCaret,
            "screen-center" => Self::ScreenCenter,
            _ => Self::BottomCenter,
        }
    }

    /// The mode name reported by [`ArmoryPlacementResult::mode`].
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BottomCenter => "bottom-center",
            Self::NearCaret => "near-caret",
            Self::ScreenCenter => "screen-center",
        }
    }
}

/// Quick Armory window size preset (`SharedSettings::armory_size`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArmorySize {
    /// 800 x 360.
    Standard,
    /// 1200 x 420.
    Large,
}

impl ArmorySize {
    /// Parses the persisted setting; an unknown value is the standard size.
    pub fn from_setting(value: &str) -> Self {
        if value == "large" { Self::Large } else { Self::Standard }
    }

    /// The preset's logical size.
    pub const fn logical_size(self) -> Size {
        match self {
            Self::Standard => ARMORY_STANDARD_SIZE,
            Self::Large => ARMORY_LARGE_SIZE,
        }
    }
}

/// The settings the Armory placement reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArmoryWindowSettings {
    /// Where to place the window.
    pub placement: ArmoryPlacement,
    /// Which size preset to use.
    pub size: ArmorySize,
}

/// The Armory's final geometry and the placement mode that produced it.
#[derive(Clone, Debug, PartialEq)]
pub struct ArmoryPlacementResult {
    /// The mode actually used (`near-caret` without a caret reports `bottom-center`).
    pub mode: &'static str,
    /// Physical-pixel bounds inside the display work area.
    pub bounds: DesktopRectangle,
}

/// The display captured with the target lease wins; otherwise the runtime's fallback
/// (the display nearest the cursor), then the first display. Fails without displays.
pub fn select_lease_display<'a>(
    lease: Option<&TargetLease>,
    layout: &'a DisplayLayout,
) -> DesktopResult<&'a OverlayDisplay> {
    let first = layout
        .displays
        .first()
        .ok_or_else(|| DesktopError::new("NO_DISPLAY", "No display available"))?;
    let leased = lease.and_then(|lease| layout.displays.iter().find(|d| d.id == lease.display_id));
    let fallback = layout
        .fallback_display_id
        .as_deref()
        .and_then(|id| layout.displays.iter().find(|d| d.id == id));
    Ok(leased.or(fallback).unwrap_or(first))
}

/// Keeps `rect` inside `work_area`, never smaller than `min_size` (or the work area).
pub fn clamp_to_work_area(
    rect: &DesktopRectangle,
    work_area: &DesktopRectangle,
    min_size: Size,
) -> DesktopRectangle {
    let width = js_round(rect.width.max(min_size.width).min(work_area.width));
    let height = js_round(rect.height.max(min_size.height).min(work_area.height));
    let x = js_round(
        rect.x
            .max(work_area.x)
            .min(work_area.x + work_area.width - width),
    );
    let y = js_round(
        rect.y
            .max(work_area.y)
            .min(work_area.y + work_area.height - height),
    );
    DesktopRectangle { x, y, width, height }
}

fn centered(size: Size, work_area: &DesktopRectangle, min_size: Size) -> DesktopRectangle {
    clamp_to_work_area(
        &DesktopRectangle {
            x: work_area.x + (work_area.width - size.width) / 2.0,
            y: work_area.y + (work_area.height - size.height) / 2.0,
            width: size.width,
            height: size.height,
        },
        work_area,
        min_size,
    )
}

/// Where the Tooltip opens for `lease`: a pure function of the captured lease, the
/// surface-local settings and the display list.
pub fn resolve_tooltip_bounds(
    lease: Option<&TargetLease>,
    settings: &DesktopSurfaceSettings,
    layout: &DisplayLayout,
) -> DesktopResult<DesktopRectangle> {
    let display = select_lease_display(lease, layout)?;
    let scale = scale_of(display);
    let work_area = &display.work_area;
    let min_size = TOOLTIP_MIN_SIZE.scaled(scale);
    let stored = settings.tooltip_bounds_by_display.get(&display.id);
    let size = stored.map_or_else(
        || TOOLTIP_DEFAULT_SIZE.scaled(scale),
        |stored| Size::new(stored.width, stored.height),
    );
    let placement = TooltipPlacement::from_setting(&settings.tooltip_placement);

    if placement == TooltipPlacement::LastPosition
        && let Some(stored) = stored
    {
        return Ok(clamp_to_work_area(stored, work_area, min_size));
    }

    if placement == TooltipPlacement::NearCaret
        && let Some(caret) = lease.and_then(|lease| lease.caret_bounds.as_ref())
    {
        let gap = js_round(CARET_GAP * scale);
        let below = caret.y + caret.height + gap;
        let fits_below = below + size.height <= work_area.y + work_area.height;
        return Ok(clamp_to_work_area(
            &DesktopRectangle {
                x: caret.x,
                y: if fits_below {
                    below
                } else {
                    caret.y - gap - size.height
                },
                width: size.width,
                height: size.height,
            },
            work_area,
            min_size,
        ));
    }

    Ok(centered(size, work_area, min_size))
}

/// The display whose work area overlaps `bounds` the most (`None` without any overlap).
pub fn display_for_bounds<'a>(
    bounds: &DesktopRectangle,
    displays: &'a [OverlayDisplay],
) -> Option<&'a OverlayDisplay> {
    let mut best = None;
    let mut best_area = 0.0;
    for display in displays {
        let work = &display.work_area;
        let width = (bounds.x + bounds.width).min(work.x + work.width) - bounds.x.max(work.x);
        let height = (bounds.y + bounds.height).min(work.y + work.height) - bounds.y.max(work.y);
        let area = width.max(0.0) * height.max(0.0);
        if area > best_area {
            best = Some(display);
            best_area = area;
        }
    }
    best
}

/// The bounds a Tooltip with an open preview takes on `display`: up to 960 x 760
/// logical pixels, capped at 92 % / 86 % of the work area, never smaller than the
/// current window and centered in the work area.
pub fn preview_bounds(original: &DesktopRectangle, display: &OverlayDisplay) -> DesktopRectangle {
    let work_area = &display.work_area;
    let max = TOOLTIP_PREVIEW_MAX_SIZE.scaled(scale_of(display));
    let target_width = max.width.min(work_area.width * PREVIEW_WIDTH_FRACTION).floor();
    let target_height = max.height.min(work_area.height * PREVIEW_HEIGHT_FRACTION).floor();
    let width = work_area.width.min(original.width.max(target_width));
    let height = work_area.height.min(original.height.max(target_height));
    DesktopRectangle {
        x: js_round(work_area.x + (work_area.width - width) / 2.0),
        y: js_round(work_area.y + (work_area.height - height) / 2.0),
        width,
        height,
    }
}

/// Where the Quick Armory opens on `display` for `lease`.
pub fn resolve_armory_placement(
    settings: ArmoryWindowSettings,
    lease: Option<&TargetLease>,
    display: &OverlayDisplay,
) -> ArmoryPlacementResult {
    let scale = scale_of(display);
    let work_area = &display.work_area;
    let size = settings.size.logical_size().scaled(scale);
    let margin = js_round(ARMORY_BOTTOM_MARGIN * scale);
    let gap = js_round(CARET_GAP * scale);
    // The Armory is never resized by the user: its own size is its minimum.
    let place = |x: f64, y: f64| {
        let wanted = DesktopRectangle { x, y, width: size.width, height: size.height };
        clamp_to_work_area(&wanted, work_area, size)
    };
    let bottom_center = || {
        place(
            work_area.x + (work_area.width - size.width) / 2.0,
            work_area.y + work_area.height - size.height - margin,
        )
    };

    match settings.placement {
        ArmoryPlacement::ScreenCenter => ArmoryPlacementResult {
            mode: ArmoryPlacement::ScreenCenter.as_str(),
            bounds: place(
                work_area.x + (work_area.width - size.width) / 2.0,
                work_area.y + (work_area.height - size.height) / 2.0,
            ),
        },
        ArmoryPlacement::NearCaret => match lease.and_then(|lease| lease.caret_bounds.as_ref()) {
            Some(caret) => {
                let below = caret.y + caret.height + gap;
                let fits_below = below + size.height <= work_area.y + work_area.height;
                ArmoryPlacementResult {
                    mode: ArmoryPlacement::NearCaret.as_str(),
                    bounds: place(
                        caret.x - size.width / 2.0,
                        if fits_below {
                            below
                        } else {
                            caret.y - gap - size.height
                        },
                    ),
                }
            }
            None => ArmoryPlacementResult {
                mode: ArmoryPlacement::BottomCenter.as_str(),
                bounds: bottom_center(),
            },
        },
        ArmoryPlacement::BottomCenter => ArmoryPlacementResult {
            mode: ArmoryPlacement::BottomCenter.as_str(),
            bounds: bottom_center(),
        },
    }
}
