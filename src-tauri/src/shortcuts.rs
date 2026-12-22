//! `GlobalShortcutPort` over `tauri-plugin-global-shortcut`.
//!
//! The settings store Electron accelerators (`CommandOrControl+Shift+V`, `Control+Alt+1`, the
//! recorder emits `Meta` and `Plus`). The plugin's own string parser knows a different
//! vocabulary, so [`parse_accelerator`] converts the Electron grammar into a [`Shortcut`]
//! directly, reusing the plugin's key-name table only for the keys both sides spell the same.
//!
//! Threading: the plugin registers and unregisters on the main thread and blocks the caller until
//! that finished, so `register`/`unregister` may be called from any thread but never from a
//! callback the main thread is waiting on. The handler runs on a native thread and only fires for
//! key presses (the plugin also reports releases).
use desktop_services::ports::{Callback, GlobalShortcutPort};
use std::str::FromStr;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_global_shortcut::{Code, GlobalShortcut, Modifiers, Shortcut, ShortcutState};

/// Registers application-wide accelerators with the OS through the global-shortcut plugin.
///
/// The plugin (`tauri_plugin_global_shortcut::Builder::new().build()`) must be added to the
/// builder; without it every `register` reports a refusal instead of panicking.
pub struct TauriShortcutPort<R: Runtime> {
    app: AppHandle<R>,
}

impl<R: Runtime> TauriShortcutPort<R> {
    /// Creates the port over the app whose plugin state owns the registrations.
    pub fn new(app: AppHandle<R>) -> Self {
        Self { app }
    }
}

impl<R: Runtime> GlobalShortcutPort for TauriShortcutPort<R> {
    fn register(&self, accelerator: &str, handler: Callback) -> bool {
        let Some(shortcut) = parse_accelerator(accelerator) else {
            return false;
        };
        let Some(plugin) = self.app.try_state::<GlobalShortcut<R>>() else {
            return false;
        };
        plugin
            .on_shortcut(shortcut, move |_app, _shortcut, event| {
                if event.state == ShortcutState::Pressed {
                    handler();
                }
            })
            .is_ok()
    }

    fn unregister(&self, accelerator: &str) {
        let Some(shortcut) = parse_accelerator(accelerator) else {
            return;
        };
        if let Some(plugin) = self.app.try_state::<GlobalShortcut<R>>() {
            // Unregistering something the OS never accepted is not an error for the caller.
            let _ = plugin.unregister(shortcut);
        }
    }
}

/// Converts an Electron accelerator (`Modifier+Modifier+Key`) into a plugin [`Shortcut`].
///
/// Tokens are trimmed and case-insensitive. Modifiers: `CommandOrControl` (and its `Cmd`/`Ctrl`
/// spellings) is Control (Command on macOS), `Control`/`Ctrl`, `Alt`/`Option`, `Shift`, and
/// `Super`/`Meta`/`Command`/`Cmd` for the Windows/Command key. Exactly one key must follow the
/// modifiers. Returns `None` for anything Electron or the OS layer would refuse: empty tokens,
/// a second key, modifiers after the key, no key at all, `AltGr`, shifted symbols and unknown
/// names.
pub fn parse_accelerator(accelerator: &str) -> Option<Shortcut> {
    let mut modifiers = Modifiers::empty();
    let mut key: Option<Code> = None;
    for raw in accelerator.split('+') {
        let token = raw.trim();
        if token.is_empty() || key.is_some() {
            return None;
        }
        match modifier(token) {
            Some(flag) => modifiers |= flag,
            None => key = Some(key_code(token)?),
        }
    }
    key.map(|code| Shortcut::new(Some(modifiers), code))
}

/// The modifier a token names, if it is one.
fn modifier(token: &str) -> Option<Modifiers> {
    match token.to_ascii_lowercase().as_str() {
        "commandorcontrol" | "commandorctrl" | "cmdorctrl" | "cmdorcontrol" => {
            Some(if cfg!(target_os = "macos") {
                Modifiers::SUPER
            } else {
                Modifiers::CONTROL
            })
        }
        "control" | "ctrl" => Some(Modifiers::CONTROL),
        "alt" | "option" => Some(Modifiers::ALT),
        "shift" => Some(Modifiers::SHIFT),
        "super" | "meta" | "command" | "cmd" => Some(Modifiers::SUPER),
        _ => None,
    }
}

