//! HLC and deterministic register reducer, matching shared/sync-{contracts,merge}.ts.
use crate::{
    ClipboardItem, DesktopError, DesktopResult, QuickSlot, SharedSettings, compare_strings, trim_js,
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::HashSet;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridLogicalClock {
    pub wall_time: f64,
    pub counter: f64,
    pub actor_id: String,
}
impl HybridLogicalClock {
    pub fn valid(&self) -> bool {
        self.wall_time.is_finite()
            && self.wall_time >= 0.0
            && self.counter.is_finite()
            && self.counter >= 0.0
            && self.counter.fract() == 0.0
            && !trim_js(&self.actor_id).is_empty()
    }
}
pub fn parse_hybrid_logical_clock(value: &Value) -> Option<HybridLogicalClock> {
    let clock = HybridLogicalClock::deserialize(value).ok()?;
    clock.valid().then_some(clock)
}
pub fn compare_hybrid_logical_clock(a: &HybridLogicalClock, b: &HybridLogicalClock) -> Ordering {
    a.wall_time
        .partial_cmp(&b.wall_time)
        .unwrap_or(Ordering::Equal)
        .then_with(|| a.counter.partial_cmp(&b.counter).unwrap_or(Ordering::Equal))
        .then_with(|| compare_strings(&a.actor_id, &b.actor_id))
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub wall_time: f64,
    pub counter: f64,
}
pub type RevisionVector = IndexMap<String, Revision>;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAad {
    pub profile_id: String,
    pub record_type: String,
    pub record_id: String,
    pub schema_version: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "mode")]
