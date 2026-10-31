//! Deterministic thumbnails for seeded image clips.
//!
//! The store refuses to add an image clip without a thumbnail, and the application
//! uses `desktop_platform`'s real generator for that. This tool does not: the
//! TypeScript seed bodies carry a URL fragment (`PIXEL#<index>-<padding>`), which
//! `nativeImage.createFromDataURL` ignored but the platform decoder base64-decodes
//! (it rejects the `#`), and a test tool should not link the capture/OCR/network
//! stack. [`FixtureThumbnails`] derives a 1x1 thumbnail from the payload id instead:
//!
//! * `dataUrl` is [`PIXEL`] plus `#t<id>`, so it differs from every payload;
//! * the size and byte length match the store's own thumbnail validation, so the
//!   application finds the thumbnail `ready` and never regenerates it.
use async_trait::async_trait;
use clipboard_manager_host::json;
use desktop_contracts::{DesktopResult, HistoryPayload, HistoryThumbnail, ports::ThumbnailGenerator};
use desktop_store::ThumbnailOptions;
use std::sync::Arc;

/// The 1x1 PNG data URL the TypeScript scale and performance specs use as image body.
pub const PIXEL: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/// Maximum thumbnail width the store accepts from the fixture generator.
pub const MAX_WIDTH: u32 = 320;
/// Maximum thumbnail height the store accepts from the fixture generator.
pub const MAX_HEIGHT: u32 = 240;
/// Maximum thumbnail size in bytes the store accepts from the fixture generator.
pub const MAX_BYTES: usize = 128 * 1024;

/// Builds the 1x1 fixture thumbnail of an image payload.
#[derive(Clone, Copy, Debug, Default)]
pub struct FixtureThumbnails;

#[async_trait]
impl ThumbnailGenerator for FixtureThumbnails {
    async fn generate(
        &self,
        payload: &HistoryPayload,
        media_revision: u64,
    ) -> DesktopResult<HistoryThumbnail> {
        let data_url = format!("{PIXEL}#t{}", payload.id);
        Ok(HistoryThumbnail {
            id: payload.id.clone(),
            byte_length: json::utf8_lossy(&data_url).len(),
            data_url,
            width: 1,
            height: 1,
            format: "image/png".into(),
            media_revision: media_revision as f64,
        })
    }
}

/// Thumbnail options that route every image clip through [`FixtureThumbnails`].
pub fn options() -> ThumbnailOptions {
    ThumbnailOptions {
        generator: Arc::new(FixtureThumbnails),
        max_width: MAX_WIDTH,
        max_height: MAX_HEIGHT,
        max_bytes: MAX_BYTES,
    }
}
