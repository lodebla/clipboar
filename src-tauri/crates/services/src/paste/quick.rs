//! Quick-paste item resolution (port of `resolveQuickPasteItem` in
//! `src/shared/quick-paste.ts`).
use desktop_contracts::QuickSlot;

/// One history entry as quick paste sees it: identity and capture time only.
#[derive(Clone, Debug, PartialEq)]
pub struct QuickPasteCandidate {
    /// History item id.
    pub id: String,
    /// Capture time (milliseconds since the epoch).
    pub timestamp: f64,
}

/// The item a numbered quick-paste shortcut pastes.
///
/// With Quick Slot assignments the assignment for `index` is the only source: an empty or
/// stale slot yields nothing. Without any assignment the `index`-th most recent capture
/// wins, independent of pinning; timestamp ties keep the supplied order. `index` outside
/// `1..=9` yields nothing.
pub fn resolve_quick_paste_item<'a>(
    history: &'a [QuickPasteCandidate],
    slots: &[QuickSlot],
    index: u8,
) -> Option<&'a QuickPasteCandidate> {
    if !(1..=9).contains(&index) {
        return None;
    }
    if !slots.is_empty() {
        let assignment = slots.iter().find(|slot| slot.slot == index)?;
        return history.iter().find(|item| item.id == assignment.item_id);
    }
    // Only keep the candidates needed by this shortcut, without sorting history.
    let wanted = usize::from(index);
    let mut recent: Vec<&QuickPasteCandidate> = Vec::with_capacity(wanted + 1);
    for item in history {
        match recent
            .iter()
            .position(|candidate| item.timestamp > candidate.timestamp)
        {
            None => {
                if recent.len() < wanted {
                    recent.push(item);
                }
            }
            Some(position) => {
                recent.insert(position, item);
                if recent.len() > wanted {
                    recent.pop();
                }
            }
        }
    }
    recent.get(wanted - 1).copied()
}
