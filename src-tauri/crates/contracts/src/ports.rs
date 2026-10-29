use async_trait::async_trait;
use crate::*;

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
    async fn export_history(&self) -> DesktopResult<String>;
    async fn import_history(&self, json: &str) -> DesktopResult<ImportResult>;
    async fn export_operations(&self, after: RevisionVector, limit: Option<usize>) -> DesktopResult<Vec<SyncOperation>>;
    async fn apply_operations(&self, operations: Vec<SyncOperation>) -> DesktopResult<Commit>;
    async fn close(&self) -> DesktopResult<()>;
}
#[async_trait]
pub trait KeyStore: Send + Sync {
    fn available(&self) -> bool;
    async fn protect(&self, purpose: &str, plaintext: &[u8]) -> DesktopResult<Vec<u8>>;
    async fn unprotect(&self, purpose: &str, blob: &[u8]) -> DesktopResult<Vec<u8>>;
}
pub trait CryptoEntropy: Send + Sync { fn fill_bytes(&self, output: &mut [u8]) -> DesktopResult<()>; }
pub trait Clock: Send + Sync { fn now_ms(&self) -> f64; }
pub trait IdSource: Send + Sync { fn create_id(&self) -> String; }
#[async_trait]
pub trait ThumbnailGenerator: Send + Sync {
    async fn generate(&self, payload: &HistoryPayload, media_revision: u64) -> DesktopResult<HistoryThumbnail>;
}
#[async_trait]
pub trait OcrEngine: Send + Sync { async fn recognize(&self, image: &[u8], language: &str) -> DesktopResult<String>; }
