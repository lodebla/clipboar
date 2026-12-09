//! Native effects Tauri does not expose portably: whole-window opacity (Win32 layered alpha /
//! GTK opacity), opening a URL with the system handler (`ShellExecuteExW` / `xdg-open`) and a
//! system notification (a WinRT toast on Windows).
//!
//! This is the only module of the crate that contains `unsafe`; every block states the invariant
//! it relies on. Everything that can be decided without a window or an OS call is a plain
//! function so it is unit tested on any platform; the native calls are tiny and isolated.
use std::fmt;
#[cfg(any(windows, target_os = "linux"))]
use tauri::{Runtime, WebviewWindow};

/// Why a native effect could not be applied.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EffectError {
    /// The value is not acceptable (non-finite opacity, a URL that could be read as an option).
    Invalid,
    /// This platform has no implementation of the effect.
    Unsupported,
    /// The native call failed, or the window or runtime is already gone.
    Failed,
}

impl fmt::Display for EffectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Invalid => "invalid value",
            Self::Unsupported => "unsupported on this platform",
            Self::Failed => "native call failed",
        })
    }
}

impl std::error::Error for EffectError {}

/// Whole-window effects that Tauri's window API lacks.
pub struct NativeWindowEffects;

impl NativeWindowEffects {
    /// Sets the whole-window alpha: `0.0` fully transparent, `1.0` opaque. Values outside that
    /// range are clamped; a non-finite value is [`EffectError::Invalid`].
    ///
    /// Windows: adds `WS_EX_LAYERED` once and applies `SetLayeredWindowAttributes(LWA_ALPHA)`,
    /// exactly what Electron's `setOpacity` does. Linux: `gtk_widget_set_opacity` on the GTK
    /// window. Other platforms: [`EffectError::Unsupported`] (never a silent success).
    ///
    /// The call is synchronous: it runs on the main thread (the thread that owns the native
    /// window) and returns once that is done, so a following `hide()`/`show()` issued by the same
    /// caller is ordered after it. It may be called from any thread; it must not be called while
    /// the main thread is blocked waiting for the caller.
    #[cfg(any(windows, target_os = "linux"))]
    pub fn set_opacity<R: Runtime>(
        window: &WebviewWindow<R>,
        opacity: f64,
    ) -> Result<(), EffectError> {
        let opacity = clamp_opacity(opacity)?;
        platform_set_opacity(window, opacity)
    }

    /// See the platforms where this is implemented; elsewhere it is always unsupported.
    #[cfg(not(any(windows, target_os = "linux")))]
    pub fn set_opacity<R: tauri::Runtime>(
        _window: &tauri::WebviewWindow<R>,
        opacity: f64,
    ) -> Result<(), EffectError> {
        clamp_opacity(opacity)?;
        Err(EffectError::Unsupported)
    }
}

/// Validates an opacity and clamps it into `0.0..=1.0`.
pub(crate) fn clamp_opacity(opacity: f64) -> Result<f64, EffectError> {
    if opacity.is_finite() {
        Ok(opacity.clamp(0.0, 1.0))
    } else {
        Err(EffectError::Invalid)
    }
}

/// The Win32 constant-alpha byte for an opacity already clamped into `0.0..=1.0`.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn alpha_byte(opacity: f64) -> u8 {
    (opacity.clamp(0.0, 1.0) * 255.0).round() as u8
}

/// Runs `task` on the main thread with the window and waits for its result.
#[cfg(any(windows, target_os = "linux"))]
fn on_main_thread<R, T, F>(window: &WebviewWindow<R>, task: F) -> Result<T, EffectError>
where
    R: Runtime,
    T: Send + 'static,
    F: FnOnce(&WebviewWindow<R>) -> Result<T, EffectError> + Send + 'static,
{
    let (sender, receiver) = std::sync::mpsc::channel();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let _ = sender.send(task(&target));
        })
        .map_err(|_| EffectError::Failed)?;
    receiver.recv().map_err(|_| EffectError::Failed)?
}

#[cfg(windows)]
fn platform_set_opacity<R: Runtime>(
    window: &WebviewWindow<R>,
    opacity: f64,
) -> Result<(), EffectError> {
    let alpha = alpha_byte(opacity);
    on_main_thread(window, move |window| win32::apply_alpha(window, alpha))
}

