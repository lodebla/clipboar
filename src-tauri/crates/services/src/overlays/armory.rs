//! Desktop Quick Armory HUD window controller (port of
//! `createArmoryWindowController` in `src-electron/windows/armory-window.ts`).
//!
//! One hidden, frameless HUD window. It is transient: losing focus (for example to
//! the Tooltip or another app) hides it; the target lease stays with the paste
//! coordinator, so hiding never discards the captured destination.
use super::lock;
use super::placement::{
    ArmoryPlacement, ArmoryPlacementResult, ArmorySize, ArmoryWindowSettings,
    resolve_armory_placement, select_lease_display,
};
use crate::deps::SettingsView;
use crate::ports::{Callback, WindowEvent, WindowFactory, WindowHandle};
use desktop_contracts::{DesktopResult, TargetLease};
use std::sync::{Arc, Mutex, Weak};

/// Collaborators of [`ArmoryWindowController`].
pub struct ArmoryWindowDeps {
    /// Creates the native window and reports the displays.
    pub windows: Arc<dyn WindowFactory>,
    /// Reads the placement and size settings.
    pub settings: Arc<dyn SettingsView>,
    /// Runs after the controller hid the window (overlay state announcement).
    pub on_hidden: Option<Callback>,
}

struct Inner {
    me: Weak<Inner>,
    windows: Arc<dyn WindowFactory>,
    settings: Arc<dyn SettingsView>,
    on_hidden: Option<Callback>,
    /// Serializes native window creation. Native listeners never take it.
    creation: Mutex<()>,
    window: Mutex<Option<Arc<dyn WindowHandle>>>,
}

/// The Quick Armory window: placement, opacity-cleared hide and blur dismissal.
pub struct ArmoryWindowController {
    inner: Arc<Inner>,
}

impl ArmoryWindowController {
    /// A controller without a window; [`start`](Self::start) creates it.
    pub fn new(deps: ArmoryWindowDeps) -> Self {
        let inner = Arc::new_cyclic(|me| Inner {
            me: me.clone(),
            windows: deps.windows,
            settings: deps.settings,
            on_hidden: deps.on_hidden,
            creation: Mutex::new(()),
            window: Mutex::new(None),
        });
        Self { inner }
    }

    /// Creates the hidden singleton window (idempotent).
    pub fn start(&self) -> DesktopResult<()> {
        self.inner.ensure_window().map(|_| ())
    }

    /// Positions the HUD for `lease`, makes it opaque and shows it focused.
    pub async fn show(&self, lease: Option<&TargetLease>) -> DesktopResult<ArmoryPlacementResult> {
        let settings = self.inner.load_settings().await?;
        let current = self.inner.ensure_window()?;
        // Windows restore() also shows the window, so wait until settings are ready
        // and keep restoration, placement and showing synchronous.
        if current.is_minimized() {
            current.restore();
        }
        let layout = self.inner.windows.displays(lease);
        let display = select_lease_display(lease, &layout)?;
        let placement = resolve_armory_placement(settings, lease, display);
        current.set_bounds(placement.bounds.clone());
        current.set_opacity(1.0);
        current.show();
        current.focus();
        Ok(placement)
    }

    /// Clears and hides the window and reports it through `on_hidden`; no-op unless visible.
    pub fn hide(&self) {
        self.inner.hide();
    }

    /// Minimizes the window (used to hand focus back when no target was captured).
    pub fn minimize(&self) {
        if let Some(current) = self.inner.live() {
            current.minimize();
        }
    }

    /// Whether the window is currently visible.
    pub fn is_visible(&self) -> bool {
        self.inner.live().is_some_and(|window| window.is_visible())
    }

    /// True while the HUD owns keyboard focus (a dismissal hands it back).
    pub fn is_focused(&self) -> bool {
        self.inner.live().is_some_and(|window| window.is_focused())
    }

    /// Destroys the window.
    pub fn dispose(&self) {
        let window = lock(&self.inner.window).take();
        if let Some(window) = window
            && !window.is_destroyed()
        {
            window.destroy();
        }
    }
}

impl Inner {
    fn live(&self) -> Option<Arc<dyn WindowHandle>> {
        let window = lock(&self.window).clone()?;
        (!window.is_destroyed()).then_some(window)
    }

    /// Placement and size; an unreadable or unknown size is the standard one.
    async fn load_settings(&self) -> DesktopResult<ArmoryWindowSettings> {
        let desktop = self.settings.desktop().await?;
        let size = match self.settings.shared().await {
            Ok(shared) => ArmorySize::from_setting(&shared.armory_size),
            Err(_) => ArmorySize::Standard,
        };
        Ok(ArmoryWindowSettings {
            placement: ArmoryPlacement::from_setting(&desktop.armory_placement),
            size,
        })
    }

    fn hide(&self) {
        let Some(current) = self.live() else {
            return;
        };
        if !current.is_visible() {
            return;
        }
        // On Windows, hiding a transparent (layered) window can leave a stale or black
        // frame on screen during the hide transition. Clearing the window first leaves
        // nothing for the compositor to draw.
        current.set_opacity(0.0);
        current.hide();
        if let Some(on_hidden) = &self.on_hidden {
            on_hidden();
        }
    }

    fn ensure_window(&self) -> DesktopResult<Arc<dyn WindowHandle>> {
        let _creating = lock(&self.creation);
        if let Some(existing) = self.live() {
            return Ok(existing);
        }
        let created = self.windows.create_armory()?;
        let weak_window = Arc::downgrade(&created);
        let me = self.me.clone();
        created.on(
            WindowEvent::Blur,
            Arc::new(move || {
                let still_focused = weak_window.upgrade().is_some_and(|window| window.is_focused());
                if !still_focused && let Some(inner) = me.upgrade() {
                    inner.hide();
                }
            }),
        );
        *lock(&self.window) = Some(created.clone());
        Ok(created)
    }
}
