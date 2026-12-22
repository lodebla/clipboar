use crate::*;
use async_trait::async_trait;

#[async_trait]
pub trait HistoryStore: Send + Sync {
    async fn open(&self) -> DesktopResult<()>;
    async fn query_history(&self, query: HistoryQuery) -> DesktopResult<HistoryPage>;
    async fn get_payload(&self, id: &str) -> DesktopResult<Option<HistoryPayload>>;
    async fn get_thumbnail(&self, id: &str) -> DesktopResult<Option<HistoryThumbnail>>;
    async fn get_catalog(&self) -> DesktopResult<HistoryCatalogSnapshot>;
    async fn get_shared_settings(&self) -> DesktopResult<SharedSettings>;
    async fn get_quick_slots(&self) -> DesktopResult<Vec<QuickSlot>>;
    async fn transact(&self, commands: Vec<HistoryCommand>) -> DesktopResult<Commit>;
    /// JSON transfer text uses the same lossless model-string convention as DTO fields.
    async fn export_history(&self) -> DesktopResult<String>;
    /// Accepts lossless model text, including literal markers and raw lone UTF-16 units.
    async fn import_history(&self, json: &str) -> DesktopResult<ImportResult>;
    async fn export_operations(
        &self,
        after: RevisionVector,
        limit: Option<usize>,
    ) -> DesktopResult<Vec<SyncOperation>>;
    async fn apply_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<Commit>;
    async fn close(&self) -> DesktopResult<()>;
}
#[async_trait]
pub trait KeyStore: Send + Sync {
    fn available(&self) -> bool;
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>>;
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>>;
}
pub trait CryptoEntropy: Send + Sync {
    fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()>;
}
pub trait Clock: Send + Sync {
    fn now_ms(&self) -> f64;
}
pub trait IdSource: Send + Sync {
    fn create_id(&self) -> String;
}
#[async_trait]
pub trait ThumbnailGenerator: Send + Sync {
    async fn generate(
        &self,
        payload: &HistoryPayload,
        media_revision: u64,
    ) -> DesktopResult<HistoryThumbnail>;
}
#[async_trait]
pub trait OcrEngine: Send + Sync {
    async fn recognize(&self, image: &[u8], language: &str) -> DesktopResult<String>;
}

pub trait ClipboardPort: Send + Sync {
    fn read_snapshot(&self) -> DesktopResult<ClipboardSnapshot>;
    fn write_items(&self, items: &[ClipboardItem]) -> DesktopResult<()>;
    fn file_availability(&self, files: &[FileEntry]) -> DesktopResult<bool>;
}
#[async_trait]
pub trait PastePort: Send + Sync {
    async fn capture_target(&self) -> DesktopResult<TargetLease>;
    async fn inject(
        &self,
        lease: &TargetLease,
        items: &[ClipboardItem],
    ) -> DesktopResult<PasteOutcome>;
    async fn restore_focus(&self, lease: &TargetLease) -> DesktopResult<()>;
}
#[async_trait]
pub trait LinkPreviewFetcher: Send + Sync {
    async fn fetch(
        &self,
        url: &url::Url,
    ) -> DesktopResult<Option<crate::link_preview::LinkPreview>>;
}
pub trait EventSink: Send + Sync {
    fn emit(&self, event: DesktopEvent) -> DesktopResult<()>;
}