/// The physical key a main-key token names. Electron's own spellings that the plugin's parser
/// does not know are renamed first; the rest (letters, digits, `F1`..`F24`, arrows, editing and
/// media keys, punctuation) share the plugin's names.
fn key_code(token: &str) -> Option<Code> {
    let name = match token.to_ascii_lowercase().as_str() {
        "plus" => "Equal",
        "return" => "Enter",
        "numdec" => "NumpadDecimal",
        "numsub" => "NumpadSubtract",
        "nummult" => "NumpadMultiply",
        "numdiv" => "NumpadDivide",
        "medianexttrack" => "MediaTrackNext",
        "mediaprevioustrack" => "MediaTrackPrevious",
        _ => token,
    };
    // A single token is a lone main key for the plugin's parser.
    Shortcut::from_str(name).ok().map(|shortcut| shortcut.key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

    fn control() -> Modifiers {
        if cfg!(target_os = "macos") {
            Modifiers::SUPER
        } else {
            Modifiers::CONTROL
        }
    }

    fn shortcut(modifiers: Modifiers, key: Code) -> Option<Shortcut> {
        Some(Shortcut::new(Some(modifiers), key))
    }

    fn mock_app() -> tauri::App<MockRuntime> {
        mock_builder()
            .build(mock_context(noop_assets()))
            .expect("mock app")
    }

    // Port of the accelerator forms the settings store and the recorder produce.
    #[test]
    fn default_accelerators_convert() {
        assert_eq!(
            parse_accelerator("CommandOrControl+Shift+V"),
            shortcut(control() | Modifiers::SHIFT, Code::KeyV)
        );
        assert_eq!(
            parse_accelerator("CommandOrControl+Shift+K"),
            shortcut(control() | Modifiers::SHIFT, Code::KeyK)
        );
        assert_eq!(
            parse_accelerator("CommandOrControl+Shift+P"),
            shortcut(control() | Modifiers::SHIFT, Code::KeyP)
        );
        let digits = [
            Code::Digit1,
            Code::Digit2,
            Code::Digit3,
            Code::Digit4,
            Code::Digit5,
            Code::Digit6,
            Code::Digit7,
            Code::Digit8,
            Code::Digit9,
        ];
        for (index, code) in digits.into_iter().enumerate() {
            assert_eq!(
                parse_accelerator(&format!("Control+Alt+{}", index + 1)),
                shortcut(Modifiers::CONTROL | Modifiers::ALT, code)
            );
        }
    }

    #[test]
    fn modifier_spellings_are_case_insensitive_and_trimmed() {
        let expected = shortcut(Modifiers::CONTROL | Modifiers::SHIFT, Code::KeyP);
        assert_eq!(parse_accelerator("ctrl+SHIFT+p"), expected);
        assert_eq!(parse_accelerator(" Control + Shift + P "), expected);
        assert_eq!(
            parse_accelerator("cmdorctrl+k"),
            shortcut(control(), Code::KeyK)
        );
        assert_eq!(
            parse_accelerator("CommandOrCtrl+K"),
            shortcut(control(), Code::KeyK)
        );
        assert_eq!(
            parse_accelerator("CmdOrControl+K"),
            shortcut(control(), Code::KeyK)
        );
        assert_eq!(
            parse_accelerator("Option+A"),
            shortcut(Modifiers::ALT, Code::KeyA)
        );
    }

    #[test]
    fn meta_is_the_windows_key_even_though_the_plugin_parser_rejects_it() {
        assert!("Meta+Space".parse::<Shortcut>().is_err());
        for spelling in ["Meta", "Super", "Command", "Cmd"] {
            assert_eq!(
                parse_accelerator(&format!("{spelling}+Space")),
                shortcut(Modifiers::SUPER, Code::Space),
                "{spelling}"
            );
        }
        assert_eq!(
            parse_accelerator("Control+Meta+Shift+Alt+Space"),
            shortcut(
                Modifiers::CONTROL | Modifiers::SUPER | Modifiers::SHIFT | Modifiers::ALT,
                Code::Space
            )
        );
    }

    #[test]
    fn electron_key_names_map_to_physical_keys() {
        let table = [
            ("Plus", Code::Equal),
            ("Return", Code::Enter),
            ("Enter", Code::Enter),
            ("Esc", Code::Escape),
            ("Escape", Code::Escape),
            ("Space", Code::Space),
            ("Tab", Code::Tab),
            ("Backspace", Code::Backspace),
            ("Delete", Code::Delete),
            ("Insert", Code::Insert),
            ("Home", Code::Home),
            ("End", Code::End),
            ("PageUp", Code::PageUp),
            ("PageDown", Code::PageDown),
            ("Up", Code::ArrowUp),
            ("Down", Code::ArrowDown),
            ("Left", Code::ArrowLeft),
            ("Right", Code::ArrowRight),
            ("Capslock", Code::CapsLock),
            ("Numlock", Code::NumLock),
            ("Scrolllock", Code::ScrollLock),
            ("PrintScreen", Code::PrintScreen),
            ("num0", Code::Numpad0),
            ("Num9", Code::Numpad9),
            ("numdec", Code::NumpadDecimal),
            ("numadd", Code::NumpadAdd),
            ("numsub", Code::NumpadSubtract),
            ("nummult", Code::NumpadMultiply),
            ("numdiv", Code::NumpadDivide),
            ("VolumeUp", Code::AudioVolumeUp),
            ("VolumeDown", Code::AudioVolumeDown),
            ("VolumeMute", Code::AudioVolumeMute),
            ("MediaNextTrack", Code::MediaTrackNext),
            ("MediaPreviousTrack", Code::MediaTrackPrevious),
            ("MediaStop", Code::MediaStop),
            ("MediaPlayPause", Code::MediaPlayPause),
            ("F1", Code::F1),
            ("F12", Code::F12),
            ("F24", Code::F24),
            ("`", Code::Backquote),
            ("\\", Code::Backslash),
            ("[", Code::BracketLeft),
            ("]", Code::BracketRight),
            (",", Code::Comma),
            ("=", Code::Equal),
            ("-", Code::Minus),
            (".", Code::Period),
            ("'", Code::Quote),
            (";", Code::Semicolon),
            ("/", Code::Slash),
            ("0", Code::Digit0),
            ("Z", Code::KeyZ),
        ];
        for (name, code) in table {
            assert_eq!(
                parse_accelerator(&format!("Control+{name}")),
                shortcut(Modifiers::CONTROL, code),
                "Control+{name}"
            );
        }
    }

    #[test]
    fn a_lone_key_is_a_valid_accelerator_like_in_electron() {
        assert_eq!(
            parse_accelerator("F8"),
            shortcut(Modifiers::empty(), Code::F8)
        );
    }

    #[test]
    fn malformed_accelerators_are_refused() {
        let refused = [
            "",
            " ",
            "+",
            "Control+",
            "+V",
            "Control++V",
            "Control+Shift",
            "Control",
            "V+Control",
            "Control+A+B",
            "Control+A+",
            "AltGr+X",
            "Control+~",
            "Control+!",
            "Control+Unknown",
            "Control+F25",
            "Control+é",
            "Control+Shift+Meta",
        ];
        for accelerator in refused {
            assert_eq!(parse_accelerator(accelerator), None, "{accelerator:?}");
        }
    }

    #[test]
    fn equivalent_spellings_produce_the_same_registration() {
        if !cfg!(target_os = "macos") {
            assert_eq!(
                parse_accelerator("CommandOrControl+Shift+V"),
                parse_accelerator("Ctrl+Shift+V")
            );
        }
        assert_eq!(
            parse_accelerator("Control+Plus"),
            parse_accelerator("Control+=")
        );
        assert_eq!(
            parse_accelerator("Alt+Return"),
            parse_accelerator("Option+Enter")
        );
    }

    #[test]
    fn registering_without_the_plugin_is_a_refusal_not_a_panic() {
        let app = mock_app();
        let port = TauriShortcutPort::new(app.handle().clone());
        assert!(!port.register("CommandOrControl+Shift+V", Arc::new(|| {})));
        assert!(!port.register("not an accelerator", Arc::new(|| {})));
        port.unregister("CommandOrControl+Shift+V");
        port.unregister("not an accelerator");
    }
}