#[cfg(target_os = "linux")]
fn platform_set_opacity<R: Runtime>(
    window: &WebviewWindow<R>,
    opacity: f64,
) -> Result<(), EffectError> {
    on_main_thread(window, move |window| {
        let gtk_window = window.gtk_window().map_err(|_| EffectError::Failed)?;
        gtk::prelude::WidgetExt::set_opacity(&gtk_window, opacity);
        Ok(())
    })
}

#[cfg(windows)]
#[allow(unsafe_code)]
mod win32 {
    use super::EffectError;
    use ::windows::Win32::Foundation::COLORREF;
    use ::windows::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GetWindowLongPtrW, LWA_ALPHA, SetLayeredWindowAttributes, SetWindowLongPtrW,
        WS_EX_LAYERED,
    };
    use tauri::{Runtime, WebviewWindow};

    /// Applies a constant alpha to the top-level window, making it a layered window first.
    pub(super) fn apply_alpha<R: Runtime>(
        window: &WebviewWindow<R>,
        alpha: u8,
    ) -> Result<(), EffectError> {
        let hwnd = window.hwnd().map_err(|_| EffectError::Failed)?;
        let layered = WS_EX_LAYERED.0 as isize;
        // SAFETY: `hwnd` is the live top-level handle Tauri just returned for this window, and
        // this runs on the main thread that owns it. The calls only read and write that window's
        // extended style and layered attributes; no pointer is passed and nothing outlives the
        // calls. A failed style write surfaces as an error from the attribute call below.
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            if style & layered == 0 {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | layered);
            }
            SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA)
                .map_err(|_| EffectError::Failed)
        }
    }
}

/// Opens an absolute URL with the system's default handler (the user's browser for `http(s)`).
///
/// The caller must already have validated the scheme and normalized the URL (the shell adapter
/// parses it with `url::Url`); this function only refuses input that could be read as a
/// command-line option or truncated, because the launcher receives it as a single argument and
/// never through a shell.
pub fn open_url(url: &str) -> Result<(), EffectError> {
    if url.is_empty() || url.starts_with('-') || url.contains('\0') {
        return Err(EffectError::Invalid);
    }
    platform_open_url(url)
}

#[cfg(unix)]
fn platform_open_url(url: &str) -> Result<(), EffectError> {
    use std::process::{Command, Stdio};

    let program = if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    let mut child = Command::new(program)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| EffectError::Failed)?;
    // The launcher exits quickly and the browser it starts is detached; reap the launcher so it
    // never lingers as a zombie. If no thread can be spawned the launcher is reaped at exit.
    let _ = std::thread::Builder::new()
        .name("open-url-reaper".into())
        .spawn(move || {
            let _ = child.wait();
        });
    Ok(())
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn platform_open_url(url: &str) -> Result<(), EffectError> {
    use ::windows::Win32::System::Com::{
        COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize,
    };
    use ::windows::Win32::UI::Shell::{
        SEE_MASK_FLAG_NO_UI, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW,
    };
    use ::windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    use ::windows::core::{HSTRING, PCWSTR, w};

    let target = HSTRING::from(url);
    // SAFETY: `info` is fully initialized, `cbSize` is its size, and `lpVerb`/`lpFile` point to
    // NUL-terminated UTF-16 buffers (`w!` literal, `target`) that outlive the call. NOASYNC makes
    // the call finish before returning, so it never reads them (or needs COM) afterwards.
    // `CoUninitialize` only balances a `CoInitializeEx` that succeeded on this same thread.
    unsafe {
        let com = CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
        let mut info = SHELLEXECUTEINFOW {
            cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
            fMask: SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
            lpVerb: w!("open"),
            lpFile: PCWSTR(target.as_ptr()),
            nShow: SW_SHOWNORMAL.0,
            ..Default::default()
        };
        let result = ShellExecuteExW(&mut info);
        if com.is_ok() {
            CoUninitialize();
        }
        result.map_err(|_| EffectError::Failed)
    }
}

#[cfg(not(any(unix, windows)))]
fn platform_open_url(_url: &str) -> Result<(), EffectError> {
    Err(EffectError::Unsupported)
}

