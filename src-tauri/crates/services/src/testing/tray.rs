//! Fake system tray.
use crate::overlays::lock;
use crate::ports::{TrayFactory, TrayHandle, TrayMenuItem};
use desktop_contracts::{DesktopError, DesktopResult};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct TrayRecord {
    menus: Vec<Vec<TrayMenuItem>>,
    tooltips: Vec<String>,
    destroyed: usize,
}

/// A tray that records every menu, tooltip and destroy.
#[derive(Default)]
pub struct FakeTray {
    record: Mutex<TrayRecord>,
}

impl FakeTray {
    /// The most recently installed menu (empty before the first).
    pub fn menu(&self) -> Vec<TrayMenuItem> {
        lock(&self.record).menus.last().cloned().unwrap_or_default()
    }

    /// The ids of the entries of the latest menu; separators have none.
    pub fn menu_ids(&self) -> Vec<String> {
        self.menu().into_iter().filter_map(|item| item.id).collect()
    }

    /// How many menus were installed.
    pub fn menu_count(&self) -> usize {
        lock(&self.record).menus.len()
    }

    /// The latest tooltip.
    pub fn tooltip(&self) -> Option<String> {
        lock(&self.record).tooltips.last().cloned()
    }

    /// How many tooltips were set.
    pub fn tooltip_count(&self) -> usize {
        lock(&self.record).tooltips.len()
    }

    /// How many times the tray was destroyed.
    pub fn destroy_count(&self) -> usize {
        lock(&self.record).destroyed
    }

    /// The entry of the latest menu with this id.
    pub fn item(&self, id: &str) -> Option<TrayMenuItem> {
        self.menu()
            .into_iter()
            .find(|item| item.id.as_deref() == Some(id))
    }

    /// Clicks the entry like the OS does: on the calling thread, enabled entries only.
    /// Returns whether a click handler ran.
    pub fn click(&self, id: &str) -> bool {
        let Some(item) = self.item(id) else {
            return false;
        };
        if !item.enabled {
            return false;
        }
        match item.click {
            Some(click) => {
                click();
                true
            }
            None => false,
        }
    }
}

impl TrayHandle for FakeTray {
    fn set_menu(&self, items: Vec<TrayMenuItem>) {
        lock(&self.record).menus.push(items);
    }

    fn set_tooltip(&self, text: &str) {
        lock(&self.record).tooltips.push(text.to_owned());
    }

    fn destroy(&self) {
        lock(&self.record).destroyed += 1;
    }
}

/// Creates [`FakeTray`]s and remembers them.
#[derive(Default)]
pub struct FakeTrayFactory {
    created: Mutex<Vec<Arc<FakeTray>>>,
    failing: AtomicBool,
}

impl FakeTrayFactory {
    /// A factory that has created nothing.
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Makes every later creation fail (or succeed again).
    pub fn set_failing(&self, failing: bool) {
        self.failing.store(failing, Ordering::SeqCst);
    }

    /// The most recently created tray.
    pub fn tray(&self) -> Option<Arc<FakeTray>> {
        lock(&self.created).last().cloned()
    }

    /// How many trays were created.
    pub fn create_count(&self) -> usize {
        lock(&self.created).len()
    }
}

impl TrayFactory for FakeTrayFactory {
    fn create_tray(&self) -> DesktopResult<Arc<dyn TrayHandle>> {
        if self.failing.load(Ordering::SeqCst) {
            return Err(DesktopError::new("TRAY_CREATE_FAILED", "tray unavailable"));
        }
        let tray = Arc::new(FakeTray::default());
        lock(&self.created).push(tray.clone());
        Ok(tray)
    }
}