pub enum SyncEnvelope {
    #[serde(rename = "none")]
    Plain { body: Value },
    #[serde(rename = "aes-256-gcm", rename_all = "camelCase")]
    Encrypted {
        key_version: f64,
        nonce: String,
        ciphertext: String,
        aad: SyncAad,
    },
}
impl SyncEnvelope {
    pub fn parse(value: Value) -> Option<Self> {
        if !value.is_object() {
            return None;
        }
        if value["mode"] == "none" {
            value.get("body")?;
        } else if value["mode"] == "aes-256-gcm" {
            fn positive(value: &Value) -> bool {
                value
                    .as_f64()
                    .is_some_and(|n| n.is_finite() && n > 0.0 && n.fract() == 0.0)
            }
            fn decoded_len(value: &Value) -> Option<usize> {
                let text = value.as_str()?;
                let body = text.trim_end_matches('=');
                (!body.is_empty()
                    && text.len() - body.len() <= 2
                    && body.len() % 4 != 1
                    && body
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
                .then_some(body.len() * 3 / 4)
            }
            if !positive(&value["keyVersion"])
                || decoded_len(&value["nonce"]) != Some(12)
                || decoded_len(&value["ciphertext"]).is_none_or(|n| n < 16)
                || !value["aad"].is_object()
                || !["profileId", "recordType", "recordId"].iter().all(|k| {
                    value["aad"][k]
                        .as_str()
                        .is_some_and(|s| !trim_js(s).is_empty())
                })
                || !positive(&value["aad"]["schemaVersion"])
            {
                return None;
            }
        } else {
            return None;
        }
        serde_json::from_value(value).ok()
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SyncOperationKind {
    ClipUpsert,
    ClipDelete,
    ClipReplace,
    PinSet,
    LanguageSet,
    OcrSet,
    SnippetSet,
    SlotAssign,
    SlotRemove,
    SharedSettingSet,
}
impl SyncOperationKind {
    pub const fn record_type(self) -> &'static str {
        match self {
            Self::SlotAssign | Self::SlotRemove => "quick-slot",
            Self::SharedSettingSet => "shared-setting",
            _ => "clip",
        }
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncOperation {
    pub schema_version: u32,
    pub operation_id: String,
    pub actor_id: String,
    pub clock: HybridLogicalClock,
    pub kind: SyncOperationKind,
    pub target_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    pub encrypted_body: SyncEnvelope,
}
impl SyncOperation {
    pub fn parse(value: Value) -> Option<Self> {
        let value = clipboard_manager_host::protocol::parse_operation(value)?;
        serde_json::from_value(value).ok()
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CryptoKdf {
    pub name: String,
    pub salt: String,
    pub iterations: f64,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WrappingSlot {
    pub id: String,
    pub kind: String,
    pub wrapped_key: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxKeyMetadata {
    pub id: String,
    pub wrapped_key: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CryptoProfileMetadata {
    pub schema_version: u32,
    pub profile_id: String,
    pub mode: String,
    pub key_version: f64,
    pub kdf: CryptoKdf,
    pub wrapping_slots: Vec<WrappingSlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mailbox_key: Option<MailboxKeyMetadata>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SyncRegisters {
    pub clocks: IndexMap<String, HybridLogicalClock>,
    pub values: IndexMap<String, Value>,
}
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReplicaState {
    pub items: IndexMap<String, ClipboardItem>,
    pub registers: SyncRegisters,
    pub shared_settings: IndexMap<String, Value>,
    pub vector: RevisionVector,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplacementLineage {
    pub root_id: String,
    pub generation: Option<HybridLogicalClock>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipReplaceBody {
    pub from_id: String,
    pub lineage: ReplacementLineage,
    pub item: ClipboardItem,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeResult {
    pub state: SyncReplicaState,
    pub changed_item_ids: Vec<String>,
    pub slots_changed: bool,
    pub settings_changed: Vec<String>,
}
fn newer(incoming: &HybridLogicalClock, current: Option<&HybridLogicalClock>) -> bool {
    current.is_none_or(|c| compare_hybrid_logical_clock(incoming, c).is_gt())
}
fn write_register(
    registers: &mut SyncRegisters,
    key: String,
    clock: &HybridLogicalClock,
    value: Value,
) -> bool {
    if !newer(clock, registers.clocks.get(&key)) {
        return false;
    }
    registers.clocks.insert(key.clone(), clock.clone());
    registers.values.insert(key, value);
    true
}
pub fn is_operation_after(vector: &RevisionVector, clock: &HybridLogicalClock) -> bool {
    vector.get(&clock.actor_id).is_none_or(|v| {
        clock.wall_time > v.wall_time
            || (clock.wall_time == v.wall_time && clock.counter > v.counter)
    })
}
pub fn next_local_clock(
    vector: &RevisionVector,
    actor_id: &str,
    now: f64,
) -> DesktopResult<HybridLogicalClock> {
    if !now.is_finite() || now < 0.0 {
        return Err(DesktopError::invalid(
            "Repository clock must be finite and non-negative",
        ));
    }
    let max_wall = vector.values().fold(-1.0_f64, |a, c| a.max(c.wall_time));
    let wall_time = now.max(max_wall);
    let counter = if wall_time > max_wall {
        0.0
    } else {
        vector
            .values()
            .filter(|c| c.wall_time == wall_time)
            .fold(-1.0_f64, |a, c| a.max(c.counter))
            + 1.0
    };
    if counter > 9_007_199_254_740_991.0 {
        return Err(DesktopError::invalid(
            "Repository clock counter is exhausted",
        ));
    }
    Ok(HybridLogicalClock {
        wall_time,
        counter,
        actor_id: actor_id.into(),
    })
}
pub fn replacement_lineage_key(lineage: &ReplacementLineage) -> String {
    let value = json!([
        lineage.root_id,
        lineage
            .generation
            .as_ref()
            .map(|g| json!([g.wall_time, g.counter, g.actor_id]))
    ]);
    format!(
        "lineage:{}",
        String::from_utf8(clipboard_manager_host::json::bytes(&value)).expect("JSON UTF8")
    )
}
pub fn effective_replacement_lineage(
    registers: &SyncRegisters,
    id: &str,
) -> Option<ReplacementLineage> {
    registers.clocks.get(&format!("clip:{id}:content"))?;
    registers
        .values
        .get(&format!("clip:{id}:origin"))
        .and_then(parse_lineage)
        .or_else(|| {
            Some(ReplacementLineage {
                root_id: id.into(),
                generation: registers
                    .clocks
                    .get(&format!("clip:{id}:replaced"))
                    .cloned(),
            })
        })
}
fn parse_lineage(value: &Value) -> Option<ReplacementLineage> {
    value.get("generation")?;
    let line = ReplacementLineage::deserialize(value).ok()?;
    (!trim_js(&line.root_id).is_empty()
        && line
            .generation
            .as_ref()
            .is_none_or(HybridLogicalClock::valid))
    .then_some(line)
}

pub fn write_content_origin(
    registers: &mut SyncRegisters,
    id: &str,
    clock: &HybridLogicalClock,
    lineage: Option<&ReplacementLineage>,
) {
    write_register(
        registers,
        format!("clip:{id}:origin"),
        clock,
        json!(lineage),
    );
}
pub fn write_clip_replace_registers(
    registers: &mut SyncRegisters,
    body: &ClipReplaceBody,
    clock: &HybridLogicalClock,
) {
    let line_key = replacement_lineage_key(&body.lineage);
    write_register(registers, line_key.clone(), clock, json!(body.item.id));
    if body.from_id != body.item.id {
        write_register(
            registers,
            format!("clip:{}:replaced", body.from_id),
            clock,
            json!(line_key),
        );
    }
    let key = format!("clip:{}:lineages", body.item.id);
    let mut lines: Vec<String> = registers
        .values
        .get(&key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|k| k.starts_with("lineage:"))
        .map(str::to_owned)
        .collect();
    if !lines.contains(&line_key) {
        lines.push(line_key);
        lines.sort_by(|a, b| compare_strings(a, b));
        registers.values.insert(key.clone(), json!(lines));
    }
    if newer(clock, registers.clocks.get(&key)) {
        registers.clocks.insert(key, clock.clone());
    }
}
pub fn materialize_snippet_tag_values<'a>(
    registers: &SyncRegisters,
    live_items: impl IntoIterator<Item = (&'a str, crate::ClipboardType)>,
) -> IndexMap<String, String> {
    let mut holders: IndexMap<String, (String, HybridLogicalClock)> = IndexMap::new();
    for (id, clip_type) in live_items {
        let key = format!("clip:{id}:snippet");
        if !clip_type.snippet_capable() {
            continue;
        }
        if let (Some(tag), Some(clock)) = (
            registers.values.get(&key).and_then(Value::as_str),
            registers.clocks.get(&key),
        ) && holders.get(tag).is_none_or(|(holder, old)| {
            compare_hybrid_logical_clock(clock, old)
                .then_with(|| compare_strings(holder, id))
                .is_gt()
        }) {
            holders.insert(tag.into(), (id.into(), clock.clone()));
        }
    }
    holders
        .into_iter()
        .map(|(tag, (id, _))| (id, tag))
        .collect()
}
pub fn is_superseded_by_replacement(registers: &SyncRegisters, id: &str) -> bool {
    let Some(content) = registers.clocks.get(&format!("clip:{id}:content")) else {
        return false;
    };
    if registers
        .clocks
        .get(&format!("clip:{id}:replaced"))
        .is_some_and(|r| compare_hybrid_logical_clock(r, content).is_gt())
    {
        return true;
    }
    if let Some(origin) = registers
        .values
        .get(&format!("clip:{id}:origin"))
        .and_then(parse_lineage)
    {
        return registers
            .values
            .get(&replacement_lineage_key(&origin))
            .is_some_and(|v| v.as_str() != Some(id));
    }
    registers
        .values
        .get(&format!("clip:{id}:lineages"))
        .and_then(Value::as_array)
        .is_some_and(|lines| {
            lines
                .iter()
                .filter_map(Value::as_str)
                .filter(|k| k.starts_with("lineage:"))
                .any(|key| {
                    registers.values.get(key).and_then(Value::as_str) != Some(id)
                        && registers
                            .clocks
                            .get(key)
                            .is_some_and(|c| compare_hybrid_logical_clock(c, content).is_gt())
                })
        })
}
pub fn replacement_successor(
    registers: &SyncRegisters,
    id: &str,
    is_live: impl Fn(&str) -> bool,
) -> Option<String> {
    let mut visited = HashSet::from([id.to_owned()]);
    let mut current = id.to_owned();
    loop {
        let key = registers
            .values
            .get(&format!("clip:{current}:replaced"))
            .and_then(Value::as_str)
            .filter(|k| k.starts_with("lineage:"))
            .map(str::to_owned)
            .or_else(|| {
                registers
                    .values
                    .get(&format!("clip:{current}:origin"))
                    .and_then(parse_lineage)
                    .map(|line| replacement_lineage_key(&line))
            })?;
        let head = registers.values.get(&key)?.as_str()?;
        if !visited.insert(head.to_owned()) {
            return None;
        }
        if is_live(head) {
            return Some(head.to_owned());
        }
        current = head.to_owned();
    }
}
pub fn materialize_quick_slots(state: &SyncReplicaState) -> Vec<QuickSlot> {
    let mut candidates = Vec::new();
    for slot in 1..=9 {
        let key = format!("slot:{slot}");
        if let (Some(id), Some(clock)) = (
            state.registers.values.get(&key).and_then(Value::as_str),
            state.registers.clocks.get(&key),
        ) {
            let live = if state.items.contains_key(id) {
                Some(id.to_owned())
            } else {
                replacement_successor(&state.registers, id, |id| state.items.contains_key(id))
            };
            if let Some(item_id) = live {
                candidates.push((QuickSlot { slot, item_id }, clock));
            }
        }
    }
    candidates
        .sort_by(|(a, ac), (b, bc)| compare_hybrid_logical_clock(bc, ac).then(a.slot.cmp(&b.slot)));
    let mut used = HashSet::new();
    let mut slots: Vec<_> = candidates
        .into_iter()
        .filter_map(|(s, _)| used.insert(s.item_id.clone()).then_some(s))
        .collect();
    slots.sort_by_key(|s| s.slot);
    slots
}
fn metadata(item: &ClipboardItem, field: &str) -> Value {
    match field {
        "pin" => json!(item.is_pinned),
        "language" => json!(item.language),
        "ocr" => json!(item.ocr_text),
        "snippet" => json!(item.snippet_tag),
        _ => Value::Null,
    }
}
fn apply_metadata(item: &mut ClipboardItem, field: &str, value: &Value) {
    match field {
        "pin" => item.is_pinned = value == true,
        "language" => item.language = value.as_str().map(str::to_owned),
        "ocr" => {
            item.ocr_text = (item.clip_type == crate::ClipboardType::Image)
                .then(|| value.as_str().map(str::to_owned))
                .flatten()
        }
        "snippet" => {
            item.snippet_tag = item
                .clip_type
                .snippet_capable()
                .then(|| value.as_str().map(str::to_owned))
                .flatten()
        }
        _ => {}
    }
}
fn apply_content(
    state: &mut SyncReplicaState,
    mut item: ClipboardItem,
    clock: &HybridLogicalClock,
    origin: Option<ReplacementLineage>,
) {
    let id = item.id.clone();
    if !newer(
        clock,
        state.registers.clocks.get(&format!("clip:{id}:content")),
    ) || !newer(
        clock,
        state.registers.clocks.get(&format!("clip:{id}:delete")),
    ) {
        return;
    }
    for field in ["pin", "language", "ocr", "snippet"] {
        let key = format!("clip:{id}:{field}");
        let value = metadata(&item, field);
        if !write_register(&mut state.registers, key.clone(), clock, value)
            && let Some(value) = state.registers.values.get(&key)
        {
            apply_metadata(&mut item, field, value);
        }
    }
    state
        .registers
        .clocks
        .insert(format!("clip:{id}:content"), clock.clone());
    write_content_origin(&mut state.registers, &id, clock, origin.as_ref());
    if is_superseded_by_replacement(&state.registers, &id) {
        state.items.shift_remove(&id);
    } else {
        state.items.insert(id, item);
    }
}
pub fn materialize_snippet_tags(state: &mut SyncReplicaState) {
    let mut tags = materialize_snippet_tag_values(
        &state.registers,
        state
            .items
            .iter()
            .map(|(id, item)| (id.as_str(), item.clip_type)),
    );
    for (id, item) in &mut state.items {
        item.snippet_tag = tags.shift_remove(id);
    }
}
pub fn merge_operations(
    state: &SyncReplicaState,
    operations: &[SyncOperation],
) -> DesktopResult<MergeResult> {
    let mut next = state.clone();
    let before_slots = materialize_quick_slots(state);
    for operation in operations {
        let SyncEnvelope::Plain { body } = &operation.encrypted_body else {
            return Err(DesktopError::invalid(
                "Decrypt encrypted sync operation before merging",
            ));
        };
        let clock = &operation.clock;
        let id = &operation.target_id;
        match operation.kind {
            SyncOperationKind::PinSet
            | SyncOperationKind::LanguageSet
            | SyncOperationKind::OcrSet
            | SyncOperationKind::SnippetSet => {
                let (field, key) = match operation.kind {
                    SyncOperationKind::PinSet => ("pin", "isPinned"),
                    SyncOperationKind::LanguageSet => ("language", "language"),
                    SyncOperationKind::OcrSet => ("ocr", "ocrText"),
                    _ => ("snippet", "snippetTag"),
                };
                let value = body
                    .get(key)
                    .ok_or_else(|| DesktopError::invalid("Invalid metadata body"))?;
                let valid = match field {
                    "pin" => value.is_boolean(),
                    "language" => value.is_string(),
                    "ocr" => value
                        .as_str()
                        .is_some_and(|s| crate::string_len(s) <= 20000),
                    _ => {
                        value.is_null()
                            || value.as_str().is_some_and(|s| {
                                crate::validation::normalize_snippet_tag(s).as_deref() == Some(s)
                            })
                    }
                };
                if !valid {
                    return Err(DesktopError::invalid("Invalid metadata body"));
                }
                if write_register(
                    &mut next.registers,
                    format!("clip:{id}:{field}"),
                    clock,
                    value.clone(),
                ) && let Some(item) = next.items.get_mut(id)
                {
                    apply_metadata(item, field, value);
                }
            }
            SyncOperationKind::SharedSettingSet => {
                let Some(patch) = crate::settings::normalize_sync_settings_patch(body) else {
                    continue;
                };
                let base =
                    SharedSettings::default().merge(&serde_json::to_value(&next.shared_settings)?);
                if !crate::settings::valid_sync_settings_patch(&base, &patch) {
                    continue;
                }
                for (field, value) in patch.as_object().expect("normalized") {
                    if write_register(
                        &mut next.registers,
                        format!("setting:{field}"),
                        clock,
                        value.clone(),
                    ) {
                        next.shared_settings.insert(field.clone(), value.clone());
                    }
                }
            }
            SyncOperationKind::ClipUpsert => {
                let item = body
                    .get("item")
                    .and_then(crate::validation::parse_sync_clip_item)
                    .filter(|item| item.id == *id)
                    .ok_or_else(|| DesktopError::invalid("Invalid clip-upsert body"))?;
                apply_content(&mut next, item, clock, None);
            }
            SyncOperationKind::ClipReplace => {
                let replacement: ClipReplaceBody = serde_json::from_value(body.clone())
                    .map_err(|_| DesktopError::invalid("Invalid clip-replace body"))?;
                if trim_js(&replacement.from_id).is_empty()
                    || parse_lineage(&json!(replacement.lineage)).is_none()
                    || replacement.item.id != *id
                    || crate::validation::parse_sync_clip_item(&json!(replacement.item)).is_none()
                {
                    return Err(DesktopError::invalid("Invalid clip-replace body"));
                }
                write_clip_replace_registers(&mut next.registers, &replacement, clock);
                apply_content(
                    &mut next,
                    replacement.item,
                    clock,
                    Some(replacement.lineage),
                );
                let removed: Vec<_> = next
                    .items
                    .keys()
                    .filter(|id| is_superseded_by_replacement(&next.registers, id))
                    .cloned()
                    .collect();
                for id in removed {
                    next.items.shift_remove(&id);
                }
            }
            SyncOperationKind::ClipDelete => {
                if newer(
                    clock,
                    next.registers.clocks.get(&format!("clip:{id}:content")),
                ) && newer(
                    clock,
                    next.registers.clocks.get(&format!("clip:{id}:delete")),
                ) {
                    next.items.shift_remove(id);
                    next.registers
                        .clocks
                        .insert(format!("clip:{id}:delete"), clock.clone());
                }
            }
            SyncOperationKind::SlotAssign | SyncOperationKind::SlotRemove => {
                let slot = body
                    .get("slot")
                    .and_then(Value::as_u64)
                    .filter(|n| (1..=9).contains(n))
                    .ok_or_else(|| DesktopError::invalid("Invalid slot body"))?;
                let assigned = body
                    .get("itemId")
                    .and_then(Value::as_str)
                    .filter(|s| !trim_js(s).is_empty());
                if slot.to_string() != *id
                    || (operation.kind == SyncOperationKind::SlotAssign && assigned.is_none())
                {
                    return Err(DesktopError::invalid("Invalid slot body"));
                }
                let value = if operation.kind == SyncOperationKind::SlotAssign {
                    json!(assigned)
                } else {
                    Value::Null
                };
                write_register(&mut next.registers, format!("slot:{slot}"), clock, value);
                if operation.kind == SyncOperationKind::SlotAssign {
                    let assigned = assigned.expect("checked");
                    if write_register(
                        &mut next.registers,
                        format!("clip:{assigned}:pin"),
                        clock,
                        json!(true),
                    ) && let Some(item) = next.items.get_mut(assigned)
                    {
                        item.is_pinned = true;
                    }
                }
            }
        }
        if is_operation_after(&next.vector, clock) {
            next.vector.insert(
                clock.actor_id.clone(),
                Revision {
                    wall_time: clock.wall_time,
                    counter: clock.counter,
                },
            );
        }
    }
    materialize_snippet_tags(&mut next);
    let mut ids: Vec<_> = state
        .items
        .keys()
        .chain(next.items.keys())
        .filter(|id| state.items.get(*id) != next.items.get(*id))
        .cloned()
        .collect();
    ids.sort_by(|a, b| compare_strings(a, b));
    ids.dedup();
    let mut settings_changed: Vec<_> = state
        .shared_settings
        .keys()
        .chain(next.shared_settings.keys())
        .filter(|key| {
            match (
                state.shared_settings.get(*key),
                next.shared_settings.get(*key),
            ) {
                (Some(a), Some(b)) => !crate::equal_json(a, b),
                (None, None) => false,
                _ => true,
            }
        })
        .cloned()
        .collect();
    settings_changed.sort_by(|a, b| compare_strings(a, b));
    settings_changed.dedup();
    Ok(MergeResult {
        slots_changed: before_slots != materialize_quick_slots(&next),
        state: next,
        changed_item_ids: ids,
        settings_changed,
    })
}
pub fn compact_tombstones(state: &SyncReplicaState, acks: &[RevisionVector]) -> SyncReplicaState {
    let mut next = state.clone();
    if acks.is_empty() {
        return next;
    }
    let removable: Vec<_> = next
        .registers
        .clocks
        .iter()
        .filter(|(key, clock)| {
            key.starts_with("clip:")
                && key.ends_with(":delete")
                && acks.iter().all(|a| !is_operation_after(a, clock))
        })
        .map(|(k, _)| k.clone())
        .collect();
    for key in removable {
        next.registers.clocks.shift_remove(&key);
        next.registers.values.shift_remove(&key);
    }
    next
}