/// Shows `message` as a system notification of the app whose AppUserModelID is `app_id`. On
/// Windows that is a toast; Windows drops toasts of an id no Start menu shortcut carries, and the
/// installer puts the bundle identifier on the app's shortcut.
pub fn show_notification(app_id: &str, message: &str) -> Result<(), EffectError> {
    if app_id.is_empty() || message.is_empty() {
        return Err(EffectError::Invalid);
    }
    platform_show_notification(app_id, &toast_xml(message))
}

/// The toast payload: the message as its only line of text, escaped for XML.
fn toast_xml(message: &str) -> String {
    let mut text = String::with_capacity(message.len());
    for character in message.chars() {
        match character {
            '&' => text.push_str("&amp;"),
            '<' => text.push_str("&lt;"),
            '>' => text.push_str("&gt;"),
            '"' => text.push_str("&quot;"),
            '\'' => text.push_str("&apos;"),
            other => text.push(other),
        }
    }
    format!("<toast><visual><binding template=\"ToastGeneric\"><text>{text}</text></binding></visual></toast>")
}

#[cfg(windows)]
fn platform_show_notification(app_id: &str, xml: &str) -> Result<(), EffectError> {
    use ::windows::Data::Xml::Dom::XmlDocument;
    use ::windows::UI::Notifications::{ToastNotification, ToastNotificationManager};
    use ::windows::core::HSTRING;

    // Safe WinRT calls; on a thread without COM, windows-core joins the multithreaded apartment.
    let show = || -> ::windows::core::Result<()> {
        let document = XmlDocument::new()?;
        document.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&document)?;
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(app_id))?.Show(&toast)
    };
    show().map_err(|_| EffectError::Failed)
}

#[cfg(not(windows))]
fn platform_show_notification(_app_id: &str, _xml: &str) -> Result<(), EffectError> {
    Err(EffectError::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Opacity validation and the Win32 alpha byte are the pure parts of `set_opacity`; the
    // layered-window and GTK calls themselves need a real window and are verified natively.
    #[test]
    fn opacity_is_clamped_into_the_unit_interval() {
        assert_eq!(clamp_opacity(0.0), Ok(0.0));
        assert_eq!(clamp_opacity(1.0), Ok(1.0));
        assert_eq!(clamp_opacity(0.25), Ok(0.25));
        assert_eq!(clamp_opacity(-3.0), Ok(0.0));
        assert_eq!(clamp_opacity(7.5), Ok(1.0));
    }

    #[test]
    fn the_toast_carries_the_message_as_escaped_text() {
        assert_eq!(
            toast_xml("Incolla <non> consentito & \"Ctrl+V\" l'app"),
            "<toast><visual><binding template=\"ToastGeneric\"><text>Incolla &lt;non&gt; consentito &amp; &quot;Ctrl+V&quot; l&apos;app</text></binding></visual></toast>"
        );
        assert_eq!(show_notification("clipboard-manager", ""), Err(EffectError::Invalid));
        assert_eq!(show_notification("", "testo"), Err(EffectError::Invalid));
    }

    #[test]
    fn non_finite_opacity_is_rejected() {
        assert_eq!(clamp_opacity(f64::NAN), Err(EffectError::Invalid));
        assert_eq!(clamp_opacity(f64::INFINITY), Err(EffectError::Invalid));
        assert_eq!(clamp_opacity(f64::NEG_INFINITY), Err(EffectError::Invalid));
    }

    #[test]
    fn alpha_byte_covers_the_armory_hide_and_show_values() {
        assert_eq!(alpha_byte(0.0), 0);
        assert_eq!(alpha_byte(1.0), 255);
        assert_eq!(alpha_byte(0.5), 128);
        assert_eq!(alpha_byte(0.999), 255);
        assert_eq!(alpha_byte(0.001), 0);
    }

    #[test]
    fn open_url_refuses_arguments_that_are_not_plain_urls_before_launching_anything() {
        assert_eq!(open_url(""), Err(EffectError::Invalid));
        assert_eq!(open_url("--help"), Err(EffectError::Invalid));
        assert_eq!(open_url("-o https://example.com/"), Err(EffectError::Invalid));
        assert_eq!(open_url("https://example.com/\0"), Err(EffectError::Invalid));
    }

    #[test]
    fn errors_have_stable_display_text() {
        assert_eq!(EffectError::Invalid.to_string(), "invalid value");
        assert_eq!(
            EffectError::Unsupported.to_string(),
            "unsupported on this platform"
        );
        assert_eq!(EffectError::Failed.to_string(), "native call failed");
    }
}
