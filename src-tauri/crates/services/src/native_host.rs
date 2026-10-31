//! Native messaging host registration.
//!
//! Ports `src-electron/install/native-host-registration.ts`: the single source for
//! the development installer and the packaged app, which registers its bundled
//! host at startup.
//!
//! Windows: one manifest per browser family in the native-host config directory
//! (see `desktop_sync::endpoint::native_host_config_dir`), referenced by
//! `HKCU\Software\<vendor>\NativeMessagingHosts\<name>`. Linux/macOS:
//! `<name>.json` in each browser's per-user directory.
use async_trait::async_trait;
use clipboard_manager_host::protocol::{FrameReader, MAX_FRAME, encode_frame};
use desktop_contracts::DesktopResult;
use desktop_store::atomic::write_atomic_file;
use serde_json::{Value, json};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

/// The native messaging host name browsers connect to.
pub const NATIVE_HOST_NAME: &str = "com.lorenzo.clipboard_manager";
const HOST_DESCRIPTION: &str = "ClipBoard Manager native messaging relay";

/// Build-time file next to the packaged host: the store ids of the published extensions.
pub const EXTENSION_IDS_FILE: &str = "extension-ids.json";
/// File name of the packaged Windows host inside `<resources>/native-host`.
pub const PACKAGED_HOST_FILE: &str = "clipboard-manager-host.exe";
/// Default time the host gets to answer the HELLO probe.
pub const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

/// Platform a registration plan targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostPlatform {
    /// Registry-based registration with manifests in the config directory.
    Windows,
    /// `~/Library/Application Support/<vendor>/NativeMessagingHosts`.
    MacOs,
    /// `~/.config/<browser>/NativeMessagingHosts` and `~/.mozilla/native-messaging-hosts`.
    Linux,
}

impl HostPlatform {
    /// Maps an `std::env::consts::OS` style name; anything unknown is treated like Linux.
    pub fn from_os_name(name: &str) -> Self {
        match name {
            "windows" => Self::Windows,
            "macos" => Self::MacOs,
            _ => Self::Linux,
        }
    }

    /// The platform this binary runs on.
    pub fn current() -> Self {
        Self::from_os_name(std::env::consts::OS)
    }
}

/// Browser families with distinct registrations.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BrowserFamily {
    /// Google Chrome.
    Chrome,
    /// Microsoft Edge.
    Edge,
    /// Mozilla Firefox.
    Firefox,
}

impl BrowserFamily {
    /// Lower-case family name (`chrome`, `edge`, `firefox`).
    pub const fn name(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::Edge => "edge",
            Self::Firefox => "firefox",
        }
    }
}

/// Published extension ids per browser family; unset families are not registered.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ExtensionIds {
    /// Chrome Web Store id (32 letters `a`..`p`).
    pub chrome: Option<String>,
    /// Edge Add-ons id (32 letters `a`..`p`).
    pub edge: Option<String>,
    /// Firefox add-on id (`name@domain` or `{uuid}`).
    pub firefox: Option<String>,
}

impl ExtensionIds {
    /// Reads the `extension-ids.json` document. Missing, null, empty and other falsy
    /// entries are unset; a truthy non-string entry is kept as its JSON text so that
    /// [`validate_extension_ids`] reports it.
    pub fn from_json(value: &Value) -> Self {
        fn field(value: &Value, key: &str) -> Option<String> {
            match value.get(key)? {
                Value::Null | Value::Bool(false) => None,
                Value::String(text) if text.is_empty() => None,
                Value::String(text) => Some(text.clone()),
                Value::Number(number) if number.as_f64() == Some(0.0) => None,
                other => Some(other.to_string()),
            }
        }
        Self {
            chrome: field(value, "chrome"),
            edge: field(value, "edge"),
            firefox: field(value, "firefox"),
        }
    }
}

/// One manifest file to write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedFile {
    /// Destination path.
    pub path: PathBuf,
    /// Exact file content (indent-2 JSON and a trailing newline).
    pub content: String,
}

/// One registry default value to set.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlannedRegistration {
    /// Which browser reads the key.
    pub browser: BrowserFamily,
    /// Full `HKCU\...` key.
    pub key: String,
    /// Manifest path stored as the key's default value.
    pub value: String,
}

