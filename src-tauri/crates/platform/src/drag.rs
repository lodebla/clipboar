use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use desktop_contracts::{
    ClipboardType, DesktopError, DesktopResult, HistoryPayload, HistoryThumbnail,
};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

#[async_trait]
pub trait DragRepository: Send + Sync {
    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>>;
    async fn thumbnail(&self, id: &str) -> DesktopResult<Option<HistoryThumbnail>>;
}
#[async_trait]
pub trait NativeDragPort: Send + Sync {
    /// Must resolve only when the OS drag loop ends, not when dispatch to the
    /// GUI thread is acknowledged. Plaintext export lifetime depends on this.
    async fn start_drag(&self, file: &Path, icon: &image::DynamicImage) -> DesktopResult<()>;
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DragPlatform {
    Windows,
    Linux,
    Unsupported,
}
impl DragPlatform {
    pub fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else {
            Self::Unsupported
        }
    }
}
struct DragState {
    ready: bool,
    stopped: bool,
    active: bool,
}
pub struct ImageDragService {
    root: PathBuf,
    platform: DragPlatform,
    repository: Arc<dyn DragRepository>,
    native: Arc<dyn NativeDragPort>,
    state: Mutex<DragState>,
    active: tokio::sync::watch::Sender<bool>,
}
fn error(code: &'static str) -> DesktopError {
    DesktopError::new(code, code)
}
impl ImageDragService {
    /// `root` is the app-owned `<userData>/image-drag`, never request data.
    pub fn new(
        root: PathBuf,
        platform: DragPlatform,
        repository: Arc<dyn DragRepository>,
        native: Arc<dyn NativeDragPort>,
    ) -> Self {
        let (active, _) = tokio::sync::watch::channel(false);
        Self {
            root,
            platform,
            repository,
            native,
            state: Mutex::new(DragState {
                ready: false,
                stopped: false,
                active: false,
            }),
            active,
        }
    }
    fn assert_private_root(&self) -> DesktopResult<()> {
        match std::fs::symlink_metadata(&self.root) {
            Ok(info) if !info.is_dir() || info.file_type().is_symlink() => {
                Err(error("IMAGE_DRAG_DIRECTORY_INVALID"))
            }
            Ok(_) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(error("IMAGE_DRAG_DIRECTORY_INVALID")),
        }
    }
    pub fn initialize(&self) -> DesktopResult<()> {
        let mut state = self.state.lock().expect("drag state mutex");
        if state.stopped || state.active {
            return Err(error("IMAGE_DRAG_STOPPED"));
        }
        self.assert_private_root()?;
        if self.root.exists() {
            std::fs::remove_dir_all(&self.root)
                .map_err(|_| error("IMAGE_DRAG_DIRECTORY_INVALID"))?;
        }
        private_directory(&self.root, true)?;
        state.ready = true;
        Ok(())
    }
    pub async fn start_image_drag(&self, id: &str) -> DesktopResult<()> {
        {
            let mut state = self.state.lock().expect("drag state mutex");
            if state.stopped || !state.ready {
                return Err(error("IMAGE_DRAG_STOPPED"));
            }
            // Reject platforms whose native API has no completion callback
            // before any private repository read/decryption can begin.
            if self.platform == DragPlatform::Unsupported {
                return Err(error("IMAGE_DRAG_UNSUPPORTED"));
            }
            if state.active {
                return Err(error("IMAGE_DRAG_BUSY"));
            }
            state.active = true;
            self.active.send_replace(true);
        }
        struct Active<'a>(&'a ImageDragService);
        impl Drop for Active<'_> {
            fn drop(&mut self) {
                self.0.state.lock().expect("drag state mutex").active = false;
                self.0.active.send_replace(false);
            }
        }
        let _active = Active(self);
        self.drag(id).await
    }
    async fn drag(&self, id: &str) -> DesktopResult<()> {
        let (payload, thumbnail) =
            tokio::join!(self.repository.payload(id), self.repository.thumbnail(id));
        if self.state.lock().expect("drag state mutex").stopped {
            return Err(error("IMAGE_DRAG_STOPPED"));
        }
        let payload = payload
            .map_err(|_| error("IMAGE_DRAG_INVALID"))?
            .filter(|payload| payload.id == id && payload.clip_type == ClipboardType::Image)
            .ok_or_else(|| error("IMAGE_DRAG_INVALID"))?;
        let thumbnail = thumbnail
            .map_err(|_| error("IMAGE_DRAG_INVALID"))?
            .filter(|thumbnail| thumbnail.id == id)
            .ok_or_else(|| error("IMAGE_DRAG_INVALID"))?;
        let (mime, encoded) = payload
            .content
            .strip_prefix("data:image/")
            .and_then(|value| value.split_once(";base64,"))
            .ok_or_else(|| error("IMAGE_DRAG_INVALID"))?;
        let extension = match mime {
            "png" => "png",
            "jpeg" | "jpg" => "jpg",
            "webp" => "webp",
            "gif" => "gif",
            "bmp" => "bmp",
            "x-icon" | "vnd.microsoft.icon" => "ico",
            _ => return Err(error("IMAGE_DRAG_INVALID")),
        };
        if encoded.is_empty() || !encoded.len().is_multiple_of(4) {
            return Err(error("IMAGE_DRAG_INVALID"));
        }
        let bytes = Zeroizing::new(
            STANDARD
                .decode(encoded)
                .map_err(|_| error("IMAGE_DRAG_INVALID"))?,
        );
        let original = image::load_from_memory(&bytes).map_err(|_| error("IMAGE_DRAG_INVALID"))?;
        if original.width() == 0 || original.height() == 0 {
            return Err(error("IMAGE_DRAG_INVALID"));
        }
        drop(original);
        let icon = crate::images::decode_data_url(&thumbnail.data_url)
            .map_err(|_| error("IMAGE_DRAG_INVALID"))?;
        self.assert_private_root()?;
        let directory = self.root.join(format!("drag-{}", uuid::Uuid::new_v4()));
        private_directory(&directory, false)?;
        struct ExportDirectory(PathBuf);
        impl Drop for ExportDirectory {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let _directory = ExportDirectory(directory.clone());
        let file = directory.join(format!("immagine.{extension}"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut output = options
            .open(&file)
            .map_err(|_| error("IMAGE_DRAG_INVALID"))?;
        output
            .write_all(&bytes)
            .map_err(|_| error("IMAGE_DRAG_INVALID"))?;
        drop(output);
        if self.state.lock().expect("drag state mutex").stopped {
            return Err(error("IMAGE_DRAG_STOPPED"));
        }
        self.native
            .start_drag(&file, &icon)
            .await
            .map_err(|_| error("IMAGE_DRAG_FAILED"))?;
        Ok(())
    }
    pub async fn stop(&self) -> DesktopResult<()> {
        self.state.lock().expect("drag state mutex").stopped = true;
        let mut active = self.active.subscribe();
        while *active.borrow_and_update() {
            if active.changed().await.is_err() {
                break;
            }
        }
        self.assert_private_root()?;
        match std::fs::remove_dir_all(&self.root) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(error("IMAGE_DRAG_DIRECTORY_INVALID")),
        }
    }
}
fn private_directory(path: &Path, recursive: bool) -> DesktopResult<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(recursive);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(path)
        .map_err(|_| error("IMAGE_DRAG_DIRECTORY_INVALID"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| error("IMAGE_DRAG_DIRECTORY_INVALID"))?;
    }
    Ok(())
}
