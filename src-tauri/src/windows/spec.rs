//! Pure description of the application windows: labels, routes, geometry and flags, the runtime
//! global injected before page scripts, and the navigation policy that keeps privileged windows
//! on their own document.
use crate::registry::{LABEL_ARMORY, LABEL_PROFILE_SETUP, LABEL_SETTINGS, LABEL_TOOLTIP};
use tauri::window::Color;
use tauri::{Theme, Url};

/// Tooltip document and hash route.
pub const ROUTE_TOOLTIP: &str = "tooltip.html#/tooltip";
/// Quick Armory document and hash route.
pub const ROUTE_ARMORY: &str = "armory.html#/armory";
/// Settings document and hash route (the page may later move to `#/onboarding`).
pub const ROUTE_SETTINGS: &str = "settings.html#/desktop-settings";
/// First-run profile setup document and hash route.
pub const ROUTE_PROFILE_SETUP: &str = "first-run.html#/first-run";

/// Name of the frozen global the TS bridge reads once, at install time.
pub const RUNTIME_GLOBAL: &str = "__CLIPBOARD_DESKTOP_RUNTIME__";

/// Creation-time description of one window. Every window is created hidden.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WindowSpec {
    /// Fixed registry label.
    pub label: &'static str,
    /// Document plus hash route, registered with the IPC authorizer.
    pub route: &'static str,
    /// Native window title.
    pub title: &'static str,
    /// Logical (DIP) inner size.
    pub inner_size: (f64, f64),
    /// Logical minimum inner size.
    pub min_inner_size: Option<(f64, f64)>,
    /// Whether the user can resize the window.
    pub resizable: bool,
    /// Whether the window has a native frame.
    pub decorations: bool,
    /// Whether the window stays above others.
    pub always_on_top: bool,
    /// Whether the window is kept out of the taskbar.
    pub skip_taskbar: bool,
    /// Whether the window composites per-pixel transparency.
    pub transparent: bool,
    /// Whether an undecorated window gets the system shadow (and, on Windows 11, its border).
    pub shadow: bool,
    /// Webview background painted before the page renders.
    pub background: Option<Color>,
    /// Whether the window opens centered on the primary display (others are placed by controllers).
    pub center: bool,
    /// Whether the window takes focus when it is first shown.
    pub focused: bool,
}

impl WindowSpec {
    /// The HTML document (no hash route) the window may stay on.
    pub fn document(&self) -> &'static str {
        self.route.split('#').next().unwrap_or(self.route)
    }
}

/// The Tooltip: frameless, opaque, resizable, always on top, hidden.
pub const TOOLTIP: WindowSpec = WindowSpec {
    label: LABEL_TOOLTIP,
    route: ROUTE_TOOLTIP,
    title: "ClipBoard Manager",
    inner_size: (720.0, 560.0),
    min_inner_size: Some((360.0, 280.0)),
    resizable: true,
    decorations: false,
    always_on_top: true,
    skip_taskbar: true,
    transparent: false,
    shadow: true,
    background: Some(Color(0x11, 0x13, 0x1a, 0xff)),
    center: false,
    focused: false,
};

/// The Quick Armory HUD: frameless, transparent, fixed size, always on top, hidden. The
/// controller resizes it for the large layout.
pub const ARMORY: WindowSpec = WindowSpec {
    label: LABEL_ARMORY,
    route: ROUTE_ARMORY,
    title: "ClipBoard Manager",
    inner_size: (800.0, 360.0),
    min_inner_size: None,
    resizable: false,
    decorations: false,
    always_on_top: true,
    skip_taskbar: true,
    transparent: true,
    shadow: false,
    background: Some(Color(0, 0, 0, 0)),
    center: false,
    focused: true,
};

/// Settings/Diagnostics (also hosts onboarding): a normal framed window, prepared hidden.
pub const SETTINGS: WindowSpec = WindowSpec {
    label: LABEL_SETTINGS,
    route: ROUTE_SETTINGS,
    title: "ClipBoard Manager — Impostazioni",
    inner_size: (900.0, 760.0),
    min_inner_size: None,
    resizable: true,
    decorations: true,
    always_on_top: false,
    skip_taskbar: false,
    transparent: false,
    shadow: true,
    background: None,
    center: true,
    focused: true,
};

/// The first-run profile setup window. Its background follows the system theme and is applied
/// right before it is shown ([`profile_setup_background`]).
pub const PROFILE_SETUP: WindowSpec = WindowSpec {
    label: LABEL_PROFILE_SETUP,
    route: ROUTE_PROFILE_SETUP,
    title: "ClipBoard Manager — Configurazione iniziale",
    inner_size: (620.0, 720.0),
    min_inner_size: None,
    resizable: false,
    decorations: true,
    always_on_top: false,
    skip_taskbar: false,
    transparent: false,
    shadow: true,
    background: None,
    center: true,
    focused: true,
};