/// Every file and registry value to write.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RegistrationPlan {
    /// Manifests, written before the registry values that point at them.
    pub files: Vec<PlannedFile>,
    /// Registry values (Windows only).
    pub registry: Vec<PlannedRegistration>,
}

/// `^[a-p]{32}$`.
pub fn validate_chromium_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| (b'a'..=b'p').contains(&byte))
}

/// `name@domain` or a brace-wrapped 36-character hex id.
pub fn validate_firefox_extension_id(id: &str) -> bool {
    let address = id.split_once('@').is_some_and(|(local, domain)| {
        !local.is_empty()
            && !domain.is_empty()
            && local.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'+' | b'-')
            })
            && domain
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
    });
    let uuid = id
        .strip_prefix('{')
        .and_then(|rest| rest.strip_suffix('}'))
        .is_some_and(|inner| {
            inner.len() == 36
                && inner
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
        });
    address || uuid
}

/// Refuses ids a browser would not accept; returns the first problem.
pub fn validate_extension_ids(ids: &ExtensionIds) -> Option<String> {
    if ids.chrome.is_none() && ids.edge.is_none() && ids.firefox.is_none() {
        return Some("No browser extension id is configured".to_owned());
    }
    if let Some(id) = ids
        .chrome
        .as_deref()
        .filter(|id| !validate_chromium_extension_id(id))
    {
        return Some(format!("Invalid Chrome extension id: {id}"));
    }
    if let Some(id) = ids
        .edge
        .as_deref()
        .filter(|id| !validate_chromium_extension_id(id))
    {
        return Some(format!("Invalid Edge extension id: {id}"));
    }
    if let Some(id) = ids
        .firefox
        .as_deref()
        .filter(|id| !validate_firefox_extension_id(id))
    {
        return Some(format!("Invalid Firefox extension id: {id}"));
    }
    None
}

/// The `HKCU` key a browser family reads the host manifest path from.
pub fn registry_key(browser: BrowserFamily) -> String {
    let vendor = match browser {
        BrowserFamily::Chrome => "Google\\Chrome",
        BrowserFamily::Edge => "Microsoft\\Edge",
        BrowserFamily::Firefox => "Mozilla",
    };
    format!("HKCU\\Software\\{vendor}\\NativeMessagingHosts\\{NATIVE_HOST_NAME}")
}

#[cfg(unix)]
fn is_executable(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(_metadata: &std::fs::Metadata) -> bool {
    true
}

/// Checks the host is an absolute path to a launchable file. Returns the problem, if any.
pub async fn verify_host_path(host_path: &Path, platform: HostPlatform) -> Option<String> {
    if !host_path.is_absolute() {
        return Some("Host path must be absolute".to_owned());
    }
    match tokio::fs::metadata(host_path).await {
        Ok(metadata) if metadata.is_file() => {
            if platform == HostPlatform::Windows {
                let is_exe = host_path
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with(".exe");
                return (!is_exe).then(|| "Windows host must be an .exe".to_owned());
            }
            (!is_executable(&metadata))
                .then(|| format!("Host is not executable: {}", host_path.display()))
        }
        Ok(_) => Some(format!("Host is not a file: {}", host_path.display())),
        Err(_) => Some(format!("Host not found: {}", host_path.display())),
    }
}

fn manifest(host_path: &Path, allowed_key: &str, allowed: Vec<String>) -> String {
    let mut value = json!({
        "name": NATIVE_HOST_NAME,
        "description": HOST_DESCRIPTION,
        "path": host_path.to_string_lossy(),
        "type": "stdio",
    });
    value[allowed_key] = json!(allowed);
    let mut bytes = clipboard_manager_host::json::pretty_bytes(&value);
    bytes.push(b'\n');
    String::from_utf8_lossy(&bytes).into_owned()
}

/// What [`plan_registration`] plans for.
pub struct PlanOptions<'a> {
    /// Target platform.
    pub platform: HostPlatform,
    /// The user's home directory (Linux and macOS manifest directories).
    pub home_dir: &'a Path,
    /// The native-host config directory (Windows manifests).
    pub config_dir: &'a Path,
    /// Absolute path of the host executable.
    pub host_path: &'a Path,
    /// Extension ids to authorize.
    pub ids: &'a ExtensionIds,
}

