//! Native messaging host registration: ports
//! `tests/unit/electron/native-host-registration.test.ts`.
use async_trait::async_trait;
use desktop_contracts::DesktopResult;
use desktop_services::native_host::{
    BrowserFamily, ExtensionIds, HostPlatform, HostProbe, HostStatus, NATIVE_HOST_NAME,
    PackagedHost, PackagedRegistrationCode, PackagedRegistrationResult, PlanOptions,
    ProcessHostProbe, RegistrationOutcome, RegistryPort, ReplacedRegistration,
    apply_registration_plan, ensure_native_host_registration, plan_registration,
    register_packaged_native_host, registry_key, validate_extension_ids, verify_host_path,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

const CHROME_ID: &str = "abcdefghijklmnopabcdefghijklmnop";
const EDGE_ID: &str = "ponmlkjihgfedcbaponmlkjihgfedcba";
const FIREFOX_ID: &str = "clipboard-manager@lorenzo.dev";

#[derive(Default)]
struct MemoryRegistry {
    values: Mutex<BTreeMap<String, String>>,
}

impl MemoryRegistry {
    fn with(entries: &[(String, String)]) -> Self {
        Self {
            values: Mutex::new(entries.iter().cloned().collect()),
        }
    }
    fn snapshot(&self) -> BTreeMap<String, String> {
        self.values.lock().unwrap().clone()
    }
}

#[async_trait]
impl RegistryPort for MemoryRegistry {
    async fn read(&self, key: &str) -> Option<String> {
        self.values.lock().unwrap().get(key).cloned()
    }
    async fn write(&self, key: &str, value: &str) -> DesktopResult<()> {
        self.values
            .lock()
            .unwrap()
            .insert(key.to_owned(), value.to_owned());
        Ok(())
    }
    async fn remove(&self, key: &str) {
        self.values.lock().unwrap().remove(key);
    }
}

struct ScriptedProbe {
    result: Result<HostStatus, String>,
    calls: AtomicUsize,
}

impl ScriptedProbe {
    fn answering() -> Self {
        Self {
            result: Ok(HostStatus {
                host_version: "1".into(),
                desktop: "offline".into(),
            }),
            calls: AtomicUsize::new(0),
        }
    }
    fn failing(reason: &str) -> Self {
        Self {
            result: Err(reason.to_owned()),
            calls: AtomicUsize::new(0),
        }
    }
}

#[async_trait]
impl HostProbe for ScriptedProbe {
    async fn probe(&self, _host_path: &Path) -> Result<HostStatus, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        self.result.clone()
    }
}

fn all_ids() -> ExtensionIds {
    ExtensionIds {
        chrome: Some(CHROME_ID.into()),
        edge: Some(EDGE_ID.into()),
        firefox: Some(FIREFOX_ID.into()),
    }
}

// "validates extension ids per browser family and requires at least one"
#[test]
fn validates_extension_ids_per_browser_family() {
    assert_eq!(validate_extension_ids(&all_ids()), None);
    let uuid = ExtensionIds {
        firefox: Some("{12345678-1234-1234-1234-123456789abc}".into()),
        ..ExtensionIds::default()
    };
    assert_eq!(validate_extension_ids(&uuid), None);
    assert!(
        validate_extension_ids(&ExtensionIds::default())
            .unwrap()
            .contains("No browser")
    );
    let bad_chrome = ExtensionIds {
        chrome: Some("ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP".into()),
        ..ExtensionIds::default()
    };
    assert!(
        validate_extension_ids(&bad_chrome)
            .unwrap()
            .contains("Chrome")
    );
    let bad_edge = ExtensionIds {
        edge: Some("abcdefghijklmnopqrstuvwxyzabcdef".into()),
        ..ExtensionIds::default()
    };
    assert!(validate_extension_ids(&bad_edge).unwrap().contains("Edge"));
    let bad_firefox = ExtensionIds {
        firefox: Some("not an id".into()),
        ..ExtensionIds::default()
    };
    assert!(
        validate_extension_ids(&bad_firefox)
            .unwrap()
            .contains("Firefox")
    );
    // extension-ids.json: falsy entries are unset, truthy non-strings are reported.
    let parsed = ExtensionIds::from_json(&json!({ "chrome": "", "edge": null, "firefox": 5 }));
    assert_eq!(parsed.chrome, None);
    assert_eq!(parsed.edge, None);
    assert!(validate_extension_ids(&parsed).unwrap().contains("Firefox"));
}

