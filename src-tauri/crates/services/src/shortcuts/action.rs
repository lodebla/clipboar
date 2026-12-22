//! Shortcut actions and the complete binding set (port of the types in
//! `src-electron/global-shortcuts.ts` and `QUICK_PASTE_SHORTCUT_ACTIONS` of
//! `src/shared/quick-paste.ts`).
use crate::deps::ShortcutConflict;
use desktop_contracts::{DesktopError, DesktopResult};
use indexmap::IndexMap;
use std::fmt;

/// One bindable global shortcut. The names are the persisted `shortcuts` keys.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ShortcutAction {
    /// Open or dismiss the Tooltip.
    ToggleTooltip,
    /// Open or dismiss the Quick Armory.
    ToggleArmory,
    /// Pause or resume clipboard capture.
    PauseWatcher,
    /// Paste Quick Slot item 1.
    PasteItem1,
    /// Paste Quick Slot item 2.
    PasteItem2,
    /// Paste Quick Slot item 3.
    PasteItem3,
    /// Paste Quick Slot item 4.
    PasteItem4,
    /// Paste Quick Slot item 5.
    PasteItem5,
    /// Paste Quick Slot item 6.
    PasteItem6,
    /// Paste Quick Slot item 7.
    PasteItem7,
    /// Paste Quick Slot item 8.
    PasteItem8,
    /// Paste Quick Slot item 9.
    PasteItem9,
}

impl ShortcutAction {
    /// The three core actions, registered as one atomic group.
    pub const CORE: [Self; 3] = [Self::ToggleTooltip, Self::ToggleArmory, Self::PauseWatcher];
    /// The nine independent best-effort quick-paste actions.
    pub const QUICK_PASTE: [Self; 9] = [
        Self::PasteItem1,
        Self::PasteItem2,
        Self::PasteItem3,
        Self::PasteItem4,
        Self::PasteItem5,
        Self::PasteItem6,
        Self::PasteItem7,
        Self::PasteItem8,
        Self::PasteItem9,
    ];
    /// Every action, core first.
    pub const ALL: [Self; 12] = [
        Self::ToggleTooltip,
        Self::ToggleArmory,
        Self::PauseWatcher,
        Self::PasteItem1,
        Self::PasteItem2,
        Self::PasteItem3,
        Self::PasteItem4,
        Self::PasteItem5,
        Self::PasteItem6,
        Self::PasteItem7,
        Self::PasteItem8,
        Self::PasteItem9,
    ];

    /// The persisted settings key (`toggleTooltip`, `pasteItem3`, ...).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ToggleTooltip => "toggleTooltip",
            Self::ToggleArmory => "toggleArmory",
            Self::PauseWatcher => "pauseWatcher",
            Self::PasteItem1 => "pasteItem1",
            Self::PasteItem2 => "pasteItem2",
            Self::PasteItem3 => "pasteItem3",
            Self::PasteItem4 => "pasteItem4",
            Self::PasteItem5 => "pasteItem5",
            Self::PasteItem6 => "pasteItem6",
            Self::PasteItem7 => "pasteItem7",
            Self::PasteItem8 => "pasteItem8",
            Self::PasteItem9 => "pasteItem9",
        }
    }

    /// The action persisted under `key`, if any.
    pub fn parse(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|action| action.as_str() == key)
    }

    /// The 1-based Quick Slot a quick-paste action pastes (`None` for core actions).
    pub const fn quick_paste_index(self) -> Option<u8> {
        match self {
            Self::PasteItem1 => Some(1),
            Self::PasteItem2 => Some(2),
            Self::PasteItem3 => Some(3),
            Self::PasteItem4 => Some(4),
            Self::PasteItem5 => Some(5),
            Self::PasteItem6 => Some(6),
            Self::PasteItem7 => Some(7),
            Self::PasteItem8 => Some(8),
            Self::PasteItem9 => Some(9),
            Self::ToggleTooltip | Self::ToggleArmory | Self::PauseWatcher => None,
        }
    }

    /// Position of the action in [`ShortcutAction::ALL`].
    const fn slot(self) -> usize {
        match self {
            Self::ToggleTooltip => 0,
            Self::ToggleArmory => 1,
            Self::PauseWatcher => 2,
            Self::PasteItem1 => 3,
            Self::PasteItem2 => 4,
            Self::PasteItem3 => 5,
            Self::PasteItem4 => 6,
            Self::PasteItem5 => 7,
            Self::PasteItem6 => 8,
            Self::PasteItem7 => 9,
            Self::PasteItem8 => 10,
            Self::PasteItem9 => 11,
        }
    }
}

impl fmt::Display for ShortcutAction {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(self.as_str())
    }
}

/// An accelerator for every [`ShortcutAction`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShortcutBindings {
    /// Indexed by [`ShortcutAction::slot`]; always one entry per action.
    accelerators: Vec<String>,
}

impl ShortcutBindings {
    /// The binding set of a surface-settings `shortcuts` map; every action must be present.
    pub fn from_settings(shortcuts: &IndexMap<String, String>) -> DesktopResult<Self> {
        let accelerators = ShortcutAction::ALL
            .into_iter()
            .map(|action| {
                shortcuts.get(action.as_str()).cloned().ok_or_else(|| {
                    DesktopError::new("INVALID_SETTINGS", format!("Missing shortcut {action}"))
                })
            })
            .collect::<DesktopResult<Vec<_>>>()?;
        Ok(Self { accelerators })
    }

    /// The accelerator bound to `action`.
    pub fn get(&self, action: ShortcutAction) -> &str {
        self.accelerators
            .get(action.slot())
            .map_or("", String::as_str)
    }

    /// A copy with `action` bound to `accelerator`.
    #[must_use]
    pub fn with(mut self, action: ShortcutAction, accelerator: impl Into<String>) -> Self {
        if let Some(slot) = self.accelerators.get_mut(action.slot()) {
            *slot = accelerator.into();
        }
        self
    }

    /// The `shortcuts` map form (every key present, in [`ShortcutAction::ALL`] order).
    pub fn to_settings(&self) -> IndexMap<String, String> {
        ShortcutAction::ALL
            .into_iter()
            .map(|action| (action.as_str().to_owned(), self.get(action).to_owned()))
            .collect()
    }
}

/// A refused registration, keeping the typed action until it crosses the crate boundary.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Conflict {
    pub(super) action: ShortcutAction,
    pub(super) accelerator: String,
}

impl Conflict {
    pub(super) fn new(action: ShortcutAction, accelerator: &str) -> Self {
        Self {
            action,
            accelerator: accelerator.to_owned(),
        }
    }

    /// The public form shared with the settings and diagnostics slices.
    pub(super) fn export(&self) -> ShortcutConflict {
        ShortcutConflict {
            action: self.action.as_str().to_owned(),
            accelerator: self.accelerator.clone(),
        }
    }
}