/// Computes every file and registry value to write. Pure.
pub fn plan_registration(options: &PlanOptions<'_>) -> RegistrationPlan {
    let PlanOptions {
        platform,
        home_dir,
        config_dir,
        host_path,
        ids,
    } = options;
    let chromium_ids: Vec<&String> = [&ids.chrome, &ids.edge].into_iter().flatten().collect();
    let chromium = manifest(
        host_path,
        "allowed_origins",
        chromium_ids
            .iter()
            .map(|id| format!("chrome-extension://{id}/"))
            .collect(),
    );
    let firefox = ids
        .firefox
        .as_ref()
        .map(|id| manifest(host_path, "allowed_extensions", vec![id.clone()]));
    let mut plan = RegistrationPlan::default();

    if *platform == HostPlatform::Windows {
        let chromium_file = config_dir.join(format!("{NATIVE_HOST_NAME}.chromium.json"));
        let firefox_file = config_dir.join(format!("{NATIVE_HOST_NAME}.firefox.json"));
        if !chromium_ids.is_empty() {
            plan.files.push(PlannedFile {
                path: chromium_file.clone(),
                content: chromium,
            });
        }
        if let Some(content) = firefox {
            plan.files.push(PlannedFile {
                path: firefox_file.clone(),
                content,
            });
        }
        let entries = [
            (BrowserFamily::Chrome, ids.chrome.is_some(), &chromium_file),
            (BrowserFamily::Edge, ids.edge.is_some(), &chromium_file),
            (BrowserFamily::Firefox, ids.firefox.is_some(), &firefox_file),
        ];
        for (browser, configured, file) in entries {
            if configured {
                plan.registry.push(PlannedRegistration {
                    browser,
                    key: registry_key(browser),
                    value: file.to_string_lossy().into_owned(),
                });
            }
        }
        return plan;
    }

    let (chrome_dir, edge_dir, firefox_dir) = if *platform == HostPlatform::MacOs {
        let support = home_dir.join("Library").join("Application Support");
        (
            support
                .join("Google")
                .join("Chrome")
                .join("NativeMessagingHosts"),
            support.join("Microsoft Edge").join("NativeMessagingHosts"),
            support.join("Mozilla").join("NativeMessagingHosts"),
        )
    } else {
        (
            home_dir
                .join(".config")
                .join("google-chrome")
                .join("NativeMessagingHosts"),
            home_dir
                .join(".config")
                .join("microsoft-edge")
                .join("NativeMessagingHosts"),
            home_dir.join(".mozilla").join("native-messaging-hosts"),
        )
    };
    let file_name = format!("{NATIVE_HOST_NAME}.json");
    if ids.chrome.is_some() {
        plan.files.push(PlannedFile {
            path: chrome_dir.join(&file_name),
            content: chromium.clone(),
        });
    }
    if ids.edge.is_some() {
        plan.files.push(PlannedFile {
            path: edge_dir.join(&file_name),
            content: chromium,
        });
    }
    if let Some(content) = firefox {
        plan.files.push(PlannedFile {
            path: firefox_dir.join(&file_name),
            content,
        });
    }
    plan
}

/// HKCU default values of the host keys.
#[async_trait]
pub trait RegistryPort: Send + Sync {
    /// The key's default value; `None` when the key or value is absent or unreadable.
    async fn read(&self, key: &str) -> Option<String>;
    /// Creates the key if needed and sets its default value.
    async fn write(&self, key: &str, value: &str) -> DesktopResult<()>;
    /// Deletes the key; an already absent key is fine.
    async fn remove(&self, key: &str);
}

/// Extracts the default value from `reg query <key> /ve` output: the text after
/// `REG_SZ` and whitespace, trimmed.
pub fn parse_reg_query_output(output: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let rest = &line[line.find("REG_SZ")? + "REG_SZ".len()..];
        if !rest.starts_with(char::is_whitespace) {
            return None;
        }
        let value = rest.trim();
        (!value.is_empty()).then(|| value.to_owned())
    })
}

/// `reg.exe` through `std::process`: arguments are never interpreted by a shell.
#[cfg(windows)]
#[derive(Clone, Copy, Debug, Default)]
pub struct RegExeRegistry;