// "registers Chrome, Edge, and Firefox under HKCU on Windows"
#[test]
fn windows_plan_registers_each_browser_under_hkcu() {
    let plan = plan_registration(&PlanOptions {
        platform: HostPlatform::Windows,
        home_dir: Path::new("/home/me"),
        config_dir: Path::new("/cfg"),
        host_path: Path::new("C:\\app\\clipboard-manager-host.exe"),
        ids: &all_ids(),
    });
    let keys: Vec<&str> = plan
        .registry
        .iter()
        .map(|entry| entry.key.as_str())
        .collect();
    assert_eq!(
        keys,
        vec![
            format!("HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\{NATIVE_HOST_NAME}"),
            format!("HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\{NATIVE_HOST_NAME}"),
            format!("HKCU\\Software\\Mozilla\\NativeMessagingHosts\\{NATIVE_HOST_NAME}"),
        ]
    );
    assert_eq!(plan.files.len(), 2);
    let chromium: Value = serde_json::from_str(&plan.files[0].content).unwrap();
    assert_eq!(chromium["name"], NATIVE_HOST_NAME);
    assert_eq!(chromium["path"], "C:\\app\\clipboard-manager-host.exe");
    assert_eq!(chromium["type"], "stdio");
    assert_eq!(
        chromium["allowed_origins"],
        json!([
            format!("chrome-extension://{CHROME_ID}/"),
            format!("chrome-extension://{EDGE_ID}/")
        ])
    );
    let firefox: Value = serde_json::from_str(&plan.files[1].content).unwrap();
    assert_eq!(firefox["allowed_extensions"], json!([FIREFOX_ID]));
    assert!(firefox.get("allowed_origins").is_none());
    // Indent-2 JSON with the oracle's key order and a trailing newline.
    assert!(
        plan.files[0]
            .content
            .starts_with("{\n  \"name\": \"com.lorenzo.clipboard_manager\",\n  \"description\"")
    );
    assert!(plan.files[0].content.ends_with("}\n"));
    // Both Chromium browsers and nothing else point at the shared manifest.
    assert_eq!(plan.registry[0].value, plan.registry[1].value);
    assert_ne!(plan.registry[0].value, plan.registry[2].value);
    assert_eq!(plan.registry[0].browser, BrowserFamily::Chrome);
    assert_eq!(plan.registry[2].value, plan.files[1].path.to_string_lossy());
}

// "writes <host-name>.json into each browser's per-user directory on Linux"
#[test]
fn linux_and_macos_plans_use_per_user_directories() {
    let ids = ExtensionIds {
        chrome: Some(CHROME_ID.into()),
        firefox: Some(FIREFOX_ID.into()),
        ..ExtensionIds::default()
    };
    let name = format!("{NATIVE_HOST_NAME}.json");
    let linux = plan_registration(&PlanOptions {
        platform: HostPlatform::Linux,
        home_dir: Path::new("/home/me"),
        config_dir: Path::new("/unused"),
        host_path: Path::new("/opt/host"),
        ids: &ids,
    });
    let paths: Vec<PathBuf> = linux.files.iter().map(|file| file.path.clone()).collect();
    assert_eq!(
        paths,
        vec![
            PathBuf::from(format!(
                "/home/me/.config/google-chrome/NativeMessagingHosts/{name}"
            )),
            PathBuf::from(format!("/home/me/.mozilla/native-messaging-hosts/{name}")),
        ]
    );
    assert!(linux.registry.is_empty());
    let macos = plan_registration(&PlanOptions {
        platform: HostPlatform::MacOs,
        home_dir: Path::new("/Users/me"),
        config_dir: Path::new("/unused"),
        host_path: Path::new("/opt/host"),
        ids: &all_ids(),
    });
    assert_eq!(macos.files.len(), 3);
    assert_eq!(
        macos.files[1].path,
        PathBuf::from(format!(
            "/Users/me/Library/Application Support/Microsoft Edge/NativeMessagingHosts/{name}"
        ))
    );
    // The Chromium manifest authorizes both Chromium extensions in both browser directories.
    assert_eq!(macos.files[0].content, macos.files[1].content);
    assert_eq!(HostPlatform::from_os_name("windows"), HostPlatform::Windows);
    assert_eq!(HostPlatform::from_os_name("macos"), HostPlatform::MacOs);
    assert_eq!(HostPlatform::from_os_name("freebsd"), HostPlatform::Linux);
    assert_eq!(
        registry_key(BrowserFamily::Edge),
        format!("HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\{NATIVE_HOST_NAME}")
    );
}

