use crate::{ClipboardItem, DesktopRectangle, HistoryPayload};
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetLease {
    pub id: String,
    pub generation: f64,
    pub captured_at: f64,
    pub platform: String,
    pub window_id: String,
    pub process_id: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub executable_name: Option<String>,
    pub display_id: String,
    pub adapter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caret_bounds: Option<DesktopRectangle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_bounds: Option<DesktopRectangle>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteResult {
    pub status: String,
    pub copied: bool,
    pub injected: bool,
    pub adapter: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostic_code: Option<String>,
}
pub type PasteOutcome = PasteResult;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteExecuteRequest {
    pub item_id: String,
    pub source: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyItemsRequest {
    pub item_ids: Vec<String>,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub separator: Option<String>,
}
#[derive(Clone, Debug)]
pub struct ClipboardSnapshot {
    pub items: Vec<ClipboardItem>,
}
pub fn join_multi_paste_payloads(payloads: &[HistoryPayload], separator: &str) -> String {
    let separator = match separator {
        "space" => " ",
        "none" => "",
        _ => "\n",
    };
    payloads
        .iter()
        .filter(|p| p.clip_type != crate::ClipboardType::Image)
        .map(|p| p.content.as_str())
        .collect::<Vec<_>>()
        .join(separator)
}