/// Background of the setup window for the system theme (`#050508` dark, `#f8fafc` light).
pub fn profile_setup_background(theme: Theme) -> Color {
    match theme {
        Theme::Dark => Color(0x05, 0x05, 0x08, 0xff),
        _ => Color(0xf8, 0xfa, 0xfc, 0xff),
    }
}

/// The script that runs before any page script and defines the frozen runtime global:
/// `Object.defineProperty(window, "__CLIPBOARD_DESKTOP_RUNTIME__", { value: Object.freeze({
/// imageDragSupported }), writable: false, configurable: false })`. It carries nothing but the
/// capability flag.
pub fn runtime_init_script(image_drag_supported: bool) -> String {
    format!(
        "Object.defineProperty(window, \"{RUNTIME_GLOBAL}\", {{ value: Object.freeze({{ imageDragSupported: {image_drag_supported} }}), writable: false, configurable: false }});"
    )
}

/// URLs the app protocol is served from: the `tauri` custom protocol and the `http(s)` workaround
/// WebView2 needs on Windows.
const PROTOCOL_BASES: [&str; 3] = [
    "tauri://localhost/",
    "http://tauri.localhost/",
    "https://tauri.localhost/",
];

#[derive(Clone, Debug, PartialEq, Eq)]
struct AllowedDocument {
    scheme: String,
    host: String,
    port: Option<u16>,
    path: String,
}

impl AllowedDocument {
    fn from_url(url: &Url) -> Option<Self> {
        Some(Self {
            scheme: url.scheme().to_owned(),
            host: url.host_str()?.to_owned(),
            port: url.port_or_known_default(),
            path: url.path().to_owned(),
        })
    }

    fn matches(&self, url: &Url) -> bool {
        url.scheme() == self.scheme
            && url.host_str() == Some(self.host.as_str())
            && url.port_or_known_default() == self.port
            && url.path() == self.path
    }
}

/// Which URLs a privileged window may show: its own app document, on the app origin only.
/// Fragment and query are ignored (hash routes change freely); any other document, origin or
/// scheme is refused, which also covers redirects. Port of `appDocument`/`stayInApp`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NavigationPolicy {
    allowed: Vec<AllowedDocument>,
}

impl NavigationPolicy {
    /// Policy for `document` (for example `tooltip.html`). `dev_url` is the dev server the app
    /// is served from in development builds, if any.
    pub fn for_document(document: &str, dev_url: Option<&Url>) -> Self {
        let bases = PROTOCOL_BASES
            .iter()
            .filter_map(|base| Url::parse(base).ok())
            .chain(dev_url.cloned());
        let allowed = bases
            .filter_map(|base| base.join(document).ok())
            .filter_map(|url| AllowedDocument::from_url(&url))
            .collect();
        Self { allowed }
    }

