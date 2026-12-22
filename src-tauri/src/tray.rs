//! `TrayFactory`/`TrayHandle` over `tauri::tray`.
//!
//! The tray is tray-first and menu-only, like the Electron oracle (`tray-controller.ts`): a left
//! click does nothing and the context menu opens on right click (Linux shows it on any click
//! because appindicator ignores `show_menu_on_left_click`). The services rebuild the whole menu
//! whenever watcher, lock or sync state changes, so one persistent `Menu` is kept and its items
//! are replaced on every `set_menu`: appindicator cannot swap the menu object once it is set.
//!
//! Threading: tray and menu objects must be touched from the main thread. Tauri marshals every
//! call and blocks the caller for the round trip, so the methods may be called from any thread
//! except one the main thread is waiting on. Click callbacks run on the main thread and only
//! look up a closure; the closures themselves must not block (the port contract).
use desktop_contracts::{DesktopError, DesktopResult};
use desktop_services::ports::{Callback, TrayFactory, TrayHandle, TrayMenuItem};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Runtime};

/// Id of the single tray icon.
const TRAY_ID: &str = "clipboard-manager-tray";
/// Prefix of every menu item id this tray creates; foreign menu events never match it.
const MENU_ID_PREFIX: &str = "clipboard-tray:";
/// The bundled application icon, decoded once at tray creation.
const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/64x64.png");

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn error(code: &'static str) -> DesktopError {
    DesktopError::new(code, code)
}

/// One row of the native menu, derived from a [`TrayMenuItem`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum MenuEntry {
    /// A horizontal rule.
    Separator,
    /// A clickable (or disabled) row.
    Item {
        /// Unique, prefixed native id.
        id: String,
        /// Visible text; an item without a label shows an empty row.
        label: String,
        /// Disabled rows are shown greyed out and never emit click events.
        enabled: bool,
    },
}

/// Converts the port's menu model into native rows plus the click table keyed by native id.
///
/// Native ids are `clipboard-tray:<position>[:<service id>]`: the position keeps them unique even
/// if the services reuse an id, and the service id is only there to make the menu debuggable.
pub(crate) fn menu_model(items: &[TrayMenuItem]) -> (Vec<MenuEntry>, HashMap<String, Callback>) {
    let mut entries = Vec::with_capacity(items.len());
    let mut handlers = HashMap::new();
    for (position, item) in items.iter().enumerate() {
        if item.separator {
            entries.push(MenuEntry::Separator);
            continue;
        }
        let id = match &item.id {
            Some(service_id) => format!("{MENU_ID_PREFIX}{position}:{service_id}"),
            None => format!("{MENU_ID_PREFIX}{position}"),
        };
        if let Some(click) = &item.click {
            handlers.insert(id.clone(), Arc::clone(click));
        }
        entries.push(MenuEntry::Item {
            id,
            label: item.label.clone().unwrap_or_default(),
            enabled: item.enabled,
        });
    }
    (entries, handlers)
}

/// The click table of the menu currently installed.
#[derive(Default)]
struct MenuClicks {
    handlers: Mutex<HashMap<String, Callback>>,
}

impl MenuClicks {
    fn replace(&self, handlers: HashMap<String, Callback>) {
        *lock(&self.handlers) = handlers;
    }

    /// Runs the callback registered for a native menu id. The closure is cloned out of the lock
    /// first so a callback can never deadlock a menu update. Returns whether one ran.
    fn dispatch(&self, id: &str) -> bool {
        let handler = lock(&self.handlers).get(id).cloned();
        match handler {
            Some(handler) => {
                handler();
                true
            }
            None => false,
        }
    }
}

/// Creates the application's tray icon.
pub struct TauriTrayFactory<R: Runtime> {
    app: AppHandle<R>,
}