#[cfg(unix)]
fn write_executable(path: &Path, body: &str, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

// "rejects missing and relative hosts and checks executable bits on POSIX"
#[cfg(unix)]
#[tokio::test]
async fn verifies_host_paths() {
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("not-executable");
    write_executable(&script, "#!/bin/sh\n", 0o644);
    let host = dir.path().join("host");
    write_executable(&host, "#!/bin/sh\n", 0o755);
    let no_extension = dir.path().join("host-without-extension");
    write_executable(&no_extension, "MZ", 0o755);
    assert!(
        verify_host_path(Path::new("relative/host"), HostPlatform::Linux)
            .await
            .unwrap()
            .contains("absolute")
    );
    assert!(
        verify_host_path(&dir.path().join("missing"), HostPlatform::Linux)
            .await
            .unwrap()
            .contains("not found")
    );
    assert!(
        verify_host_path(dir.path(), HostPlatform::Linux)
            .await
            .unwrap()
            .contains("not a file")
    );
    assert!(
        verify_host_path(&script, HostPlatform::Linux)
            .await
            .unwrap()
            .contains("not executable")
    );
    assert_eq!(verify_host_path(&host, HostPlatform::Linux).await, None);
    assert!(
        verify_host_path(&no_extension, HostPlatform::Windows)
            .await
            .unwrap()
            .contains(".exe")
    );
}

/// A host that answers the HELLO with a STATUS for the probe's id.
#[cfg(unix)]
const ANSWERING_HOST: &str = r#"#!/bin/sh
len=$(dd bs=1 count=4 2>/dev/null | od -An -tu4 | tr -d ' ')
body=$(dd bs=1 count="$len" 2>/dev/null)
id=$(printf '%s' "$body" | sed 's/.*"id":"\([^"]*\)".*/\1/')
reply='{"protocolVersion":1,"id":"reply-1","type":"STATUS","replyTo":"'"$id"'","status":{"hostVersion":"1.0.0","desktop":"offline","mailbox":"available","profile":"none"}}'
n=${#reply}
printf "\\$(printf '%03o' $((n % 256)))\\$(printf '%03o' $((n / 256)))\\000\\000%s" "$reply"
"#;

// "proves the host with a HELLO probe and rejects a host that does not speak the protocol"
// (one test: it spawns processes, and script files must not be open while another thread forks)
#[cfg(unix)]
#[tokio::test]
async fn probe_proves_the_host_speaks_the_protocol() {
    let dir = tempfile::tempdir().unwrap();
    let good = dir.path().join("good");
    write_executable(&good, ANSWERING_HOST, 0o755);
    let impostor = dir.path().join("impostor");
    write_executable(&impostor, "#!/bin/sh\necho nope\n", 0o755);
    let wrong_reply = dir.path().join("wrong-reply");
    write_executable(
        &wrong_reply,
        &ANSWERING_HOST.replace("\"type\":\"STATUS\"", "\"type\":\"ERROR\""),
        0o755,
    );
    let silent = dir.path().join("silent");
    write_executable(&silent, "#!/bin/sh\nexec sleep 5\n", 0o755);

    let probe = ProcessHostProbe::default();
    let status = probe.probe(&good).await.unwrap();
    assert_eq!(status.host_version, "1.0.0");
    assert_eq!(status.desktop, "offline");
    assert!(probe.probe(&impostor).await.is_err());
    let rejected = probe.probe(&wrong_reply).await.unwrap_err();
    assert!(rejected.contains("ERROR"), "{rejected}");
    let impatient = ProcessHostProbe {
        timeout: Duration::from_millis(50),
    };
    assert!(
        impatient
            .probe(&silent)
            .await
            .unwrap_err()
            .contains("in time")
    );
    let missing = probe.probe(&dir.path().join("missing")).await.unwrap_err();
    assert!(missing.starts_with("Host failed to start"), "{missing}");
}

// "replaces a legacy registration only after the new host answers, and is idempotent"
#[tokio::test]
async fn registration_replaces_a_legacy_host_only_after_the_probe_and_is_idempotent() {
    let dir = tempfile::tempdir().unwrap();
    let config_dir = dir.path().join("cfg");
    let host = dir.path().join("clipboard-manager-host.exe");
    let ids = ExtensionIds {
        chrome: Some(CHROME_ID.into()),
        firefox: Some(FIREFOX_ID.into()),
        ..ExtensionIds::default()
    };
    let plan = plan_registration(&PlanOptions {
        platform: HostPlatform::Windows,
        home_dir: dir.path(),
        config_dir: &config_dir,
        host_path: &host,
        ids: &ids,
    });
    // Upgrade from the pre-desktop host: Chrome points at the old manifest.
    let legacy_manifest = dir
        .path()
        .join("legacy")
        .join("manifest.json")
        .to_string_lossy()
        .into_owned();
    let chrome_key = registry_key(BrowserFamily::Chrome);
    let firefox_key = registry_key(BrowserFamily::Firefox);
    let registry = MemoryRegistry::with(&[(chrome_key.clone(), legacy_manifest.clone())]);

    // A host that fails its probe changes nothing: the legacy registration keeps working.
    let failing = ScriptedProbe::failing("Host exited before answering HELLO");
    let failed = ensure_native_host_registration(&plan, &registry, &host, &failing)
        .await
        .unwrap();
    assert_eq!(
        failed,
        RegistrationOutcome::ProbeFailed {
            reason: "Host exited before answering HELLO".into()
        }
    );
    assert_eq!(
        registry.snapshot(),
        BTreeMap::from([(chrome_key.clone(), legacy_manifest.clone())])
    );
    assert!(!plan.files[0].path.exists());

    // The bundled host answers: manifests are written, keys point at them.
    let answering = ScriptedProbe::answering();
    let done = ensure_native_host_registration(&plan, &registry, &host, &answering)
        .await
        .unwrap();
    assert_eq!(
        done,
        RegistrationOutcome::Registered {
            replaced: vec![ReplacedRegistration {
                browser: BrowserFamily::Chrome,
                previous: legacy_manifest
            }]
        }
    );
    assert_eq!(
        registry.snapshot(),
        BTreeMap::from([
            (chrome_key, plan.registry[0].value.clone()),
            (firefox_key, plan.registry[1].value.clone()),
        ])
    );
    for file in &plan.files {
        assert_eq!(std::fs::read_to_string(&file.path).unwrap(), file.content);
    }

    // Next start: nothing to do, no probe needed.
    let idle = ScriptedProbe::answering();
    assert_eq!(
        ensure_native_host_registration(&plan, &registry, &host, &idle)
            .await
            .unwrap(),
        RegistrationOutcome::Unchanged
    );
    assert_eq!(idle.calls.load(Ordering::SeqCst), 0);

    // A tampered manifest is repaired.
    std::fs::write(&plan.files[0].path, "{}").unwrap();
    assert_eq!(
        ensure_native_host_registration(&plan, &registry, &host, &answering)
            .await
            .unwrap(),
        RegistrationOutcome::Registered {
            replaced: Vec::new()
        }
    );
    assert_eq!(
        std::fs::read_to_string(&plan.files[0].path).unwrap(),
        plan.files[0].content
    );
}

// "registers the packaged host for the build's extension ids, or reports why not"
#[tokio::test]
async fn packaged_registration_reports_each_outcome() {
    let resources = tempfile::tempdir().unwrap();
    let home = tempfile::tempdir().unwrap();
    let config_dir = resources.path().join("cfg");
    let registry = MemoryRegistry::default();
    let probe = ScriptedProbe::answering();
    let host = PackagedHost {
        resources_path: resources.path(),
        config_dir: &config_dir,
        home_dir: home.path(),
    };
    let run = || register_packaged_native_host(&host, &registry, &probe);
    assert_eq!(
        run().await.unwrap(),
        result(PackagedRegistrationCode::Missing)
    );
    let directory = resources.path().join("native-host");
    std::fs::create_dir_all(&directory).unwrap();
    std::fs::write(directory.join("clipboard-manager-host.exe"), "MZ").unwrap();
    assert_eq!(
        run().await.unwrap(),
        result(PackagedRegistrationCode::IdsMissing)
    );
    std::fs::write(directory.join("extension-ids.json"), "{}").unwrap();
    let missing_ids = run().await.unwrap();
    assert_eq!(missing_ids.code, PackagedRegistrationCode::IdsMissing);
    assert!(missing_ids.reason.unwrap().contains("No browser"));
    std::fs::write(
        directory.join("extension-ids.json"),
        json!({ "edge": EDGE_ID, "firefox": FIREFOX_ID }).to_string(),
    )
    .unwrap();
    let registered = run().await.unwrap();
    assert_eq!(registered.code, PackagedRegistrationCode::Registered);
    assert_eq!(registered.replaced, Some(Vec::new()));
    assert_eq!(
        registered.diagnostic(),
        json!({ "code": "NATIVE_HOST_REGISTERED", "count": 0 })
    );
    let keys: Vec<String> = registry.snapshot().into_keys().collect();
    let mut expected = vec![
        registry_key(BrowserFamily::Edge),
        registry_key(BrowserFamily::Firefox),
    ];
    expected.sort();
    assert_eq!(keys, expected);
    assert_eq!(
        run().await.unwrap(),
        result(PackagedRegistrationCode::Unchanged)
    );

    let broken = ScriptedProbe::failing("Host did not answer HELLO in time");
    let other_registry = MemoryRegistry::default();
    let failed = register_packaged_native_host(&host, &other_registry, &broken)
        .await
        .unwrap();
    assert_eq!(failed.code, PackagedRegistrationCode::ProbeFailed);
    assert_eq!(
        failed.reason.as_deref(),
        Some("Host did not answer HELLO in time")
    );
    assert!(other_registry.snapshot().is_empty());
}

fn result(code: PackagedRegistrationCode) -> PackagedRegistrationResult {
    PackagedRegistrationResult {
        code,
        replaced: None,
        reason: None,
    }
}

// applyRegistrationPlan (development installer --skip-probe): files and values without a probe.
#[tokio::test]
async fn applying_a_plan_writes_files_and_registry_values() {
    let dir = tempfile::tempdir().unwrap();
    let ids = ExtensionIds {
        chrome: Some(CHROME_ID.into()),
        ..ExtensionIds::default()
    };
    let plan = plan_registration(&PlanOptions {
        platform: HostPlatform::Windows,
        home_dir: dir.path(),
        config_dir: &dir.path().join("cfg"),
        host_path: &dir.path().join("host.exe"),
        ids: &ids,
    });
    let registry = MemoryRegistry::default();
    apply_registration_plan(&plan, &registry).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(&plan.files[0].path).unwrap(),
        plan.files[0].content
    );
    assert_eq!(registry.snapshot().len(), 1);
    registry.remove(&plan.registry[0].key).await;
    assert!(registry.snapshot().is_empty());
}

/// What every `RegistryPort` does with the default value of one key.
async fn assert_registry_port_contract(registry: &dyn RegistryPort, key: &str) {
    assert_eq!(registry.read(key).await, None, "absent key");
    registry.remove(key).await;
    registry
        .write(key, r"C:\Users\me\AppData\Local\m.json")
        .await
        .unwrap();
    assert_eq!(
        registry.read(key).await.as_deref(),
        Some(r"C:\Users\me\AppData\Local\m.json")
    );
    // Overwrites; a non-ASCII profile path reads back unchanged.
    registry
        .write(key, r"C:\Users\Zoë Ünal\AppData\Local\m.json")
        .await
        .unwrap();
    assert_eq!(
        registry.read(key).await.as_deref(),
        Some(r"C:\Users\Zoë Ünal\AppData\Local\m.json")
    );
    registry.remove(key).await;
    assert_eq!(registry.read(key).await, None, "removed key");
    registry.remove(key).await;
}

#[tokio::test]
async fn memory_registry_keeps_the_port_contract() {
    let registry = MemoryRegistry::default();
    assert_registry_port_contract(&registry, &registry_key(BrowserFamily::Firefox)).await;
}

/// The real registry, under a scratch `HKCU\Software\ClipboarRegistryPortTest-<uuid>` tree.
#[cfg(windows)]
mod windows_registry_port {
    use super::assert_registry_port_contract;
    use desktop_services::native_host::{NATIVE_HOST_NAME, RegistryPort, WindowsRegistry};
    use windows_registry::{CURRENT_USER, Type};

    struct ScratchTree(String);

    impl ScratchTree {
        fn new() -> Self {
            Self(format!(
                r"Software\ClipboarRegistryPortTest-{}",
                uuid::Uuid::new_v4()
            ))
        }
        /// A host key two levels below the scratch root, so `write` must create parents.
        fn host_path(&self) -> String {
            format!(r"{}\NativeMessagingHosts\{NATIVE_HOST_NAME}", self.0)
        }
        fn host_key(&self) -> String {
            format!(r"HKCU\{}", self.host_path())
        }
    }

    impl Drop for ScratchTree {
        fn drop(&mut self) {
            let _ = CURRENT_USER.remove_tree(&self.0);
        }
    }

    #[tokio::test]
    async fn windows_registry_keeps_the_port_contract() {
        let scratch = ScratchTree::new();
        assert_registry_port_contract(&WindowsRegistry, &scratch.host_key()).await;
        assert!(
            CURRENT_USER.open(scratch.host_path()).is_err(),
            "remove deletes the key itself"
        );
    }

    #[tokio::test]
    async fn windows_registry_writes_only_a_reg_sz_default_value() {
        let scratch = ScratchTree::new();
        WindowsRegistry
            .write(&scratch.host_key(), r"C:\m.json")
            .await
            .unwrap();
        let key = CURRENT_USER.open(scratch.host_path()).unwrap();
        assert_eq!(key.get_type("").unwrap(), Type::String);
        assert_eq!(key.get_string("").unwrap(), r"C:\m.json");
        let values: Vec<String> = key.values().unwrap().map(|(name, _)| name).collect();
        assert_eq!(values, vec![String::new()], "only the default value");
        assert_eq!(key.keys().unwrap().count(), 0, "no subkey");
    }

    #[tokio::test]
    async fn windows_registry_reads_only_a_non_empty_reg_sz_default_value() {
        let scratch = ScratchTree::new();
        let key = CURRENT_USER.create(scratch.host_path()).unwrap();
        assert_eq!(WindowsRegistry.read(&scratch.host_key()).await, None, "no default value");
        key.set_string("other", r"C:\m.json").unwrap();
        assert_eq!(WindowsRegistry.read(&scratch.host_key()).await, None, "named value only");
        key.set_expand_string("", r"%LOCALAPPDATA%\m.json").unwrap();
        assert_eq!(WindowsRegistry.read(&scratch.host_key()).await, None, "REG_EXPAND_SZ");
        key.set_u32("", 1).unwrap();
        assert_eq!(WindowsRegistry.read(&scratch.host_key()).await, None, "REG_DWORD");
        key.set_string("", "  ").unwrap();
        assert_eq!(WindowsRegistry.read(&scratch.host_key()).await, None, "blank");
        key.set_string("", r" C:\m.json ").unwrap();
        assert_eq!(
            WindowsRegistry.read(&scratch.host_key()).await.as_deref(),
            Some(r"C:\m.json"),
            "trimmed"
        );
    }

    #[tokio::test]
    async fn windows_registry_touches_only_hkcu() {
        let error = WindowsRegistry
            .write(r"HKLM\Software\ClipboarRegistryPortTest", r"C:\m.json")
            .await
            .unwrap_err();
        assert_eq!(error.code, "IO");
        assert!(!error.message.contains("m.json"), "no value in the error");
        assert_eq!(WindowsRegistry.read(r"HKLM\Software\Microsoft").await, None);
    }
}
