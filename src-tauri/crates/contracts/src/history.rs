use crate::{RevisionVector, SharedSettings, SyncOperation};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClipboardType {
    Text,
    Image,
    Link,
    Code,
    File,
}
impl ClipboardType {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Image => "image",
            Self::Link => "link",
            Self::Code => "code",
            Self::File => "file",
        }
    }
    pub const fn snippet_capable(self) -> bool {
        matches!(self, Self::Text | Self::Code | Self::Link)
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileEntry {
    pub path: String,
    pub name: String,
    pub size: f64,
    pub extension: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<FilePreview>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FilePreview {
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceApp {
    pub name: String,
    pub executable: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceContext {
    pub domain: String,
    pub page_title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub favicon_url: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_id: Option<String>,
    pub timestamp: f64,
    #[serde(rename = "type")]
    pub clip_type: ClipboardType,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub is_pinned: bool,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub searchable_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ocr_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<FileEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_app: Option<SourceApp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet_tag: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_context: Option<SourceContext>,
}
impl ClipboardItem {
    /// Converts a wholly native-Unicode capture, including nested metadata, exactly once.
    /// JSON-decoded model values are already lossless and must not use this constructor.
    pub fn from_native(mut item: Self) -> Self {
        for field in [&mut item.id, &mut item.content, &mut item.source] {
            crate::encode_native_string(field);
        }
        for value in [
            &mut item.position_id,
            &mut item.language,
            &mut item.searchable_text,
            &mut item.ocr_text,
            &mut item.snippet_tag,
            &mut item.custom_category,
            &mut item.exclusive_category,
        ]
        .into_iter()
        .flatten()
        {
            crate::encode_native_string(value);
        }
        if let Some(files) = &mut item.files {
            for file in files {
                for field in [&mut file.path, &mut file.name, &mut file.extension] {
                    crate::encode_native_string(field);
                }
                if let Some(preview) = &mut file.preview {
                    crate::encode_native_string(&mut preview.kind);
                    if let Some(text) = &mut preview.text {
                        crate::encode_native_string(text);
                    }
                }
            }
        }
        if let Some(app) = &mut item.source_app {
            crate::encode_native_string(&mut app.name);
            crate::encode_native_string(&mut app.executable);
            if let Some(title) = &mut app.window_title {
                crate::encode_native_string(title);
            }
        }
        if let Some(context) = &mut item.source_context {
            crate::encode_native_string(&mut context.domain);
            crate::encode_native_string(&mut context.page_title);
            if let Some(url) = &mut context.favicon_url {
                crate::encode_native_string(url);
            }
        }
        item
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCatalogEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_id: Option<String>,
    pub timestamp: f64,
    #[serde(rename = "type")]
    pub clip_type: ClipboardType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    pub is_pinned: bool,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_context: Option<SourceContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ocr_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<FileEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_app: Option<SourceApp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet_tag: Option<String>,
    pub preview: String,
    pub has_payload: bool,
    pub thumbnail_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_retry_at: Option<f64>,
}
impl HistoryCatalogEntry {
    pub fn from_item(item: &ClipboardItem) -> Self {
        let preview = if item.clip_type == ClipboardType::Image {
            String::new()
        } else {
            crate::validation::slice_utf16(&item.content, 512)
        };
        Self {
            id: item.id.clone(),
            position_id: item.position_id.clone(),
            timestamp: item.timestamp,
            clip_type: item.clip_type,
            language: item.language.clone(),
            is_pinned: item.is_pinned,
            source: item.source.clone(),
            custom_category: item.custom_category.clone(),
            exclusive_category: item.exclusive_category.clone(),
            source_context: item.source_context.clone(),
            ocr_text: item.ocr_text.clone(),
            files: item.files.clone(),
            source_app: item.source_app.clone(),
            snippet_tag: item.snippet_tag.clone(),
            preview,
            has_payload: !item.content.is_empty(),
            thumbnail_state: if item.clip_type == ClipboardType::Image {
                "pending"
            } else {
                "missing"
            }
            .into(),
            thumbnail_retry_at: None,
        }
    }
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryCatalogSnapshot {
    pub schema_version: u32,
    pub revision: f64,
    pub media_revision: f64,
    pub entries: Vec<HistoryCatalogEntry>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPayload {
    pub id: String,
    #[serde(rename = "type")]
    pub clip_type: ClipboardType,
    pub content: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<FileEntry>>,
}
impl From<&ClipboardItem> for HistoryPayload {
    fn from(item: &ClipboardItem) -> Self {
        Self {
            id: item.id.clone(),
            clip_type: item.clip_type,
            content: item.content.clone(),
            files: item.files.clone(),
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryThumbnail {
    pub id: String,
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub byte_length: usize,
    pub media_revision: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFilters {
    pub date: String,
    pub pin: String,
    pub source: String,
    pub language: String,
    pub app: String,
    pub format: String,
}
impl Default for HistoryFilters {
    fn default() -> Self {
        Self {
            date: "all".into(),
            pin: "all".into(),
            source: "all".into(),
            language: String::new(),
            app: String::new(),
            format: String::new(),
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryQuery {
    pub client_id: String,
    pub token: f64,
    pub query: String,
    pub category: String,
    pub filters: HistoryFilters,
    pub offset: f64,
    pub limit: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<f64>,
}
impl Default for HistoryQuery {
    fn default() -> Self {
        Self {
            client_id: "anonymous".into(),
            token: 0.0,
            query: String::new(),
            category: "all".into(),
            filters: HistoryFilters::default(),
            offset: 0.0,
            limit: 30.0,
            expected_revision: None,
        }
    }
}
impl HistoryQuery {
    /// Converts wholly native-Unicode query fields once; decoded IPC models need no conversion.
    pub fn from_native(mut query: Self) -> Self {
        for field in [
            &mut query.client_id,
            &mut query.query,
            &mut query.category,
            &mut query.filters.date,
            &mut query.filters.pin,
            &mut query.filters.source,
            &mut query.filters.language,
            &mut query.filters.app,
            &mut query.filters.format,
        ] {
            crate::encode_native_string(field);
        }
        query
    }
    pub fn normalized(mut self) -> Self {
        self.client_id = crate::trim_js(&self.client_id).to_owned();
        if self.client_id.is_empty() {
            self.client_id = "anonymous".into();
        }
        self.query = crate::trim_js(&self.query).to_owned();
        if self.category.is_empty() {
            self.category = "all".into();
        }
        self.filters.language = crate::trim_js(&self.filters.language).to_owned();
        self.filters.app = crate::settings::normalize_executable(&self.filters.app);
        self.filters.format = crate::settings::normalize_file_format(&self.filters.format);
        self.token = if self.token.is_finite() {
            self.token.trunc().max(0.0)
        } else {
            0.0
        };
        self.offset = if self.offset.is_finite() {
            self.offset.trunc().max(0.0)
        } else {
            0.0
        };
        self.limit = if self.limit.is_finite() {
            self.limit.trunc().clamp(1.0, 100.0)
        } else {
            30.0
        };
        self
    }
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFacets {
    pub tab_counts: IndexMap<String, usize>,
    pub languages: Vec<String>,
    pub apps: Vec<FacetApp>,
    pub formats: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FacetApp {
    pub name: String,
    pub executable: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub success: bool,
    pub items: Vec<HistoryCatalogEntry>,
    pub revision: f64,
    pub token: f64,
    pub has_more: bool,
    pub reset: bool,
    pub facets: HistoryFacets,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickSlot {
    pub slot: u8,
    pub item_id: String,
}
// Boxing would allocate for every put command; callers already own this payload.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug)]
pub enum HistoryCommand {
    Put(ClipboardItem),
    Delete(Vec<String>),
    Restore(String),
    SetPinned {
        id: String,
        pinned: bool,
    },
    UpdateLanguage {
        id: String,
        language: String,
    },
    SetOcrText {
        id: String,
        text: String,
    },
    SetSnippetTag {
        id: String,
        tag: Option<String>,
    },
    ReplaceContent {
        id: String,
        content: String,
    },
    AssignQuickSlot {
        slot: u8,
        item_id: String,
        replace: bool,
    },
    RemoveQuickSlot(u8),
    UpdateSettings(Value),
    Clear,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub revision: f64,
    pub ids: Vec<String>,
    pub operations: Vec<SyncOperation>,
    #[serde(default)]
    pub generation: String,
    #[serde(default)]
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement: Option<Replacement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<f64>,
    #[serde(default)]
    pub retention_dropped_ids: Vec<String>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Replacement {
    pub from: String,
    pub to: String,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ImportResult {
    pub imported: usize,
    pub skipped: usize,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxDrainResult {
    pub applied: usize,
    pub rejected: usize,
    pub deferred: usize,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedHistory {
    pub version: String,
    pub items: Vec<ClipboardItem>,
    pub settings: Value,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreSnapshot {
    pub catalog: HistoryCatalogSnapshot,
    pub settings: SharedSettings,
    pub vector: RevisionVector,
}