impl<R: Runtime> TauriTrayFactory<R> {
    /// Creates the factory over the app that owns the tray.
    pub fn new(app: AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: Runtime> TrayFactory for TauriTrayFactory<R> {
    fn create_tray(&self) -> DesktopResult<Arc<dyn TrayHandle>> {
        if self.app.tray_by_id(TRAY_ID).is_some() {
            return Err(error("TRAY_ALREADY_CREATED"));
        }
        let icon = Image::from_bytes(TRAY_ICON_PNG).map_err(|_| error("TRAY_ICON_INVALID"))?;
        let menu = Menu::new(&self.app).map_err(|_| error("TRAY_CREATE_FAILED"))?;
        let clicks = Arc::new(MenuClicks::default());
        // The menu-event listener is global and cannot be removed, so it only holds a weak
        // reference: after `destroy` it finds nothing and does nothing.
        let weak = Arc::downgrade(&clicks);
        let tray = TrayIconBuilder::with_id(TRAY_ID)
            .icon(icon)
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(move |_app, event| {
                if let Some(clicks) = weak.upgrade() {
                    let id = event.id.as_ref().to_owned();
                    tauri::async_runtime::spawn(async move {
                        clicks.dispatch(&id);
                    });
                }
            })
            .build(&self.app)
            .map_err(|_| error("TRAY_CREATE_FAILED"))?;
        Ok(Arc::new(TauriTrayHandle {
            app: self.app.clone(),
            tray: Mutex::new(Some(tray)),
            menu,
            clicks,
            update: Mutex::new(()),
        }))
    }
}

/// The live tray icon.
pub struct TauriTrayHandle<R: Runtime> {
    app: AppHandle<R>,
    tray: Mutex<Option<TrayIcon<R>>>,
    menu: Menu<R>,
    clicks: Arc<MenuClicks>,
    /// Serializes menu rebuilds; never taken by a native callback.
    update: Mutex<()>,
}

impl<R: Runtime> TauriTrayHandle<R> {
    /// Replaces the content of the persistent menu.
    fn rebuild(&self, entries: &[MenuEntry]) -> tauri::Result<()> {
        for item in self.menu.items()? {
            self.menu.remove(&item)?;
        }
        for entry in entries {
            match entry {
                MenuEntry::Separator => self
                    .menu
                    .append(&PredefinedMenuItem::separator(&self.app)?)?,
                MenuEntry::Item { id, label, enabled } => self.menu.append(&MenuItem::with_id(
                    &self.app,
                    id.as_str(),
                    label,
                    *enabled,
                    None::<&str>,
                )?)?,
            }
        }
        Ok(())
    }
}

impl<R: Runtime> TrayHandle for TauriTrayHandle<R> {
    fn set_menu(&self, items: Vec<TrayMenuItem>) {
        let (entries, handlers) = menu_model(&items);
        let _serialized = lock(&self.update);
        // Publish the click table first: a click on a row of the new menu must resolve as soon
        // as the row is visible, and a click on a row that no longer exists is simply ignored.
        self.clicks.replace(handlers);
        if self.rebuild(&entries).is_err() {
            eprintln!("TRAY_MENU_UPDATE_FAILED");
        }
    }

    fn set_tooltip(&self, text: &str) {
        let tray = lock(&self.tray).clone();
        if let Some(tray) = tray {
            // Appindicator has no tooltip and reports success; a failure means the tray is gone.
            let _ = tray.set_tooltip(Some(text));
        }
    }

    fn destroy(&self) {
        let Some(tray) = lock(&self.tray).take() else {
            return;
        };
        self.clicks.replace(HashMap::new());
        // On Windows dropping the last reference destroys the tray's message window, which only
        // works on the thread that created it: do both the removal and the drop on the main thread.
        let app = self.app.clone();
        let _ = self.app.run_on_main_thread(move || {
            drop(app.remove_tray_by_id(TRAY_ID));
            drop(tray);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn counting(counter: &Arc<AtomicUsize>) -> Callback {
        let counter = Arc::clone(counter);
        Arc::new(move || {
            counter.fetch_add(1, Ordering::SeqCst);
        })
    }

    fn item(id: Option<&str>, label: Option<&str>) -> TrayMenuItem {
        TrayMenuItem {
            id: id.map(str::to_owned),
            label: label.map(str::to_owned),
            separator: false,
            enabled: true,
            click: None,
        }
    }

    // Port of buildTrayMenuTemplate's output shape: ids, separators, disabled rows, click handlers.
    #[test]
    fn rows_keep_order_labels_and_enabled_flags() {
        let clicks = Arc::new(AtomicUsize::new(0));
        let items = vec![
            TrayMenuItem {
                click: Some(counting(&clicks)),
                ..item(Some("tooltip"), Some("Apri Tooltip"))
            },
            TrayMenuItem {
                separator: true,
                ..item(None, None)
            },
            TrayMenuItem {
                enabled: false,
                ..item(Some("sync"), Some("Sync: offline"))
            },
        ];
        let (entries, handlers) = menu_model(&items);
        assert_eq!(
            entries,
            vec![
                MenuEntry::Item {
                    id: "clipboard-tray:0:tooltip".into(),
                    label: "Apri Tooltip".into(),
                    enabled: true,
                },
                MenuEntry::Separator,
                MenuEntry::Item {
                    id: "clipboard-tray:2:sync".into(),
                    label: "Sync: offline".into(),
                    enabled: false,
                },
            ]
        );
        assert_eq!(handlers.len(), 1);
        assert!(handlers.contains_key("clipboard-tray:0:tooltip"));
    }

    #[test]
    fn items_without_id_or_label_get_generated_ids_and_an_empty_label() {
        let (entries, handlers) = menu_model(&[item(None, None), item(None, Some("Quit"))]);
        assert_eq!(
            entries,
            vec![
                MenuEntry::Item {
                    id: "clipboard-tray:0".into(),
                    label: String::new(),
                    enabled: true,
                },
                MenuEntry::Item {
                    id: "clipboard-tray:1".into(),
                    label: "Quit".into(),
                    enabled: true,
                },
            ]
        );
        assert!(handlers.is_empty());
    }

    #[test]
    fn repeated_service_ids_still_get_distinct_native_ids() {
        let (entries, _) = menu_model(&[item(Some("same"), Some("A")), item(Some("same"), Some("B"))]);
        let ids: Vec<&str> = entries
            .iter()
            .filter_map(|entry| match entry {
                MenuEntry::Item { id, .. } => Some(id.as_str()),
                MenuEntry::Separator => None,
            })
            .collect();
        assert_eq!(ids, ["clipboard-tray:0:same", "clipboard-tray:1:same"]);
    }

    #[test]
    fn a_separator_ignores_its_label_and_click() {
        let clicks = Arc::new(AtomicUsize::new(0));
        let (entries, handlers) = menu_model(&[TrayMenuItem {
            separator: true,
            click: Some(counting(&clicks)),
            ..item(Some("rule"), Some("ignored"))
        }]);
        assert_eq!(entries, vec![MenuEntry::Separator]);
        assert!(handlers.is_empty());
    }

    #[test]
    fn clicks_dispatch_only_registered_prefixed_ids() {
        let first = Arc::new(AtomicUsize::new(0));
        let second = Arc::new(AtomicUsize::new(0));
        let table = MenuClicks::default();
        let (_, handlers) = menu_model(&[
            TrayMenuItem {
                click: Some(counting(&first)),
                ..item(Some("a"), Some("A"))
            },
            TrayMenuItem {
                click: Some(counting(&second)),
                ..item(Some("b"), Some("B"))
            },
        ]);
        table.replace(handlers);
        assert!(table.dispatch("clipboard-tray:1:b"));
        assert!(table.dispatch("clipboard-tray:1:b"));
        assert!(table.dispatch("clipboard-tray:0:a"));
        assert!(!table.dispatch("clipboard-tray:7"));
        assert!(!table.dispatch("app-menu:quit"));
        assert_eq!(first.load(Ordering::SeqCst), 1);
        assert_eq!(second.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn replacing_the_menu_drops_the_previous_click_table() {
        let clicks = Arc::new(AtomicUsize::new(0));
        let table = MenuClicks::default();
        let (_, old) = menu_model(&[TrayMenuItem {
            click: Some(counting(&clicks)),
            ..item(Some("old"), Some("Old"))
        }]);
        table.replace(old);
        table.replace(HashMap::new());
        assert!(!table.dispatch("clipboard-tray:0:old"));
        assert_eq!(clicks.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_callback_may_replace_the_menu_without_deadlocking() {
        let table = Arc::new(MenuClicks::default());
        let inner = Arc::clone(&table);
        let click: Callback = Arc::new(move || inner.replace(HashMap::new()));
        let (_, handlers) = menu_model(&[TrayMenuItem {
            click: Some(click),
            ..item(Some("self"), Some("Self"))
        }]);
        table.replace(handlers);
        assert!(table.dispatch("clipboard-tray:0:self"));
        assert!(!table.dispatch("clipboard-tray:0:self"));
    }

    #[test]
    fn the_bundled_icon_is_a_png() {
        assert_eq!(&TRAY_ICON_PNG[..8], b"\x89PNG\r\n\x1a\n");
        assert!(Image::from_bytes(TRAY_ICON_PNG).is_ok());
    }
}
