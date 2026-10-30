use async_trait::async_trait;
use desktop_contracts::{DesktopError, DesktopResult};
use desktop_platform::app_icons::{
    APP_ICON_PIXELS, AppIconLookup, AppIconService, MAX_CACHED_APP_ICONS, ReferencedExecutables,
    SystemAppIconLookup, get_file_icon_with_windows_path_fallback,
};
use desktop_platform::images::{decode_data_url, png_data_url};
use image::{DynamicImage, GenericImageView, Rgba, RgbaImage};
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct References(Mutex<HashSet<String>>);

#[async_trait]
impl ReferencedExecutables for References {
    async fn referenced_executables(&self) -> DesktopResult<HashSet<String>> {
        Ok(self.0.lock().unwrap().clone())
    }
}

type Render = dyn Fn(&str) -> DesktopResult<Option<DynamicImage>> + Send + Sync;
struct Lookup {
    paths: Mutex<Vec<String>>,
    render: Box<Render>,
}
impl AppIconLookup for Lookup {
    fn get_file_icon(&self, executable: &str) -> DesktopResult<Option<DynamicImage>> {
        self.paths.lock().unwrap().push(executable.to_owned());
        (self.render)(executable)
    }
}

fn solid(width: u32, height: u32) -> DynamicImage {
    DynamicImage::ImageRgba8(RgbaImage::from_pixel(
        width,
        height,
        Rgba([25, 96, 200, 255]),
    ))
}

fn setup_with(
    names: &[&str],
    render: impl Fn(&str) -> DesktopResult<Option<DynamicImage>> + Send + Sync + 'static,
) -> (Arc<AppIconService>, Arc<Lookup>, Arc<References>) {
    let references = Arc::new(References(Mutex::new(
        names.iter().map(|name| (*name).to_owned()).collect(),
    )));
    let lookup = Arc::new(Lookup {
        paths: Mutex::new(Vec::new()),
        render: Box::new(render),
    });
    let service = Arc::new(AppIconService::new(
        references.clone(),
        lookup.clone(),
        1_000,
    ));
    (service, lookup, references)
}

fn setup(names: &[&str]) -> (Arc<AppIconService>, Arc<Lookup>, Arc<References>) {
    setup_with(names, |_| Ok(Some(solid(32, 32))))
}

// TS: resolves only executables that history references.
#[tokio::test]
async fn resolves_only_executables_that_history_references() {
    let (service, lookup, _) = setup(&["C:/Apps/notepad.exe"]);
    assert!(
        service
            .get_icon("C:/Windows/System32/cmd.exe")
            .await
            .unwrap()
            .is_none()
    );
    assert!(lookup.paths.lock().unwrap().is_empty());
    let value = service
        .get_icon("C:/Apps/notepad.exe")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(value, png_data_url(&solid(32, 32)).unwrap());
    assert_eq!(
        decode_data_url(&value).unwrap().to_rgba8(),
        solid(32, 32).to_rgba8()
    );
}

// TS: retries Windows extended executable paths in shell-compatible form.
#[test]
fn retries_windows_extended_executable_paths_in_shell_compatible_form() {
    let mut paths = Vec::new();
    let icon = get_file_icon_with_windows_path_fallback(r"\\?\C:\Apps\editor.exe", |path| {
        paths.push(path.to_owned());
        if path.starts_with(r"\\?\") {
            Err(DesktopError::new(
                "APP_ICON_UNAVAILABLE",
                "unsupported extended path",
            ))
        } else {
            Ok(Some(solid(32, 32)))
        }
    })
    .unwrap()
    .unwrap();
    assert_eq!(paths, [r"\\?\C:\Apps\editor.exe", r"C:\Apps\editor.exe"]);
    assert_eq!(icon.to_rgba8(), solid(32, 32).to_rgba8());
}

// TS: caches each executable's icon in memory until cleared.
#[tokio::test]
async fn caches_each_executables_icon_in_memory_until_cleared() {
    let (service, lookup, _) = setup(&["C:/Apps/notepad.exe"]);
    let first = service.get_icon("C:/Apps/notepad.exe").await.unwrap();
    assert_eq!(
        first,
        service.get_icon("C:/Apps/notepad.exe").await.unwrap()
    );
    assert_eq!(lookup.paths.lock().unwrap().len(), 1);
    service.clear();
    assert_eq!(
        first,
        service.get_icon("C:/Apps/notepad.exe").await.unwrap()
    );
    assert_eq!(lookup.paths.lock().unwrap().len(), 2);
}

// TS: stops serving an icon once no clip references the executable.
#[tokio::test]
async fn stops_serving_an_icon_once_no_clip_references_the_executable() {
    let (service, _, references) = setup(&["C:/Apps/notepad.exe"]);
    assert!(
        service
            .get_icon("C:/Apps/notepad.exe")
            .await
            .unwrap()
            .is_some()
    );
    references.0.lock().unwrap().clear();
    assert!(
        service
            .get_icon("C:/Apps/notepad.exe")
            .await
            .unwrap()
            .is_none()
    );
}

// TS: reduces large icons to the bounded raster.
#[tokio::test]
async fn reduces_large_icons_to_the_bounded_raster() {
    let (service, _, _) = setup_with(&["C:/Apps/paint.exe"], |_| Ok(Some(solid(256, 256))));
    let value = service
        .get_icon("C:/Apps/paint.exe")
        .await
        .unwrap()
        .unwrap();
    let image = decode_data_url(&value).unwrap();
    assert_eq!(image.dimensions(), (APP_ICON_PIXELS, APP_ICON_PIXELS));
    assert_eq!(image.to_rgba8(), solid(32, 32).to_rgba8());
}