#[cfg(windows)]
impl RegExeRegistry {
    async fn reg(args: Vec<String>) -> std::io::Result<String> {
        tokio::task::spawn_blocking(move || {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let output = Command::new("reg")
                .args(&args)
                .creation_flags(CREATE_NO_WINDOW)
                .output()?;
            if output.status.success() {
                Ok(String::from_utf8_lossy(&output.stdout).into_owned())
            } else {
                Err(std::io::Error::other(format!(
                    "reg exited with {}",
                    output.status
                )))
            }
        })
        .await
        .map_err(std::io::Error::other)?
    }
}

#[cfg(windows)]
#[async_trait]
impl RegistryPort for RegExeRegistry {
    async fn read(&self, key: &str) -> Option<String> {
        let output = Self::reg(vec!["query".into(), key.into(), "/ve".into()])
            .await
            .ok()?;
        parse_reg_query_output(&output)
    }

    async fn write(&self, key: &str, value: &str) -> DesktopResult<()> {
        Self::reg(
            ["add", key, "/ve", "/t", "REG_SZ", "/d", value, "/f"]
                .map(str::to_owned)
                .to_vec(),
        )
        .await?;
        Ok(())
    }

    async fn remove(&self, key: &str) {
        // Already absent.
        let _ = Self::reg(vec!["delete".into(), key.into(), "/f".into()]).await;
    }
}

/// The STATUS body a host answers a HELLO with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostStatus {
    /// The host's version.
    pub host_version: String,
    /// `live` or `offline`.
    pub desktop: String,
}

/// Proves a host executable speaks the native protocol.
#[async_trait]
pub trait HostProbe: Send + Sync {
    /// Resolves with the STATUS body or the reason the host is unusable.
    async fn probe(&self, host_path: &Path) -> Result<HostStatus, String>;
}

/// Starts the host like a browser would, sends a protocol HELLO, and waits for the STATUS.
#[derive(Clone, Copy, Debug)]
pub struct ProcessHostProbe {
    /// How long the host gets to answer.
    pub timeout: Duration,
}

impl Default for ProcessHostProbe {
    fn default() -> Self {
        Self {
            timeout: HELLO_TIMEOUT,
        }
    }
}

fn hello_status(reply: &Value, id: &str) -> Result<HostStatus, String> {
    let status_of = |key: &str| {
        reply
            .get("status")
            .and_then(|status| status.get(key))
            .and_then(Value::as_str)
    };
    if reply.get("protocolVersion").and_then(Value::as_f64) == Some(1.0)
        && reply.get("type").and_then(Value::as_str) == Some("STATUS")
        && reply.get("replyTo").and_then(Value::as_str) == Some(id)
    {
        return match (status_of("hostVersion"), status_of("desktop")) {
            (Some(host_version), Some(desktop)) => Ok(HostStatus {
                host_version: host_version.to_owned(),
                desktop: desktop.to_owned(),
            }),
            _ => Err("Host answered HELLO with an invalid status".to_owned()),
        };
    }
    let kind = match reply.get("type") {
        Some(Value::String(kind)) => kind.clone(),
        Some(Value::Null) | None => "an invalid message".to_owned(),
        Some(other) => other.to_string(),
    };
    Err(format!("Host answered HELLO with {kind}"))
}

fn probe_blocking(host_path: &Path, timeout: Duration) -> Result<HostStatus, String> {
    let mut command = Command::new(host_path);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("Host failed to start: {error}"))?;
    let id = format!("probe-{}", child.id());
    let hello = json!({
        "protocolVersion": 1,
        "id": id,
        "type": "HELLO",
        "client": { "kind": "probe" },
    });
    let outcome = (|| {
        let frame = encode_frame(&hello, MAX_FRAME).ok_or("HELLO frame is too large")?;
        let (Some(mut stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
            return Err("Host did not provide its pipes".to_owned());
        };
        let (sender, receiver) = std::sync::mpsc::channel();
        // Detached: the reader ends when the killed host closes its output.
        std::thread::spawn(move || {
            let _ = sender.send(FrameReader::new(stdout, MAX_FRAME).next_frame());
        });
        // A host that exits at once closes the pipe: the HELLO write fails.
        if stdin
            .write_all(&frame)
            .and_then(|()| stdin.flush())
            .is_err()
        {
            return Err("Host closed its input before answering HELLO".to_owned());
        }
        match receiver.recv_timeout(timeout) {
            Ok(Ok(Some(Ok(reply)))) => hello_status(&reply, &id),
            Ok(Ok(Some(Err(_)))) => Err("Host answered with malformed JSON".to_owned()),
            Ok(Ok(None)) => Err("Host exited before answering HELLO".to_owned()),
            Ok(Err(error)) => Err(format!("Host failed while answering HELLO: {error}")),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                Err("Host did not answer HELLO in time".to_owned())
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                Err("Host exited before answering HELLO".to_owned())
            }
        }
    })();
    let _ = child.kill();
    let _ = child.wait();
    outcome
}

