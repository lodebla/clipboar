#[cfg(not(windows))]
use desktop_contracts::DesktopResult;
use desktop_services::native_host::{
    apply_registration_plan, plan_registration, validate_extension_ids, verify_host_path,
    ExtensionIds, HostPlatform, HostProbe, PlanOptions, ProcessHostProbe, HELLO_TIMEOUT,
};
#[cfg(not(windows))]
use desktop_services::native_host::RegistryPort;
#[cfg(windows)]
use desktop_services::native_host::WindowsRegistry;
use desktop_sync::endpoint::{native_host_config_dir, resolve_path, EndpointPlatform};
use std::{
    collections::HashMap,
    error::Error,
    path::{Path, PathBuf},
};

#[cfg(not(windows))]
#[derive(Default)]
struct NoRegistry;

#[cfg(not(windows))]
#[async_trait::async_trait]
impl RegistryPort for NoRegistry {
    async fn read(&self, _key: &str) -> Option<String> {
        None
    }

    async fn write(&self, _key: &str, _value: &str) -> DesktopResult<()> {
        Ok(())
    }

    async fn remove(&self, _key: &str) {}
}

struct Options {
    ids: ExtensionIds,
    host: Option<PathBuf>,
    config_dir: Option<PathBuf>,
    dry_run: bool,
    skip_probe: bool,
}

fn usage() -> &'static str {
    "Usage: register-native-host --chrome <id> [--edge <id>] [--firefox [<gecko-id>]] [--host <path>] [--config-dir <dir>] [--dry-run] [--skip-probe]"
}

fn default_firefox_extension_id() -> Result<String, Box<dyn Error>> {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../");
    let manifest: serde_json::Value = serde_json::from_slice(&std::fs::read(
        repo.join("src-bex/manifest.json"),
    )?)?;
    manifest
        .pointer("/firefox/browser_specific_settings/gecko/id")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "Firefox extension id is missing from src-bex/manifest.json".into())
}

fn parse_arguments(args: &[String]) -> Result<Options, Box<dyn Error>> {
    let mut options = Options {
        ids: ExtensionIds::default(),
        host: None,
        config_dir: None,
        dry_run: false,
        skip_probe: false,
    };
    let mut index = 0;
    while index < args.len() {
        let option = args[index].as_str();
        let next = |index: &mut usize| -> Result<String, Box<dyn Error>> {
            let value = args
                .get(*index + 1)
                .filter(|value| !value.starts_with("--"))
                .ok_or_else(|| format!("{option} needs a value"))?;
            *index += 1;
            Ok(value.clone())
        };
        match option {
            "--chrome" => options.ids.chrome = Some(next(&mut index)?),
            "--edge" => options.ids.edge = Some(next(&mut index)?),
            "--firefox" => {
                options.ids.firefox = Some(match args.get(index + 1) {
                    Some(value) if !value.starts_with("--") => {
                        index += 1;
                        value.clone()
                    }
                    _ => default_firefox_extension_id()?,
                });
            }
            "--host" => options.host = Some(PathBuf::from(next(&mut index)?)),
            "--config-dir" => options.config_dir = Some(PathBuf::from(next(&mut index)?)),
            "--dry-run" => options.dry_run = true,
            "--skip-probe" => options.skip_probe = true,
            "--help" | "-h" => return Err(usage().into()),
            _ => return Err(format!("Unknown argument: {option}\n{}", usage()).into()),
        }
        index += 1;
    }
    Ok(options)
}

#[cfg(windows)]
fn registry() -> WindowsRegistry {
    WindowsRegistry
}

#[cfg(not(windows))]
fn registry() -> NoRegistry {
    NoRegistry
}

async fn run() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let options = parse_arguments(&args)?;
    if let Some(reason) = validate_extension_ids(&options.ids) {
        return Err(format!("{reason} (use --chrome <id>, --edge <id>, or --firefox [<id>])").into());
    }

    let platform = HostPlatform::current();
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or("Cannot determine the current user's home directory")?;
    let cwd = std::env::current_dir()?;
    let host_default = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../dist/native-host")
        .join(if platform == HostPlatform::Windows {
            "clipboard-manager-host.exe"
        } else {
            "clipboard-manager-host"
        });
    let host_path = resolve_path(
        options.host.as_deref().unwrap_or(&host_default),
        &cwd,
    );
    if let Some(reason) = verify_host_path(&host_path, platform).await {
        return Err(reason.into());
    }

    let environment: HashMap<String, String> = std::env::vars().collect();
    let endpoint_platform = if platform == HostPlatform::Windows {
        EndpointPlatform::Windows
    } else {
        EndpointPlatform::Unix
    };
    let default_config = native_host_config_dir(endpoint_platform, &environment, &home, &cwd);
    let config_dir = resolve_path(
        options.config_dir.as_deref().unwrap_or(&default_config),
        &cwd,
    );
    let plan = plan_registration(&PlanOptions {
        platform,
        home_dir: &home,
        config_dir: &config_dir,
        host_path: &host_path,
        ids: &options.ids,
    });

    for file in &plan.files {
        println!(
            "{} {}",
            if options.dry_run { "Would write" } else { "Writing" },
            file.path.display()
        );
    }
    for entry in &plan.registry {
        println!(
            "{} {}",
            if options.dry_run { "Would register" } else { "Registering" },
            entry.key
        );
    }

    if !options.dry_run {
        apply_registration_plan(&plan, &registry()).await?;
    }
    if !options.skip_probe {
        let status = ProcessHostProbe {
            timeout: HELLO_TIMEOUT,
        }
        .probe(&host_path)
        .await
        .map_err(|reason| format!("Native host HELLO probe failed: {reason}"))?;
        println!(
            "HELLO probe OK: host {}, desktop {}",
            status.host_version, status.desktop
        );
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("Native host installation failed: {error}");
        std::process::exit(1);
    }
}