// TS: answers null for empty, oversized or failing icon lookups.
#[tokio::test]
async fn answers_none_for_empty_oversized_or_failing_icon_lookups() {
    let (empty, _, _) = setup_with(&["a.exe"], |_| Ok(Some(solid(0, 0))));
    assert!(empty.get_icon("a.exe").await.unwrap().is_none());
    let (oversized, _, _) = setup_with(&["b.exe"], |_| {
        let mut state = 0xa341_316c_u32;
        Ok(Some(DynamicImage::ImageRgba8(RgbaImage::from_fn(
            16,
            16,
            |_, _| {
                let mut pixel = [0; 4];
                for channel in &mut pixel {
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    *channel = state as u8;
                }
                Rgba(pixel)
            },
        ))))
    });
    assert!(oversized.get_icon("b.exe").await.unwrap().is_none());
    let (failing, _, _) = setup_with(&["c.exe"], |_| {
        Err(DesktopError::new("APP_ICON_UNAVAILABLE", "no icon"))
    });
    assert!(failing.get_icon("c.exe").await.unwrap().is_none());
}

// TS: keeps at most the bounded number of icons, dropping the least recently used.
#[tokio::test]
async fn keeps_at_most_the_bounded_number_of_icons_dropping_the_least_recently_used() {
    let names: Vec<String> = (0..MAX_CACHED_APP_ICONS + 1)
        .map(|index| format!("app-{index}.exe"))
        .collect();
    let borrowed: Vec<&str> = names.iter().map(String::as_str).collect();
    let (service, lookup, _) = setup(&borrowed);
    for name in &names {
        assert!(service.get_icon(name).await.unwrap().is_some());
    }
    assert!(service.get_icon(&names[1]).await.unwrap().is_some());
    assert_eq!(lookup.paths.lock().unwrap().len(), names.len());
    assert!(service.get_icon(&names[0]).await.unwrap().is_some());
    assert_eq!(lookup.paths.lock().unwrap().len(), names.len() + 1);
}

#[tokio::test]
async fn failures_are_cached_and_clear_allows_a_new_lookup() {
    let (service, lookup, _) = setup_with(&["missing.exe"], |_| {
        Err(DesktopError::new("APP_ICON_UNAVAILABLE", "not available"))
    });
    for _ in 0..3 {
        assert!(service.get_icon("missing.exe").await.unwrap().is_none());
    }
    assert_eq!(lookup.paths.lock().unwrap().len(), 1);
    service.clear();
    assert!(service.get_icon("missing.exe").await.unwrap().is_none());
    assert_eq!(lookup.paths.lock().unwrap().len(), 2);
}

#[test]
fn retries_unc_and_normalized_paths_after_empty_or_failing_lookups() {
    for (source, expected) in [
        (r"\\?\UNC\server\share\app.exe", r"\\server\share\app.exe"),
        (r"C:/Apps/old/../editor.exe", r"C:\Apps\editor.exe"),
    ] {
        let mut paths = Vec::new();
        let icon = get_file_icon_with_windows_path_fallback(source, |path| {
            paths.push(path.to_owned());
            Ok((path == expected).then(|| solid(16, 16)))
        })
        .unwrap()
        .unwrap();
        assert_eq!(paths, [source, expected]);
        assert_eq!(icon.dimensions(), (16, 16));
    }
    assert!(
        get_file_icon_with_windows_path_fallback("missing.exe", |_| Ok(None))
            .unwrap()
            .is_none()
    );
    let error = get_file_icon_with_windows_path_fallback("missing.exe", |_| {
        Err(DesktopError::invalid("lookup failed"))
    })
    .unwrap_err();
    assert_eq!(error.code, "APP_ICON_UNAVAILABLE");
}

#[tokio::test]
async fn rechecks_current_references_after_an_in_flight_lookup() {
    let started = Arc::new(tokio::sync::Notify::new());
    let (release, wait) = std::sync::mpsc::channel();
    let wait = Mutex::new(wait);
    let signal = started.clone();
    let (service, lookup, references) = setup_with(&["editor.exe"], move |_| {
        signal.notify_one();
        wait.lock().unwrap().recv().unwrap();
        Ok(Some(solid(16, 16)))
    });
    let task = tokio::spawn(async move { service.get_icon("editor.exe").await });
    started.notified().await;
    references.0.lock().unwrap().clear();
    release.send(()).unwrap();
    assert!(task.await.unwrap().unwrap().is_none());
    assert_eq!(lookup.paths.lock().unwrap().len(), 1);
}

#[cfg(not(windows))]
#[test]
fn native_lookup_fails_closed_on_unsupported_platforms() {
    let lookup = SystemAppIconLookup::new().unwrap();
    assert!(lookup.get_file_icon("/usr/bin/editor").unwrap().is_none());
}

#[cfg(windows)]
#[test]
fn native_windows_lookup_rasterizes_an_executable_icon_to_png() {
    let lookup = SystemAppIconLookup::new().unwrap();
    let executable = std::env::current_exe().unwrap();
    let icon = lookup
        .get_file_icon(&desktop_contracts::native_string(
            &executable.to_string_lossy(),
        ))
        .unwrap()
        .unwrap();
    assert_eq!(icon.dimensions(), (32, 32));
    let decoded = decode_data_url(&png_data_url(&icon).unwrap())
        .unwrap()
        .to_rgba8();
    assert!(decoded.pixels().any(|pixel| pixel[3] != 0));
}
