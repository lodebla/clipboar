use async_trait::async_trait;
use desktop_contracts::{
    ClipboardType, DesktopError, DesktopResult, HistoryPayload, HistoryThumbnail,
};
use desktop_platform::{drag::*, images::png_data_url};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};

struct Gate {
    entered: tokio::sync::Semaphore,
    release: tokio::sync::Semaphore,
}
impl Gate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            entered: tokio::sync::Semaphore::new(0),
            release: tokio::sync::Semaphore::new(0),
        })
    }
    async fn block(&self) {
        self.entered.add_permits(1);
        self.release.acquire().await.unwrap().forget();
    }
    async fn entered(&self) {
        self.entered.acquire().await.unwrap().forget();
    }
}
struct Repository {
    payload: Mutex<Option<HistoryPayload>>,
    thumbnail: Mutex<Option<HistoryThumbnail>>,
    reads: AtomicUsize,
    gate: Mutex<Option<Arc<Gate>>>,
}
#[async_trait]
impl DragRepository for Repository {
    async fn payload(&self, _: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        let gate = self.gate.lock().unwrap().take();
        if let Some(gate) = gate {
            gate.block().await;
        }
        Ok(self.payload.lock().unwrap().clone())
    }
    async fn thumbnail(&self, _: &str) -> DesktopResult<Option<HistoryThumbnail>> {
        Ok(self.thumbnail.lock().unwrap().clone())
    }
}
type DragCallback = Arc<dyn Fn(&Path) + Send + Sync>;
struct Native {
    gate: Mutex<Option<Arc<Gate>>>,
    paths: Mutex<Vec<PathBuf>>,
    callback: Mutex<Option<DragCallback>>,
    fail: bool,
}
#[async_trait]
impl NativeDragPort for Native {
    async fn start_drag(&self, file: &Path, _: &image::DynamicImage) -> DesktopResult<()> {
        self.paths.lock().unwrap().push(file.into());
        let callback = self.callback.lock().unwrap().clone();
        if let Some(callback) = callback {
            callback(file);
        }
        let gate = self.gate.lock().unwrap().take();
        if let Some(gate) = gate {
            gate.block().await;
        }
        if self.fail {
            Err(DesktopError::new("NATIVE_PRIVATE_FAILURE", "private"))
        } else {
            Ok(())
        }
    }
}
struct Fixture {
    root: tempfile::TempDir,
    service: Arc<ImageDragService>,
    repository: Arc<Repository>,
    native: Arc<Native>,
    bytes: Vec<u8>,
}
fn fixture(platform: DragPlatform, fail: bool) -> Fixture {
    use base64::Engine;
    let root = tempfile::tempdir().unwrap();
    let image = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        8,
        8,
        image::Rgba([1, 2, 3, 255]),
    ));
    let content = png_data_url(&image).unwrap();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(content.split_once(',').unwrap().1)
        .unwrap();
    let repository = Arc::new(Repository {
        payload: Mutex::new(Some(HistoryPayload {
            id: "clip".into(),
            clip_type: ClipboardType::Image,
            content: content.clone(),
            files: None,
        })),
        thumbnail: Mutex::new(Some(HistoryThumbnail {
            id: "clip".into(),
            data_url: content,
            width: 8,
            height: 8,
            format: "image/png".into(),
            byte_length: bytes.len(),
            media_revision: 1.0,
        })),
        reads: AtomicUsize::new(0),
        gate: Mutex::new(None),
    });
    let native = Arc::new(Native {
        gate: Mutex::new(None),
        paths: Mutex::new(Vec::new()),
        callback: Mutex::new(None),
        fail,
    });
    let service = Arc::new(ImageDragService::new(
        root.path().join("image-drag"),
        platform,
        repository.clone(),
        native.clone(),
    ));
    Fixture {
        root,
        service,
        repository,
        native,
        bytes,
    }
}
#[tokio::test]
async fn original_bytes_are_private_and_alive_until_native_completion_then_removed() {
    let f = fixture(DragPlatform::Linux, false);
    let expected = f.bytes.clone();
    *f.native.callback.lock().unwrap() = Some(Arc::new(move |file| {
        assert_eq!(std::fs::read(file).unwrap(), expected);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                std::fs::metadata(file.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
    }));
    let gate = Gate::new();
    *f.native.gate.lock().unwrap() = Some(gate.clone());
    f.service.initialize().unwrap();
    let dragging = {
        let service = f.service.clone();
        tokio::spawn(async move { service.start_image_drag("clip").await })
    };
    gate.entered().await;
    let path = f.native.paths.lock().unwrap()[0].clone();
    assert!(path.exists());
    gate.release.add_permits(1);
    dragging.await.unwrap().unwrap();
    assert!(!path.exists());
    f.service.stop().await.unwrap();
}
#[tokio::test]
async fn native_drag_failure_also_cleans_export_without_exposing_native_error() {
    let f = fixture(DragPlatform::Windows, true);
    f.service.initialize().unwrap();
    let error = f.service.start_image_drag("clip").await.unwrap_err();
    assert_eq!(error.code, "IMAGE_DRAG_FAILED");
    assert!(!error.message.contains("private"));
    assert!(!f.native.paths.lock().unwrap()[0].exists());
    f.service.stop().await.unwrap();
}
#[tokio::test]
async fn startup_sweeps_crash_exports_and_stop_removes_only_owned_directory() {
    let f = fixture(DragPlatform::Linux, false);
    let stale = f.root.path().join("image-drag/stale");
    std::fs::create_dir_all(&stale).unwrap();
    std::fs::write(stale.join("original.png"), &f.bytes).unwrap();
    std::fs::write(f.root.path().join("unrelated"), "keep").unwrap();
    f.service.initialize().unwrap();
    assert!(!stale.exists());
    f.service.stop().await.unwrap();
    assert!(!f.root.path().join("image-drag").exists());
    assert_eq!(
        std::fs::read_to_string(f.root.path().join("unrelated")).unwrap(),
        "keep"
    );
}
#[tokio::test]
async fn stop_nested_inside_native_loop_waits_instead_of_deleting_active_file() {
    let f = fixture(DragPlatform::Linux, false);
    let gate = Gate::new();
    *f.native.gate.lock().unwrap() = Some(gate.clone());
    f.service.initialize().unwrap();
    let dragging = {
        let service = f.service.clone();
        tokio::spawn(async move { service.start_image_drag("clip").await })
    };
    gate.entered().await;
    let stopping = {
        let service = f.service.clone();
        tokio::spawn(async move { service.stop().await })
    };
    tokio::task::yield_now().await;
    assert!(!stopping.is_finished());
    let path = f.native.paths.lock().unwrap()[0].clone();
    assert!(path.exists());
    gate.release.add_permits(1);
    dragging.await.unwrap().unwrap();
    stopping.await.unwrap().unwrap();
    assert!(!path.exists());
}
#[tokio::test]
async fn stop_drains_repository_read_without_ever_materializing_export() {
    let f = fixture(DragPlatform::Linux, false);
    let gate = Gate::new();
    *f.repository.gate.lock().unwrap() = Some(gate.clone());
    f.service.initialize().unwrap();
    let dragging = {
        let service = f.service.clone();
        tokio::spawn(async move { service.start_image_drag("clip").await })
    };
    gate.entered().await;
    let stopping = {
        let service = f.service.clone();
        tokio::spawn(async move { service.stop().await })
    };
    tokio::task::yield_now().await;
    assert!(!stopping.is_finished());
    assert!(f.native.paths.lock().unwrap().is_empty());
    gate.release.add_permits(1);
    assert_eq!(
        dragging.await.unwrap().unwrap_err().code,
        "IMAGE_DRAG_STOPPED"
    );
    stopping.await.unwrap().unwrap();
    assert!(f.native.paths.lock().unwrap().is_empty());
}
#[tokio::test]
async fn invalid_original_or_missing_thumbnail_is_rejected_before_export() {
    for mode in 0..7 {
        let f = fixture(DragPlatform::Linux, false);
        match mode {
            0 => {
                f.repository
                    .payload
                    .lock()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .content = "data:image/png;base64,YnJva2Vu".into()
            }
            1 => {
                f.repository.thumbnail.lock().unwrap().take();
            }
            2 => {
                f.repository
                    .thumbnail
                    .lock()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .data_url = "data:image/png;base64,YnJva2Vu".into()
            }
            3 => {
                f.repository.payload.lock().unwrap().take();
            }
            4 => {
                f.repository
                    .payload
                    .lock()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .clip_type = ClipboardType::Text
            }
            5 => {
                f.repository
                    .payload
                    .lock()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .content = "data:image/svg+xml;base64,PHN2Zz4=".into()
            }
            _ => {
                f.repository
                    .payload
                    .lock()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .content = "data:image/png;base64,%%%".into()
            }
        }
        f.service.initialize().unwrap();
        assert_eq!(
            f.service.start_image_drag("clip").await.unwrap_err().code,
            "IMAGE_DRAG_INVALID"
        );
        assert!(f.native.paths.lock().unwrap().is_empty());
        f.service.stop().await.unwrap();
    }
}
#[tokio::test]
async fn unsupported_platform_rejects_before_private_repository_read() {
    let f = fixture(DragPlatform::Unsupported, false);
    f.service.initialize().unwrap();
    assert_eq!(
        f.service.start_image_drag("clip").await.unwrap_err().code,
        "IMAGE_DRAG_UNSUPPORTED"
    );
    assert_eq!(f.repository.reads.load(Ordering::SeqCst), 0);
    f.service.stop().await.unwrap();
}
#[cfg(unix)]
#[test]
fn symlinked_private_root_is_refused_without_touching_target() {
    let f = fixture(DragPlatform::Linux, false);
    let target = f.root.path().join("other");
    std::fs::create_dir(&target).unwrap();
    std::fs::write(target.join("keep"), "keep").unwrap();
    std::os::unix::fs::symlink(&target, f.root.path().join("image-drag")).unwrap();
    assert_eq!(
        f.service.initialize().unwrap_err().code,
        "IMAGE_DRAG_DIRECTORY_INVALID"
    );
    assert_eq!(
        std::fs::read_to_string(target.join("keep")).unwrap(),
        "keep"
    );
}