    /// Whether the window may navigate to (or finish loading) this URL.
    pub fn allows(&self, url: &Url) -> bool {
        self.allowed.iter().any(|document| document.matches(url))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).expect("test url")
    }

    // Constants of the oracle's BrowserWindow options (app-runtime.ts overlays component).
    #[test]
    fn routes_match_the_renderer_entries() {
        assert_eq!(ROUTE_TOOLTIP, "tooltip.html#/tooltip");
        assert_eq!(ROUTE_ARMORY, "armory.html#/armory");
        assert_eq!(ROUTE_SETTINGS, "settings.html#/desktop-settings");
        assert_eq!(ROUTE_PROFILE_SETUP, "first-run.html#/first-run");
        assert_eq!(TOOLTIP.document(), "tooltip.html");
        assert_eq!(ARMORY.document(), "armory.html");
        assert_eq!(SETTINGS.document(), "settings.html");
        assert_eq!(PROFILE_SETUP.document(), "first-run.html");
    }

    #[test]
    fn labels_are_the_fixed_registry_labels() {
        assert_eq!(TOOLTIP.label, "tooltip");
        assert_eq!(ARMORY.label, "armory");
        assert_eq!(SETTINGS.label, "settings");
        assert_eq!(PROFILE_SETUP.label, "profile-setup");
    }

    #[test]
    fn tooltip_options() {
        assert_eq!(TOOLTIP.inner_size, (720.0, 560.0));
        assert_eq!(TOOLTIP.min_inner_size, Some((360.0, 280.0)));
        assert_eq!((TOOLTIP.resizable, TOOLTIP.decorations), (true, false));
        assert_eq!((TOOLTIP.always_on_top, TOOLTIP.skip_taskbar), (true, true));
        assert_eq!(
            (TOOLTIP.transparent, TOOLTIP.focused, TOOLTIP.center),
            (false, false, false)
        );
        assert_eq!(TOOLTIP.background, Some(Color(0x11, 0x13, 0x1a, 0xff)));
    }

    #[test]
    fn armory_options() {
        assert_eq!(ARMORY.inner_size, (800.0, 360.0));
        assert_eq!(ARMORY.min_inner_size, None);
        assert_eq!(
            (ARMORY.resizable, ARMORY.decorations, ARMORY.shadow),
            (false, false, false)
        );
        assert_eq!(
            (ARMORY.always_on_top, ARMORY.skip_taskbar, ARMORY.transparent),
            (true, true, true)
        );
        assert_eq!(ARMORY.background, Some(Color(0, 0, 0, 0)));
    }

    #[test]
    fn settings_options() {
        assert_eq!(SETTINGS.inner_size, (900.0, 760.0));
        assert_eq!(SETTINGS.title, "ClipBoard Manager — Impostazioni");
        assert_eq!(
            (SETTINGS.decorations, SETTINGS.resizable, SETTINGS.center),
            (true, true, true)
        );
        assert_eq!(
            (SETTINGS.always_on_top, SETTINGS.skip_taskbar, SETTINGS.transparent),
            (false, false, false)
        );
        assert_eq!(SETTINGS.background, None);
    }

    #[test]
    fn profile_setup_options_and_theme_backgrounds() {
        assert_eq!(PROFILE_SETUP.inner_size, (620.0, 720.0));
        assert_eq!(
            PROFILE_SETUP.title,
            "ClipBoard Manager — Configurazione iniziale"
        );
        assert_eq!(
            (PROFILE_SETUP.resizable, PROFILE_SETUP.decorations, PROFILE_SETUP.center),
            (false, true, true)
        );
        assert_eq!(
            profile_setup_background(Theme::Dark),
            Color(0x05, 0x05, 0x08, 0xff)
        );
        assert_eq!(
            profile_setup_background(Theme::Light),
            Color(0xf8, 0xfa, 0xfc, 0xff)
        );
    }

    #[test]
    fn runtime_script_is_exactly_the_frozen_global_and_nothing_else() {
        assert_eq!(
            runtime_init_script(true),
            "Object.defineProperty(window, \"__CLIPBOARD_DESKTOP_RUNTIME__\", { value: Object.freeze({ imageDragSupported: true }), writable: false, configurable: false });"
        );
        assert_eq!(
            runtime_init_script(false),
            "Object.defineProperty(window, \"__CLIPBOARD_DESKTOP_RUNTIME__\", { value: Object.freeze({ imageDragSupported: false }), writable: false, configurable: false });"
        );
    }

    #[test]
    fn navigation_stays_on_the_own_document_ignoring_hash_and_query() {
        let policy = NavigationPolicy::for_document("tooltip.html", None);
        for allowed in [
            "tauri://localhost/tooltip.html",
            "tauri://localhost/tooltip.html#/tooltip",
            "http://tauri.localhost/tooltip.html?x=1#/other",
            "https://tauri.localhost/tooltip.html",
        ] {
            assert!(policy.allows(&url(allowed)), "{allowed}");
        }
        for refused in [
            "tauri://localhost/settings.html",
            "tauri://localhost/tooltip.html/extra",
            "tauri://localhost/",
            "https://example.com/tooltip.html",
            "http://tauri.localhost.evil.example/tooltip.html",
            "http://tauri.localhost:8080/tooltip.html",
            "http://localhost:1420/tooltip.html",
            "file:///tooltip.html",
            "about:blank",
            "javascript:alert(1)",
            "data:text/html,hi",
        ] {
            assert!(!policy.allows(&url(refused)), "{refused}");
        }
    }

    #[test]
    fn the_dev_server_is_allowed_only_when_given() {
        let dev = url("http://localhost:1420/");
        let policy = NavigationPolicy::for_document("armory.html", Some(&dev));
        assert!(policy.allows(&url("http://localhost:1420/armory.html#/armory")));
        assert!(!policy.allows(&url("http://localhost:1420/tooltip.html")));
        assert!(!policy.allows(&url("http://localhost:3000/armory.html")));
        assert!(!NavigationPolicy::for_document("armory.html", None)
            .allows(&url("http://localhost:1420/armory.html")));
    }
}
