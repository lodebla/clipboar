//! Quick Slot views and change detection (`buildQuickSlotViews` and
//! `quickSlotsChanged` in `src-electron/runtime/app-runtime.ts`).
use desktop_contracts::{
    DesktopResult, HistoryCatalogEntry, QuickArmoryEntry, QuickSlot, QuickSlotView,
    ports::HistoryStore,
};
use desktop_store::FileHistoryStore;
use std::collections::HashMap;

/// Whether the slot assignments differ: another count, or a slot with another clip.
pub(crate) fn quick_slots_changed(before: &[QuickSlot], after: &[QuickSlot]) -> bool {
    if before.len() != after.len() {
        return true;
    }
    let after_by_slot: HashMap<u8, &str> = after
        .iter()
        .map(|slot| (slot.slot, slot.item_id.as_str()))
        .collect();
    before
        .iter()
        .any(|slot| after_by_slot.get(&slot.slot).copied() != Some(slot.item_id.as_str()))
}

/// The assignments whose clip still exists, as slim armory entries ordered by slot.
pub(crate) async fn build_quick_slot_views(
    store: &FileHistoryStore,
) -> DesktopResult<Vec<QuickSlotView>> {
    let (slots, catalog) = tokio::try_join!(store.get_quick_slots(), store.get_catalog())?;
    let entries: HashMap<&str, &HistoryCatalogEntry> = catalog
        .entries
        .iter()
        .map(|entry| (entry.id.as_str(), entry))
        .collect();
    let mut views: Vec<QuickSlotView> = slots
        .iter()
        .filter_map(|assignment| {
            let entry = entries.get(assignment.item_id.as_str())?;
            Some(QuickSlotView {
                slot: assignment.slot,
                item: QuickArmoryEntry {
                    id: entry.id.clone(),
                    timestamp: entry.timestamp,
                    clip_type: entry.clip_type,
                    preview: entry.preview.clone(),
                    is_pinned: entry.is_pinned,
                    custom_category: None,
                    language: None,
                    source_domain: None,
                    files: None,
                    source_app: None,
                    media_revision: None,
                    slot: Some(assignment.slot),
                },
            })
        })
        .collect();
    views.sort_by_key(|view| view.slot);
    Ok(views)
}