#[async_trait]
impl HostProbe for ProcessHostProbe {
    async fn probe(&self, host_path: &Path) -> Result<HostStatus, String> {
        let path = host_path.to_path_buf();
        let timeout = self.timeout;
        tokio::task::spawn_blocking(move || probe_blocking(&path, timeout))
            .await
            .map_err(|error| format!("Host probe was interrupted: {error}"))?
    }
}

/// A registry value that was replaced.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReplacedRegistration {
    /// Which browser's key.
    pub browser: BrowserFamily,
    /// The manifest path the key pointed at before.
    pub previous: String,
}

/// Result of [`ensure_native_host_registration`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RegistrationOutcome {
    /// Files and registry already match the plan.
    Unchanged,
    /// Manifests written and registry values updated.
    Registered {
        /// Existing registrations that pointed elsewhere (e.g. a legacy host).
        replaced: Vec<ReplacedRegistration>,
    },
    /// The host did not answer the probe; nothing was changed.
    ProbeFailed {
        /// Why the host is unusable.
        reason: String,
    },
}

/// Brings the registrations in line with `plan`. Nothing changes when they
/// already match; otherwise the host must answer a HELLO probe first, so a
/// working registration (e.g. a legacy host) is never replaced by a broken one.
/// Manifests are written before the registry values that point at them.
pub async fn ensure_native_host_registration(
    plan: &RegistrationPlan,
    registry: &dyn RegistryPort,
    host_path: &Path,
    probe: &dyn HostProbe,
) -> DesktopResult<RegistrationOutcome> {
    let mut current = Vec::with_capacity(plan.registry.len());
    for entry in &plan.registry {
        current.push(registry.read(&entry.key).await);
    }
    let mut files_match = true;
    for file in &plan.files {
        let on_disk = tokio::fs::read(&file.path).await.ok();
        files_match &= on_disk.as_deref() == Some(file.content.as_bytes());
    }
    if files_match
        && plan
            .registry
            .iter()
            .zip(&current)
            .all(|(entry, previous)| previous.as_deref() == Some(entry.value.as_str()))
    {
        return Ok(RegistrationOutcome::Unchanged);
    }
    if let Err(reason) = probe.probe(host_path).await {
        return Ok(RegistrationOutcome::ProbeFailed { reason });
    }
    for file in &plan.files {
        write_atomic_file(&file.path, file.content.as_bytes())?;
    }
    let mut replaced = Vec::new();
    for (entry, previous) in plan.registry.iter().zip(current) {
        if previous.as_deref() == Some(entry.value.as_str()) {
            continue;
        }
        registry.write(&entry.key, &entry.value).await?;
        if let Some(previous) = previous.filter(|previous| !previous.is_empty()) {
            replaced.push(ReplacedRegistration {
                browser: entry.browser,
                previous,
            });
        }
    }
    Ok(RegistrationOutcome::Registered { replaced })
}

/// Writes a plan without probing (development installer `--skip-probe`).
pub async fn apply_registration_plan(
    plan: &RegistrationPlan,
    registry: &dyn RegistryPort,
) -> DesktopResult<()> {
    for file in &plan.files {
        write_atomic_file(&file.path, file.content.as_bytes())?;
    }
    for entry in &plan.registry {
        registry.write(&entry.key, &entry.value).await?;
    }
    Ok(())
}

/// Stable diagnostics code of a packaged registration attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PackagedRegistrationCode {
    /// Manifests and registry values were written.
    Registered,
    /// Everything already matched.
    Unchanged,
    /// The bundled host did not answer the probe; nothing changed.
    ProbeFailed,
    /// `extension-ids.json` is missing, unreadable or invalid.
    IdsMissing,
    /// The bundled host executable is missing.
    Missing,
}

