use crate::{
    ClipboardType, FileEntry, HistoryCatalogEntry, HistoryCatalogSnapshot, QuickSlot, SourceApp,
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickArmoryEntry {
    pub id: String,
    pub timestamp: f64,
    #[serde(rename = "type")]
    pub clip_type: ClipboardType,
    pub preview: String,
    pub is_pinned: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_domain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<FileEntry>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_app: Option<SourceApp>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_revision: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<u8>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct QuickSlotView {
    pub slot: u8,
    pub item: QuickArmoryEntry,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct QuickArmoryLane {
    pub key: String,
    pub label: String,
    pub entries: Vec<QuickArmoryEntry>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickArmorySession {
    pub mode: String,
    pub entries: Vec<QuickArmoryEntry>,
    pub lanes: Vec<QuickArmoryLane>,
    pub slots: Vec<QuickSlotView>,
    pub selected_id: Option<String>,
}
fn entry(value: &HistoryCatalogEntry, slot: Option<u8>) -> QuickArmoryEntry {
    QuickArmoryEntry {
        id: value.id.clone(),
        timestamp: value.timestamp,
        clip_type: value.clip_type,
        preview: value.preview.clone(),
        is_pinned: value.is_pinned,
        custom_category: value
            .custom_category
            .as_ref()
            .filter(|s| !s.is_empty())
            .cloned(),
        language: (value.clip_type == ClipboardType::Code)
            .then(|| value.language.clone().filter(|s| !s.is_empty()))
            .flatten(),
        source_domain: value
            .source_context
            .as_ref()
            .map(|s| s.domain.clone())
            .filter(|s| !s.is_empty()),
        files: if value.clip_type == ClipboardType::File {
            value.files.clone()
        } else {
            None
        },
        source_app: value.source_app.clone(),
        media_revision: None,
        slot,
    }
}
pub fn build_quick_armory_session(
    snapshot: &HistoryCatalogSnapshot,
    slots: &[QuickSlot],
    mode: &str,
    history_limit: f64,
    color_category: bool,
) -> QuickArmorySession {
    let mode = if ["chronological", "assigned", "mixed"].contains(&mode) {
        mode
    } else {
        "chronological"
    };
    let limit = if history_limit.is_finite() {
        history_limit.trunc().clamp(1.0, 20.0) as usize
    } else {
        20
    };
    let mut catalog: Vec<_> = snapshot.entries.iter().collect();
    catalog.sort_by(|a, b| {
        b.timestamp
            .partial_cmp(&a.timestamp)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut seen = HashSet::new();
    catalog.retain(|e| seen.insert(&e.id));
    let by_id: IndexMap<_, _> = catalog.iter().map(|e| (e.id.as_str(), *e)).collect();
    let mut ordered_slots: Vec<_> = slots.iter().collect();
    ordered_slots.sort_by_key(|s| s.slot);
    let mut used_slots = HashSet::new();
    let mut used_ids = HashSet::new();
    let mut views = Vec::new();
    for slot in ordered_slots {
        if !(1..=9).contains(&slot.slot)
            || crate::trim_js(&slot.item_id).is_empty()
            || used_slots.contains(&slot.slot)
            || used_ids.contains(slot.item_id.as_str())
        {
            continue;
        }
        if let Some(value) = by_id.get(slot.item_id.as_str()) {
            used_slots.insert(slot.slot);
            used_ids.insert(slot.item_id.as_str());
            views.push(QuickSlotView {
                slot: slot.slot,
                item: entry(value, Some(slot.slot)),
            });
        }
    }
    let slot_by_id: IndexMap<_, _> = views.iter().map(|s| (s.item.id.as_str(), s.slot)).collect();
    let chronological: Vec<_> = catalog
        .iter()
        .map(|e| entry(e, slot_by_id.get(e.id.as_str()).copied()))
        .collect();
    let entries = match mode {
        "assigned" => views.iter().map(|s| s.item.clone()).collect(),
        "mixed" => views
            .iter()
            .rev()
            .map(|s| s.item.clone())
            .chain(
                chronological
                    .iter()
                    .filter(|e| !slot_by_id.contains_key(e.id.as_str()))
                    .take(limit)
                    .cloned(),
            )
            .collect(),
        _ => {
            let mut remaining = limit;
            chronological
                .iter()
                .filter(|e| {
                    if e.slot.is_some() {
                        true
                    } else if remaining > 0 {
                        remaining -= 1;
                        true
                    } else {
                        false
                    }
                })
                .cloned()
                .collect::<Vec<_>>()
        }
    };
    let latest = catalog.first().map(|e| e.id.as_str());
    let selected_id = entries
        .iter()
        .find(|e| Some(e.id.as_str()) == latest)
        .map(|e| e.id.clone())
        .or_else(|| views.first().map(|s| s.item.id.clone()));
    let mut lanes: Vec<_> = [
        ("link", "Link"),
        ("image", "Immagini"),
        ("code", "Codice"),
        ("text", "Testo"),
        ("file", "File"),
    ]
    .into_iter()
    .map(|(key, label)| QuickArmoryLane {
        key: key.into(),
        label: label.into(),
        entries: vec![],
    })
    .collect();
    if color_category {
        lanes.push(QuickArmoryLane {
            key: "color".into(),
            label: "Colori".into(),
            entries: vec![],
        });
    }
    let mut custom: IndexMap<&str, QuickArmoryLane> = IndexMap::new();
    for (catalog, armory) in catalog.iter().zip(&chronological) {
        if catalog
            .exclusive_category
            .as_deref()
            .is_none_or(str::is_empty)
        {
            for lane in &mut lanes {
                if lane.entries.len() < limit
                    && (lane.key == catalog.clip_type.as_str()
                        || lane.key == "color"
                            && catalog.clip_type == ClipboardType::Text
                            && crate::category::is_color(&catalog.preview))
                {
                    lane.entries.push(armory.clone());
                }
            }
        }
        if let Some(name) = catalog
            .exclusive_category
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(catalog.custom_category.as_deref().filter(|s| !s.is_empty()))
        {
            let lane = custom.entry(name).or_insert_with(|| QuickArmoryLane {
                key: format!("custom:{name}"),
                label: name.into(),
                entries: vec![],
            });
            if lane.entries.len() < limit {
                lane.entries.push(armory.clone());
            }
        }
    }
    lanes.extend(custom.into_values());
    lanes.retain(|l| !l.entries.is_empty());
    QuickArmorySession {
        mode: mode.into(),
        entries,
        lanes,
        slots: views,
        selected_id,
    }
}
