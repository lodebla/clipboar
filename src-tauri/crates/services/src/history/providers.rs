//! Narrow views of the platform services the history slice drives, and the adapter that
//! exposes the profile store to those services.
//!
//! The platform services are concrete structs; the traits here let [`HistoryService`] and
//! [`CaptureService`] depend on what they call, so tests substitute fakes and the
//! integrator passes `Arc::new(service)` unchanged.
//!
//! [`HistoryService`]: super::HistoryService
//! [`CaptureService`]: crate::capture::CaptureService
use async_trait::async_trait;
use desktop_contracts::{
    DesktopResult, HistoryPayload, HistoryThumbnail, SharedSettings, link_preview::LinkPreview,
    ports::HistoryStore,
};
use desktop_platform::{
    app_icons::{AppIconService, ReferencedExecutables},
    drag::{DragRepository, ImageDragService},
    link_preview::{LinkPreviewRepository, LinkPreviewService, LinkPreviewSettings},
};
use desktop_store::FileHistoryStore;
use std::collections::HashSet;

/// Link-preview lookups for stored link clips (`LinkPreviewService` in production).
#[async_trait]
pub trait LinkPreviews: Send + Sync {
    /// The saved or freshly fetched preview of a link clip, `None` when there is none
    /// (not a link, previews disabled, blocked address, fetch failed).
    async fn get_preview(&self, item_id: &str) -> Option<LinkPreview>;
    /// Fetches and saves the preview in the background of a committed capture.
    async fn prefetch(&self, item_id: &str);
    /// Drops cached and in-flight previews (opt-out, clear history). Saved previews stay.
    fn clear_cache(&self);
}

#[async_trait]
impl LinkPreviews for LinkPreviewService {
    async fn get_preview(&self, item_id: &str) -> Option<LinkPreview> {
        LinkPreviewService::get_preview(self, item_id).await
    }

    async fn prefetch(&self, item_id: &str) {
        LinkPreviewService::prefetch(self, item_id).await;
    }

    fn clear_cache(&self) {
        LinkPreviewService::clear_cache(self);
    }
}

/// Source-application icon lookups (`AppIconService` in production).
#[async_trait]
pub trait AppIcons: Send + Sync {
    /// PNG data URL of the icon of an executable referenced by a history clip.
    async fn icon(&self, executable: &str) -> DesktopResult<Option<String>>;
    /// Drops every cached icon (profile lock, shutdown).
    fn clear(&self);
}

#[async_trait]
impl AppIcons for AppIconService {
    async fn icon(&self, executable: &str) -> DesktopResult<Option<String>> {
        self.get_icon(executable).await
    }

    fn clear(&self) {
        AppIconService::clear(self);
    }
}

/// Native drag of a history image (`ImageDragService` in production).
#[async_trait]
pub trait ImageDrag: Send + Sync {
    /// Starts the OS drag of the image clip `id`; resolves when the drag loop ends.
    async fn start_image_drag(&self, id: &str) -> DesktopResult<()>;
}

#[async_trait]
impl ImageDrag for ImageDragService {
    async fn start_image_drag(&self, id: &str) -> DesktopResult<()> {
        ImageDragService::start_image_drag(self, id).await
    }
}

/// The profile store seen through the repository traits of the platform services:
/// link-preview persistence and settings, the executables referenced by history
/// (app icons) and the payload/thumbnail source of image drags.
///
/// One adapter implements all four so the integrator builds the platform services with
/// `Arc::new(StoreAdapter::new(store.clone()))`.
#[derive(Clone)]
pub struct StoreAdapter {
    store: FileHistoryStore,
}

impl StoreAdapter {
    /// Wraps the shared store handle.
    pub fn new(store: FileHistoryStore) -> Self {
        Self { store }
    }
}

#[async_trait]
impl LinkPreviewRepository for StoreAdapter {
    async fn get_payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.store.get_payload(id).await
    }

    async fn get_link_preview(&self, id: &str) -> DesktopResult<Option<LinkPreview>> {
        self.store.get_link_preview(id).await
    }

    async fn save_link_preview(&self, id: &str, preview: &LinkPreview) -> DesktopResult<bool> {
        self.store.save_link_preview(id, preview.clone()).await
    }
}

#[async_trait]
impl LinkPreviewSettings for StoreAdapter {
    async fn get_shared_settings(&self) -> DesktopResult<SharedSettings> {
        self.store.get_shared_settings().await
    }
}

#[async_trait]
impl ReferencedExecutables for StoreAdapter {
    async fn referenced_executables(&self) -> DesktopResult<HashSet<String>> {
        let catalog = self.store.get_catalog().await?;
        Ok(catalog
            .entries
            .into_iter()
            .filter_map(|entry| entry.source_app.map(|app| app.executable))
            .collect())
    }
}

#[async_trait]
impl DragRepository for StoreAdapter {
    async fn payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>> {
        self.store.get_payload(id).await
    }

    async fn thumbnail(&self, id: &str) -> DesktopResult<Option<HistoryThumbnail>> {
        self.store.get_thumbnail(id).await
    }
}