impl PackagedRegistrationCode {
    /// The diagnostics code (`NATIVE_HOST_REGISTERED`, ...).
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Registered => "NATIVE_HOST_REGISTERED",
            Self::Unchanged => "NATIVE_HOST_UNCHANGED",
            Self::ProbeFailed => "NATIVE_HOST_PROBE_FAILED",
            Self::IdsMissing => "NATIVE_HOST_IDS_MISSING",
            Self::Missing => "NATIVE_HOST_MISSING",
        }
    }
}

/// What [`register_packaged_native_host`] did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PackagedRegistrationResult {
    /// What happened.
    pub code: PackagedRegistrationCode,
    /// Browsers whose previous registration was replaced (`Registered` only).
    pub replaced: Option<Vec<BrowserFamily>>,
    /// Why registration did not happen (`IdsMissing` with a reason, `ProbeFailed`).
    pub reason: Option<String>,
}

impl PackagedRegistrationResult {
    fn code_only(code: PackagedRegistrationCode) -> Self {
        Self {
            code,
            replaced: None,
            reason: None,
        }
    }

    /// The diagnostics event for this result: `{ code, count }`, where `count` is
    /// the number of replaced registrations. The reason is not recorded.
    pub fn diagnostic(&self) -> Value {
        json!({
            "code": self.code.as_str(),
            "count": self.replaced.as_ref().map_or(0, Vec::len),
        })
    }
}

/// What [`register_packaged_native_host`] registers.
pub struct PackagedHost<'a> {
    /// The application's resources directory; the host lives in `<resources>/native-host`.
    pub resources_path: &'a Path,
    /// The native-host config directory the manifests are written to.
    pub config_dir: &'a Path,
    /// The user's home directory.
    pub home_dir: &'a Path,
}

/// Packaged Windows app, at every start: registers the bundled Rust host for the
/// configured store extensions (probe-gated, so an upgrade keeps a working
/// registration until the new host answers). Returns the diagnostics outcome.
pub async fn register_packaged_native_host(
    host: &PackagedHost<'_>,
    registry: &dyn RegistryPort,
    probe: &dyn HostProbe,
) -> DesktopResult<PackagedRegistrationResult> {
    let directory = host.resources_path.join("native-host");
    let host_path = directory.join(PACKAGED_HOST_FILE);
    if verify_host_path(&host_path, HostPlatform::Windows)
        .await
        .is_some()
    {
        return Ok(PackagedRegistrationResult::code_only(
            PackagedRegistrationCode::Missing,
        ));
    }
    let ids = tokio::fs::read(directory.join(EXTENSION_IDS_FILE))
        .await
        .ok()
        .and_then(|bytes| clipboard_manager_host::json::parse(&bytes).ok());
    let Some(ids) = ids.as_ref().map(ExtensionIds::from_json) else {
        return Ok(PackagedRegistrationResult::code_only(
            PackagedRegistrationCode::IdsMissing,
        ));
    };
    if let Some(reason) = validate_extension_ids(&ids) {
        return Ok(PackagedRegistrationResult {
            code: PackagedRegistrationCode::IdsMissing,
            replaced: None,
            reason: Some(reason),
        });
    }
    let plan = plan_registration(&PlanOptions {
        platform: HostPlatform::Windows,
        home_dir: host.home_dir,
        config_dir: host.config_dir,
        host_path: &host_path,
        ids: &ids,
    });
    Ok(
        match ensure_native_host_registration(&plan, registry, &host_path, probe).await? {
            RegistrationOutcome::Unchanged => {
                PackagedRegistrationResult::code_only(PackagedRegistrationCode::Unchanged)
            }
            RegistrationOutcome::ProbeFailed { reason } => PackagedRegistrationResult {
                code: PackagedRegistrationCode::ProbeFailed,
                replaced: None,
                reason: Some(reason),
            },
            RegistrationOutcome::Registered { replaced } => PackagedRegistrationResult {
                code: PackagedRegistrationCode::Registered,
                replaced: Some(replaced.into_iter().map(|entry| entry.browser).collect()),
                reason: None,
            },
        },
    )
}
