use crate::{
    FileHistoryStore,
    order::{JsonOrder, catalog_entry_order, materialized_item_order},
    repository::WorkingCommit,
    types::*,
};
use desktop_contracts::{
    sync::{
        self, ClipReplaceBody, SyncEnvelope, SyncOperationKind, SyncRegisters,
        compare_hybrid_logical_clock, effective_replacement_lineage, is_superseded_by_replacement,
        next_local_clock, replacement_successor,
    },
    *,
};
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::{borrow::Cow, collections::HashSet, mem, sync::Arc};

fn with_entry_registers<T>(
    catalog: &mut StoredGenerationCatalog,
    work: impl FnOnce(&mut SyncRegisters, &[SharedCatalogEntry]) -> T,
) -> T {
    let mut registers = SyncRegisters {
        clocks: mem::take(&mut catalog.field_clocks),
        values: mem::take(&mut catalog.field_values),
    };
    let result = work(&mut registers, &catalog.snapshot.entries);
    catalog.field_clocks = registers.clocks;
    catalog.field_values = registers.values;
    result
}
fn with_registers<T>(
    catalog: &mut StoredGenerationCatalog,
    work: impl FnOnce(&mut SyncRegisters) -> T,
) -> T {
    with_entry_registers(catalog, |registers, _| work(registers))
}
fn newer(clock: &HybridLogicalClock, old: Option<&HybridLogicalClock>) -> bool {
    old.is_none_or(|c| compare_hybrid_logical_clock(clock, c).is_gt())
}
fn set_register(
    catalog: &mut StoredGenerationCatalog,
    key: String,
    clock: &HybridLogicalClock,
    value: Value,
) {
    catalog.field_clocks.insert(key.clone(), clock.clone());
    catalog.field_values.insert(key, value);
}
fn changed(working: &mut WorkingCommit, id: &str) {
    if !working.commit.ids.iter().any(|i| i == id) {
        working.commit.ids.push(id.into());
    }
}
fn require_entry<'a>(
    catalog: &'a StoredGenerationCatalog,
    id: &str,
) -> DesktopResult<&'a HistoryCatalogEntry> {
    catalog
        .snapshot
        .entries
        .iter()
        .find(|e| e.id == id)
        .map(AsRef::as_ref)
        .ok_or_else(|| DesktopError::invalid("Clipboard item no longer exists"))
}

fn seed_item(
    catalog: &mut StoredGenerationCatalog,
    mut item: ClipboardItem,
    clock: &HybridLogicalClock,
) -> ClipboardItem {
    let key = format!("clip:{}:pin", item.id);
    if catalog.field_values.contains_key(&key)
        && catalog
            .field_clocks
            .get(&key)
            .is_some_and(|old| newer(old, Some(clock)))
    {
        item.is_pinned = catalog.field_values.get(&key) == Some(&Value::Bool(true));
    } else {
        set_register(catalog, key, clock, json!(item.is_pinned));
    }
    // Repository order differs deliberately from the pure replica's metadata table.
    for (field, value) in [
        ("language", json!(item.language)),
        ("snippet", json!(item.snippet_tag)),
        ("ocr", json!(item.ocr_text)),
    ] {
        let key = format!("clip:{}:{field}", item.id);
        if catalog.field_values.contains_key(&key)
            && catalog
                .field_clocks
                .get(&key)
                .is_some_and(|old| newer(old, Some(clock)))
        {
            let value = catalog.field_values[&key].as_str().map(str::to_owned);
            match field {
                "language" => item.language = value,
                "snippet" => item.snippet_tag = value,
                "ocr" => {
                    item.ocr_text = if item.clip_type == ClipboardType::Image {
                        value
                    } else {
                        None
                    }
                }
                _ => unreachable!(),
            }
        } else {
            set_register(catalog, key, clock, value);
        }
    }
    item
}
fn drop_entry(working: &mut WorkingCommit, id: &str, preserve_pending: bool) {
    let before = working.catalog.snapshot.entries.len();
    working.catalog.snapshot.entries.retain(|e| e.id != id);
    if before != working.catalog.snapshot.entries.len() {
        changed(working, id);
    }
    working.catalog.payload_revisions.shift_remove(id);
    working.catalog.thumbnail_revisions.shift_remove(id);
    working.catalog.thumbnail_media_revisions.shift_remove(id);
    working.catalog.link_preview_revisions.shift_remove(id);
    if !preserve_pending {
        working.payloads.shift_remove(id);
        working.payload_orders.shift_remove(id);
        working.thumbnails.shift_remove(id);
    }
}
pub(crate) fn rebuild_slots(catalog: &mut StoredGenerationCatalog, slots: &mut Vec<QuickSlot>) {
    let mut candidates = Vec::new();
    with_entry_registers(catalog, |registers, entries| {
        let live: HashSet<_> = entries.iter().map(|e| e.id.as_str()).collect();
        for slot in 1..=9 {
            let key = format!("slot:{slot}");
            if let (Some(assigned), Some(clock)) = (
                registers.values.get(&key).and_then(Value::as_str),
                registers.clocks.get(&key),
            ) {
                let id = if live.contains(assigned) {
                    Some(assigned.to_owned())
                } else {
                    replacement_successor(registers, assigned, |id| live.contains(id))
                };
                if let Some(item_id) = id {
                    candidates.push((QuickSlot { slot, item_id }, clock.clone()));
                }
            }
        }
    });
    candidates
        .sort_by(|(a, ac), (b, bc)| compare_hybrid_logical_clock(bc, ac).then(a.slot.cmp(&b.slot)));
    slots.clear();
    let mut assigned = HashSet::new();
    for (slot, _) in candidates {
        if assigned.insert(slot.item_id.clone()) {
            slots.push(slot);
        }
    }
    slots.sort_by_key(|s| s.slot);
}
fn resolve_tags(working: &mut WorkingCommit) {
    let tags = with_entry_registers(&mut working.catalog, |registers, entries| {
        sync::materialize_snippet_tag_values(
            registers,
            entries
                .iter()
                .map(|entry| (entry.id.as_str(), entry.clip_type)),
        )
    });
    let mut changed_ids = Vec::new();
    for entry in &mut working.catalog.snapshot.entries {
        let tag = tags.get(&entry.id).cloned();
        if entry.snippet_tag != tag {
            if let Some(order) = working.catalog.entry_orders.get_mut(&entry.id) {
                let order = Arc::make_mut(order);
                if tag.is_some() {
                    order.touch("snippetTag");
                } else {
                    order.remove("snippetTag");
                }
            }
            entry.snippet_tag = tag;
            changed_ids.push(entry.id.clone());
        }
    }
    for id in changed_ids {
        changed(working, &id);
    }
}
impl FileHistoryStore {
    pub(crate) fn begin_commit(&self, state: &RepositoryState) -> DesktopResult<WorkingCommit> {
        let generation = self.next_generation()?;
        let mut catalog = state.loaded.catalog.clone();
        catalog.generation = generation.clone();
        catalog.previous_generation = Some(state.generation.clone());
        catalog
            .undo_tombstones
            .retain(|_, t| t.expires_at >= self.inner.options.clock.now_ms());
        Ok(WorkingCommit {
            generation,
            catalog,
            settings: state.loaded.shared_settings.clone(),
            slots: state.loaded.quick_slots.clone(),
            vector: state.vector.clone(),
            payloads: IndexMap::new(),
            payload_orders: IndexMap::new(),
            thumbnails: IndexMap::new(),
            previews: IndexMap::new(),
            operations: vec![],
            commit: Commit::default(),
        })
    }
    pub(crate) fn local_operation(
        &self,
        kind: SyncOperationKind,
        target: &str,
        body: Value,
        vector: &mut RevisionVector,
    ) -> DesktopResult<SyncOperation> {
        let clock = next_local_clock(
            vector,
            &self.inner.options.actor_id,
            self.inner.options.clock.now_ms(),
        )?;
        advance_vector(vector, &clock);
        Ok(SyncOperation {
            schema_version: 1,
            operation_id: self.inner.options.ids.create_id(),
            actor_id: clock.actor_id.clone(),
            clock,
            kind,
            target_id: target.into(),
            fingerprint: None,
            encrypted_body: SyncEnvelope::Plain { body },
        })
    }
    async fn working_payload<'a>(
        &self,
        working: &'a WorkingCommit,
        id: &str,
    ) -> DesktopResult<Option<Cow<'a, HistoryPayload>>> {
        if let Some(payload) = working.payloads.get(id) {
            return Ok(Some(Cow::Borrowed(payload)));
        }
        if let Some(revision) = working.catalog.payload_revisions.get(id) {
            Ok(self.read_payload(id, revision).await?.map(Cow::Owned))
        } else {
            Ok(None)
        }
    }
    async fn stage_item(
        &self,
        working: &mut WorkingCommit,
        item: ClipboardItem,
        raw_item: Option<&Value>,
    ) -> DesktopResult<()> {
        let payload = HistoryPayload::from(&item);
        let media = working.catalog.snapshot.media_revision + 1.0;
        let thumbnail = if item.clip_type == ClipboardType::Image {
            Some(self.create_thumbnail(&payload, media).await?)
        } else if item.clip_type == ClipboardType::File
            && item
                .files
                .iter()
                .flatten()
                .any(|f| f.preview.as_ref().is_some_and(|p| p.kind == "image"))
        {
            self.create_thumbnail(&payload, media).await.ok()
        } else {
            None
        };
        let mut entry = HistoryCatalogEntry::from_item(&item);
        if let Some(thumbnail) = thumbnail {
            working.catalog.snapshot.media_revision += 1.0;
            working.thumbnails.insert(item.id.clone(), thumbnail);
            working
                .catalog
                .thumbnail_revisions
                .insert(item.id.clone(), working.generation.clone());
            working
                .catalog
                .thumbnail_media_revisions
                .insert(item.id.clone(), working.catalog.snapshot.media_revision);
            entry.thumbnail_state = "ready".into();
        } else {
            working.thumbnails.shift_remove(&item.id);
            working.catalog.thumbnail_revisions.shift_remove(&item.id);
            working
                .catalog
                .thumbnail_media_revisions
                .shift_remove(&item.id);
        }
        working.catalog.entry_orders.insert(
            item.id.clone(),
            Arc::new(catalog_entry_order(&entry, raw_item)),
        );
        if let Some(raw) = raw_item.and_then(|raw| raw.get("files")) {
            let mut order = JsonOrder::fixed_object(&["id", "type", "content", "files"]);
            order.set_child(
                "files",
                JsonOrder::capture(raw, &serde_json::to_value(&payload.files)?),
            );
            working.payload_orders.insert(item.id.clone(), order);
        } else {
            working.payload_orders.shift_remove(&item.id);
        }
        working.catalog.snapshot.entries.retain(|e| e.id != item.id);
        working.catalog.snapshot.entries.push(entry.into());
        working
            .catalog
            .payload_revisions
            .insert(item.id.clone(), working.generation.clone());
        working.payloads.insert(item.id.clone(), payload);
        changed(working, &item.id);
        Ok(())
    }
    async fn apply_upsert(
        &self,
        working: &mut WorkingCommit,
        item: ClipboardItem,
        clock: &HybridLogicalClock,
        raw_item: Option<&Value>,
    ) -> DesktopResult<Option<ClipboardItem>> {
        let content = format!("clip:{}:content", item.id);
        let delete = format!("clip:{}:delete", item.id);
        if !newer(clock, working.catalog.field_clocks.get(&content))
            || !newer(clock, working.catalog.field_clocks.get(&delete))
        {
            return Ok(None);
        }
        let unchanged_link = item.clip_type == ClipboardType::Link
            && self
                .working_payload(working, &item.id)
                .await?
                .is_some_and(|p| p.clip_type == ClipboardType::Link && p.content == item.content);
        let committed = seed_item(&mut working.catalog, item, clock);
        if !unchanged_link {
            working
                .catalog
                .link_preview_revisions
                .shift_remove(&committed.id);
        }
        working.catalog.field_clocks.insert(content, clock.clone());
        with_registers(&mut working.catalog, |registers| {
            sync::write_content_origin(registers, &committed.id, clock, None)
        });
        let superseded = with_registers(&mut working.catalog, |registers| {
            is_superseded_by_replacement(registers, &committed.id)
        });
        if superseded {
            drop_entry(working, &committed.id, false);
        } else {
            self.stage_item(working, committed.clone(), raw_item)
                .await?;
        }
        Ok(Some(committed))
    }
    async fn apply_replacement(
        &self,
        working: &mut WorkingCommit,
        body: ClipReplaceBody,
        clock: &HybridLogicalClock,
        raw_item: Option<&Value>,
    ) -> DesktopResult<Option<ClipboardItem>> {
        with_registers(&mut working.catalog, |registers| {
            sync::write_clip_replace_registers(registers, &body, clock)
        });
        let id = &body.item.id;
        let content = format!("clip:{id}:content");
        let delete = format!("clip:{id}:delete");
        let mut committed = None;
        if newer(clock, working.catalog.field_clocks.get(&content))
            && newer(clock, working.catalog.field_clocks.get(&delete))
        {
            let item = seed_item(&mut working.catalog, body.item.clone(), clock);
            working.catalog.field_clocks.insert(content, clock.clone());
            with_registers(&mut working.catalog, |r| {
                sync::write_content_origin(r, id, clock, Some(&body.lineage))
            });
            if !with_registers(&mut working.catalog, |r| {
                is_superseded_by_replacement(r, id)
            }) {
                working.catalog.link_preview_revisions.shift_remove(id);
                self.stage_item(working, item.clone(), raw_item).await?;
            }
            committed = Some(item);
        }
        let ids: Vec<_> = working
            .catalog
            .snapshot
            .entries
            .iter()
            .map(|e| e.id.clone())
            .collect();
        for id in ids {
            if with_registers(&mut working.catalog, |r| {
                is_superseded_by_replacement(r, &id)
            }) {
                drop_entry(working, &id, false);
            }
        }
        Ok(committed)
    }
    async fn replace_locally(
        &self,
        working: &mut WorkingCommit,
        from: &str,
        item: ClipboardItem,
    ) -> DesktopResult<()> {
        let order = materialized_item_order(
            &item,
            working.catalog.entry_orders.get(from).map(Arc::as_ref),
        );
        let raw_item = order.apply(serde_json::to_value(&item)?);
        let lineage = with_registers(&mut working.catalog, |r| {
            effective_replacement_lineage(r, from)
        });
        if let Some(lineage) = lineage {
            let mut body = ClipReplaceBody {
                from_id: from.into(),
                lineage,
                item,
            };
            let mut operation = self.local_operation(
                SyncOperationKind::ClipReplace,
                &body.item.id,
                json!({"fromId":body.from_id,"lineage":body.lineage,"item":raw_item}),
                &mut working.vector,
            )?;
            if let Some(committed) = self
                .apply_replacement(working, body.clone(), &operation.clock, Some(&raw_item))
                .await?
            {
                body.item = committed;
            }
            operation.encrypted_body = SyncEnvelope::Plain {
                body: json!({"fromId":body.from_id,"lineage":body.lineage,"item":order.apply(serde_json::to_value(&body.item)?)}),
            };
            working.operations.push(operation);
            return Ok(());
        }
        let mut operation = self.local_operation(
            SyncOperationKind::ClipUpsert,
            &item.id,
            json!({"item":raw_item}),
            &mut working.vector,
        )?;
        let committed = self
            .apply_upsert(working, item.clone(), &operation.clock, Some(&raw_item))
            .await?
            .unwrap_or_else(|| item.clone());
        operation.encrypted_body = SyncEnvelope::Plain {
            body: json!({"item":order.apply(serde_json::to_value(&committed)?)}),
        };
        working.operations.push(operation);
        if from == item.id {
            return Ok(());
        }
        let removal = self.local_operation(
            SyncOperationKind::ClipDelete,
            from,
            json!({"deleted":true}),
            &mut working.vector,
        )?;
        working
            .catalog
            .field_clocks
            .insert(format!("clip:{from}:delete"), removal.clock.clone());
        working.operations.push(removal);
        drop_entry(working, from, false);
        let slots: Vec<_> = working
            .slots
            .iter()
            .filter(|s| s.item_id == from)
            .map(|s| s.slot)
            .collect();
        for slot in slots {
            let operation = self.local_operation(
                SyncOperationKind::SlotAssign,
                &slot.to_string(),
                json!({"slot":slot,"itemId":item.id}),
                &mut working.vector,
            )?;
            set_register(
                &mut working.catalog,
                format!("clip:{}:pin", item.id),
                &operation.clock,
                json!(true),
            );
            set_register(
                &mut working.catalog,
                format!("slot:{slot}"),
                &operation.clock,
                json!(item.id),
            );
            working.operations.push(operation);
        }
        Ok(())
    }
    async fn seal_operations(&self, operations: &mut [SyncOperation]) -> DesktopResult<()> {
        if self.crypto().is_encrypted() {
            for operation in operations {
                let SyncEnvelope::Plain { body } = &operation.encrypted_body else {
                    return Err(DesktopError::invalid(
                        "Local sync operation already has an encrypted body",
                    ));
                };
                operation.encrypted_body = self
                    .crypto()
                    .encrypt_sync_body(operation.kind, &operation.target_id, body)
                    .await?;
            }
        }
        Ok(())
    }
    fn record_operations(working: &mut WorkingCommit) {
        for operation in &working.operations {
            working
                .catalog
                .applied_operation_ids
                .push(operation.operation_id.clone());
            working.catalog.operation_log.push(OperationReference {
                operation_id: operation.operation_id.clone(),
                actor_id: operation.actor_id.clone(),
                clock: operation.clock.clone(),
                storage_id: None,
            });
        }
    }
    pub(crate) async fn build_local_commit(
        &self,
        state: &RepositoryState,
        commands: Vec<HistoryCommand>,
        provided_orders: Option<&IndexMap<String, JsonOrder>>,
    ) -> DesktopResult<Option<WorkingCommit>> {
        let reason = command_reason(&commands);
        let only_replace = commands
            .iter()
            .all(|c| matches!(c, HistoryCommand::ReplaceContent { .. }));
        let mut working = self.begin_commit(state)?;
        let mut deleted: IndexMap<String, StoredUndoItem> = IndexMap::new();
        let mut replacement: Option<(Replacement, StoredUndoItem)> = None;
        let mut restored_replacement = None;
        for command in commands {
            match command {
                HistoryCommand::Put(item) => {
                    let item = parse_item(&serde_json::to_value(item)?)?;
                    let existing = working
                        .catalog
                        .snapshot
                        .entries
                        .iter()
                        .find(|e| e.id == item.id)
                        .cloned();
                    let mut duplicates = Vec::new();
                    if self.inner.options.deduplicate_content {
                        let normalized =
                            validation::normalize_content(&item.content, item.clip_type);
                        for entry in &working.catalog.snapshot.entries {
                            if entry.id != item.id
                                && entry.clip_type == item.clip_type
                                && let Some(payload) =
                                    self.working_payload(&working, &entry.id).await?
                                && validation::normalize_content(&payload.content, entry.clip_type)
                                    == normalized
                            {
                                duplicates.push(entry.clone());
                            }
                        }
                    }
                    let mut source_order = provided_orders
                        .and_then(|orders| orders.get(&item.id))
                        .cloned()
                        .unwrap_or_else(|| {
                            JsonOrder::native(&serde_json::to_value(&item).expect("clipboard item"))
                        });
                    for field in [
                        "isPinned",
                        "language",
                        "customCategory",
                        "exclusiveCategory",
                        "sourceContext",
                        "sourceApp",
                        "snippetTag",
                    ] {
                        source_order.touch(field);
                    }
                    if item.clip_type == ClipboardType::Image {
                        source_order.touch("ocrText");
                    }
                    let newest = duplicates
                        .iter()
                        .reduce(|a, b| if b.timestamp > a.timestamp { b } else { a });
                    let mut source = item.clone();
                    source.is_pinned |= existing.as_ref().is_some_and(|e| e.is_pinned)
                        || duplicates.iter().any(|e| e.is_pinned);
                    source.language = source
                        .language
                        .or_else(|| existing.as_ref().and_then(|e| e.language.clone()))
                        .or_else(|| newest.and_then(|e| e.language.clone()));
                    source.custom_category = source
                        .custom_category
                        .or_else(|| existing.as_ref().and_then(|e| e.custom_category.clone()))
                        .or_else(|| newest.and_then(|e| e.custom_category.clone()));
                    source.exclusive_category = source
                        .exclusive_category
                        .or_else(|| existing.as_ref().and_then(|e| e.exclusive_category.clone()))
                        .or_else(|| newest.and_then(|e| e.exclusive_category.clone()));
                    source.source_context = source
                        .source_context
                        .or_else(|| existing.as_ref().and_then(|e| e.source_context.clone()))
                        .or_else(|| newest.and_then(|e| e.source_context.clone()));
                    source.source_app = source
                        .source_app
                        .or_else(|| existing.as_ref().and_then(|e| e.source_app.clone()))
                        .or_else(|| newest.and_then(|e| e.source_app.clone()));
                    source.snippet_tag = source
                        .snippet_tag
                        .or_else(|| existing.as_ref().and_then(|e| e.snippet_tag.clone()))
                        .or_else(|| newest.and_then(|e| e.snippet_tag.clone()));
                    if source.clip_type == ClipboardType::Image {
                        source.ocr_text = source
                            .ocr_text
                            .or_else(|| existing.as_ref().and_then(|e| e.ocr_text.clone()))
                            .or_else(|| newest.and_then(|e| e.ocr_text.clone()));
                    }
                    for (field, absent) in [
                        ("sourceContext", item.source_context.is_none()),
                        ("sourceApp", item.source_app.is_none()),
                    ] {
                        if absent {
                            let inherited = existing
                                .as_ref()
                                .filter(|e| {
                                    if field == "sourceContext" {
                                        e.source_context.is_some()
                                    } else {
                                        e.source_app.is_some()
                                    }
                                })
                                .or(newest);
                            if let Some(child) = inherited
                                .and_then(|e| working.catalog.entry_orders.get(&e.id))
                                .and_then(|order| order.child(field))
                            {
                                source_order.set_child(field, child.clone());
                            }
                        }
                    }
                    let duplicate_ids: HashSet<_> =
                        duplicates.iter().map(|e| e.id.as_str()).collect();
                    let duplicate_slots: Vec<_> = working
                        .slots
                        .iter()
                        .filter(|s| duplicate_ids.contains(s.item_id.as_str()))
                        .cloned()
                        .collect();
                    let retained_slot = newest
                        .and_then(|e| duplicate_slots.iter().find(|s| s.item_id == e.id))
                        .or(duplicate_slots.first())
                        .map(|s| s.slot);
                    let has_slot = working.slots.iter().any(|s| s.item_id == item.id);
                    for duplicate in &duplicates {
                        let operation = self.local_operation(
                            SyncOperationKind::ClipDelete,
                            &duplicate.id,
                            json!({"deleted":true}),
                            &mut working.vector,
                        )?;
                        working.catalog.field_clocks.insert(
                            format!("clip:{}:delete", duplicate.id),
                            operation.clock.clone(),
                        );
                        working.operations.push(operation);
                        drop_entry(&mut working, &duplicate.id, false);
                    }
                    for slot in &duplicate_slots {
                        let operation = self.local_operation(
                            SyncOperationKind::SlotRemove,
                            &slot.slot.to_string(),
                            json!({"slot":slot.slot}),
                            &mut working.vector,
                        )?;
                        set_register(
                            &mut working.catalog,
                            format!("slot:{}", slot.slot),
                            &operation.clock,
                            Value::Null,
                        );
                        working.operations.push(operation);
                    }
                    working
                        .slots
                        .retain(|s| !duplicate_ids.contains(s.item_id.as_str()));
                    let raw_item = source_order.apply(serde_json::to_value(&source)?);
                    let mut operation = self.local_operation(
                        SyncOperationKind::ClipUpsert,
                        &item.id,
                        json!({"item":raw_item}),
                        &mut working.vector,
                    )?;
                    let committed = self
                        .apply_upsert(&mut working, source, &operation.clock, Some(&raw_item))
                        .await?
                        .ok_or_else(|| {
                            DesktopError::invalid("Local upsert clock did not advance")
                        })?;
                    operation.encrypted_body = SyncEnvelope::Plain {
                        body: json!({"item":source_order.apply(serde_json::to_value(&committed)?)}),
                    };
                    working.operations.push(operation);
                    if !has_slot && let Some(slot) = retained_slot {
                        let assignment = self.local_operation(
                            SyncOperationKind::SlotAssign,
                            &slot.to_string(),
                            json!({"slot":slot,"itemId":item.id}),
                            &mut working.vector,
                        )?;
                        set_register(
                            &mut working.catalog,
                            format!("clip:{}:pin", item.id),
                            &assignment.clock,
                            json!(true),
                        );
                        set_register(
                            &mut working.catalog,
                            format!("slot:{slot}"),
                            &assignment.clock,
                            json!(item.id),
                        );
                        working.operations.push(assignment);
                    }
                }
                HistoryCommand::Delete(ids) => {
                    let ids: HashSet<_> =
                        ids.into_iter().filter(|s| !trim_js(s).is_empty()).collect();
                    self.delete_local(&mut working, &ids, &mut deleted)?;
                }
                HistoryCommand::Clear => {
                    let ids = working
                        .catalog
                        .snapshot
                        .entries
                        .iter()
                        .map(|e| e.id.clone())
                        .collect();
                    self.delete_local(&mut working, &ids, &mut deleted)?;
                }
                HistoryCommand::Restore(token) => {
                    let tombstone = working
                        .catalog
                        .undo_tombstones
                        .get(&token)
                        .filter(|t| t.expires_at >= self.inner.options.clock.now_ms())
                        .cloned()
                        .ok_or_else(|| DesktopError::invalid("Undo token is missing or expired"))?;
                    if let Some(edit) = &tombstone.replacement {
                        let stored = tombstone
                            .items
                            .iter()
                            .find(|s| s.entry.id == edit.from)
                            .ok_or_else(|| DesktopError::invalid("Missing Undo replacement"))?;
                        let payload = self
                            .read_payload(&stored.entry.id, &stored.payload_revision)
                            .await?
                            .ok_or_else(|| DesktopError::invalid("Missing Undo payload"))?;
                        self.replace_locally(
                            &mut working,
                            &edit.to,
                            self.materialize(&stored.entry, &payload),
                        )
                        .await?;
                        restored_replacement = Some(Replacement {
                            from: edit.to.clone(),
                            to: edit.from.clone(),
                        });
                    }
                    for stored in tombstone.items.iter().filter(|s| {
                        tombstone
                            .replacement
                            .as_ref()
                            .is_none_or(|r| r.from != s.entry.id)
                    }) {
                        let payload = self
                            .read_payload(&stored.entry.id, &stored.payload_revision)
                            .await?
                            .ok_or_else(|| DesktopError::invalid("Missing Undo payload"))?;
                        let mut item = self.materialize(&stored.entry, &payload);
                        let item_order = materialized_item_order(&item, Some(&stored.entry_order));
                        let mut operation = self.local_operation(
                            SyncOperationKind::ClipUpsert,
                            &item.id,
                            json!({"item":item_order.apply(serde_json::to_value(&item)?)}),
                            &mut working.vector,
                        )?;
                        item = seed_item(&mut working.catalog, item, &operation.clock);
                        operation.encrypted_body = SyncEnvelope::Plain {
                            body: json!({"item":item_order.apply(serde_json::to_value(&item)?)}),
                        };
                        working
                            .catalog
                            .field_clocks
                            .insert(format!("clip:{}:content", item.id), operation.clock.clone());
                        with_registers(&mut working.catalog, |r| {
                            sync::write_content_origin(r, &item.id, &operation.clock, None)
                        });
                        working.operations.push(operation);
                        let mut entry = stored.entry.clone();
                        entry.is_pinned = item.is_pinned;
                        entry.language = item.language;
                        entry.ocr_text = item.ocr_text;
                        entry.snippet_tag = item.snippet_tag;
                        working
                            .catalog
                            .snapshot
                            .entries
                            .retain(|e| e.id != entry.id);
                        working.catalog.snapshot.entries.push(entry.into());
                        working
                            .catalog
                            .payload_revisions
                            .insert(item.id.clone(), stored.payload_revision.clone());
                        if let Some(revision) = &stored.thumbnail_revision {
                            working
                                .catalog
                                .thumbnail_revisions
                                .insert(item.id.clone(), revision.clone());
                            if let Some(media) = stored.thumbnail_media_revision {
                                working
                                    .catalog
                                    .thumbnail_media_revisions
                                    .insert(item.id.clone(), media);
                            } else {
                                working
                                    .catalog
                                    .thumbnail_media_revisions
                                    .shift_remove(&item.id);
                            }
                        } else {
                            working.catalog.thumbnail_revisions.shift_remove(&item.id);
                            working
                                .catalog
                                .thumbnail_media_revisions
                                .shift_remove(&item.id);
                        }
                        changed(&mut working, &item.id);
                        working
                            .catalog
                            .entry_orders
                            .insert(item.id.clone(), stored.entry_order.clone());
                        for field in ["language", "ocrText", "snippetTag"] {
                            working.catalog.touch_entry(&item.id, field);
                        }
                    }
                    working.catalog.undo_tombstones.shift_remove(&token);
                }
                HistoryCommand::SetPinned { id, pinned } => {
                    let entry = working
                        .catalog
                        .snapshot
                        .entries
                        .iter_mut()
                        .find(|e| e.id == id)
                        .ok_or_else(|| DesktopError::invalid("Clipboard item no longer exists"))?;
                    entry.is_pinned = pinned;
                    changed(&mut working, &id);
                    let operation = self.local_operation(
                        SyncOperationKind::PinSet,
                        &id,
                        json!({"isPinned":pinned}),
                        &mut working.vector,
                    )?;
                    set_register(
                        &mut working.catalog,
                        format!("clip:{id}:pin"),
                        &operation.clock,
                        json!(pinned),
                    );
                    working.operations.push(operation);
                }
                HistoryCommand::UpdateLanguage { id, language } => {
                    let entry = working
                        .catalog
                        .snapshot
                        .entries
                        .iter_mut()
                        .find(|e| e.id == id)
                        .ok_or_else(|| DesktopError::invalid("Clipboard item no longer exists"))?;
                    entry.language = Some(language.clone());
                    working.catalog.touch_entry(&id, "language");
                    changed(&mut working, &id);
                    let operation = self.local_operation(
                        SyncOperationKind::LanguageSet,
                        &id,
                        json!({"language":language}),
                        &mut working.vector,
                    )?;
                    set_register(
                        &mut working.catalog,
                        format!("clip:{id}:language"),
                        &operation.clock,
                        json!(language),
                    );
                    working.operations.push(operation);
                }
                HistoryCommand::SetOcrText { id, text } => {
                    let entry = working
                        .catalog
                        .snapshot
                        .entries
                        .iter_mut()
                        .find(|e| e.id == id)
                        .ok_or_else(|| DesktopError::invalid("Clipboard item no longer exists"))?;
                    if entry.clip_type != ClipboardType::Image || string_len(&text) > 20_000 {
                        return Err(DesktopError::invalid("Invalid OCR text"));
                    }
                    entry.ocr_text = Some(text.clone());
                    working.catalog.touch_entry(&id, "ocrText");
                    changed(&mut working, &id);
                    let operation = self.local_operation(
                        SyncOperationKind::OcrSet,
                        &id,
                        json!({"ocrText":text}),
                        &mut working.vector,
                    )?;
                    set_register(
                        &mut working.catalog,
                        format!("clip:{id}:ocr"),
                        &operation.clock,
                        json!(text),
                    );
                    working.operations.push(operation);
                }
                HistoryCommand::SetSnippetTag { id, tag } => {
                    let normalized = match tag {
                        Some(tag) => Some(
                            validation::normalize_snippet_tag(&tag)
                                .ok_or_else(|| DesktopError::invalid("Invalid snippet tag"))?,
                        ),
                        None => None,
                    };
                    let entry = working
                        .catalog
                        .snapshot
                        .entries
                        .iter_mut()
                        .find(|e| e.id == id)
                        .ok_or_else(|| DesktopError::invalid("Clipboard item no longer exists"))?;
                    if normalized.is_some() && !entry.clip_type.snippet_capable() {
                        return Err(DesktopError::invalid("Snippet tags require a text clip"));
                    }
                    entry.snippet_tag = normalized.clone();
                    working.catalog.touch_entry(&id, "snippetTag");
                    changed(&mut working, &id);
                    let operation = self.local_operation(
                        SyncOperationKind::SnippetSet,
                        &id,
                        json!({"snippetTag":normalized}),
                        &mut working.vector,
                    )?;
                    set_register(
                        &mut working.catalog,
                        format!("clip:{id}:snippet"),
                        &operation.clock,
                        json!(normalized),
                    );
                    working.operations.push(operation);
                }
                HistoryCommand::ReplaceContent { id, content } => {
                    if replacement.is_some() {
                        return Err(DesktopError::invalid(
                            "A transaction replaces at most one clip",
                        ));
                    }
                    let entry = require_entry(&working.catalog, &id)?.clone();
                    if trim_js(&content).is_empty()
                        || entry.clip_type == ClipboardType::File
                        || entry.clip_type == ClipboardType::Image
                            && !content.starts_with("data:image/")
                    {
                        return Err(DesktopError::invalid("Invalid clip content"));
                    }
                    if working.payloads.contains_key(&id) {
                        return Err(DesktopError::invalid(
                            "A clip cannot be edited in its own transaction",
                        ));
                    }
                    let revision = working
                        .catalog
                        .payload_revisions
                        .get(&id)
                        .ok_or_else(|| DesktopError::invalid("Missing payload"))?
                        .clone();
                    let payload = self
                        .read_payload(&id, &revision)
                        .await?
                        .ok_or_else(|| DesktopError::invalid("Missing payload"))?;
                    if payload.content == content {
                        continue;
                    }
                    let to = self.crypto().clip_id(entry.clip_type, &content).await?;
                    if to != id && working.catalog.snapshot.entries.iter().any(|e| e.id == to) {
                        return Err(DesktopError::invalid(
                            "Replacement content matches another clip",
                        ));
                    }
                    let stored = StoredUndoItem {
                        entry: entry.clone(),
                        payload_revision: revision,
                        thumbnail_revision: working.catalog.thumbnail_revisions.get(&id).cloned(),
                        thumbnail_media_revision: working
                            .catalog
                            .thumbnail_media_revisions
                            .get(&id)
                            .copied(),
                        entry_order: working
                            .catalog
                            .entry_orders
                            .get(&id)
                            .cloned()
                            .unwrap_or_else(|| Arc::new(catalog_entry_order(&entry, None))),
                    };
                    replacement = Some((
                        Replacement {
                            from: id.clone(),
                            to: to.clone(),
                        },
                        stored,
                    ));
                    let mut edited = self.materialize(&entry, &payload);
                    edited.id = to.clone();
                    edited.position_id = if to == id {
                        entry.position_id
                    } else {
                        Some(entry.position_id.unwrap_or(id.clone()))
                    };
                    edited.content = content;
                    edited.searchable_text = None;
                    edited.ocr_text = None;
                    self.replace_locally(&mut working, &id, edited).await?;
                }
                HistoryCommand::AssignQuickSlot {
                    slot,
                    item_id,
                    replace,
                } => {
                    if !(1..=9).contains(&slot) {
                        return Err(DesktopError::invalid("Invalid Quick Slot number"));
                    }
                    require_entry(&working.catalog, &item_id)?;
                    if working
                        .slots
                        .iter()
                        .any(|s| s.slot == slot && s.item_id != item_id)
                        && !replace
                    {
                        return Err(DesktopError::new(
                            "QUICK_SLOT_OCCUPIED",
                            format!("Quick Slot {slot} is occupied"),
                        ));
                    }
                    if let Some(old) = working
                        .slots
                        .iter()
                        .find(|s| s.item_id == item_id && s.slot != slot)
                        .map(|s| s.slot)
                    {
                        let operation = self.local_operation(
                            SyncOperationKind::SlotRemove,
                            &old.to_string(),
                            json!({"slot":old}),
                            &mut working.vector,
                        )?;
                        set_register(
                            &mut working.catalog,
                            format!("slot:{old}"),
                            &operation.clock,
                            Value::Null,
                        );
                        working.operations.push(operation);
                    }
                    working
                        .catalog
                        .snapshot
                        .entries
                        .iter_mut()
                        .find(|e| e.id == item_id)
                        .expect("required entry")
                        .is_pinned = true;
                    changed(&mut working, &item_id);
                    let pin = self.local_operation(
                        SyncOperationKind::PinSet,
                        &item_id,
                        json!({"isPinned":true}),
                        &mut working.vector,
                    )?;
                    set_register(
                        &mut working.catalog,
                        format!("clip:{item_id}:pin"),
                        &pin.clock,
                        json!(true),
                    );
                    working.operations.push(pin);
                    let operation = self.local_operation(
                        SyncOperationKind::SlotAssign,
                        &slot.to_string(),
                        json!({"slot":slot,"itemId":item_id}),
                        &mut working.vector,
                    )?;
                    set_register(
                        &mut working.catalog,
                        format!("clip:{item_id}:pin"),
                        &operation.clock,
                        json!(true),
                    );
                    set_register(
                        &mut working.catalog,
                        format!("slot:{slot}"),
                        &operation.clock,
                        json!(item_id),
                    );
                    working.operations.push(operation);
                    rebuild_slots(&mut working.catalog, &mut working.slots);
                }
                HistoryCommand::RemoveQuickSlot(slot) => {
                    if !(1..=9).contains(&slot) {
                        return Err(DesktopError::invalid("Invalid Quick Slot number"));
                    }
                    let operation = self.local_operation(
                        SyncOperationKind::SlotRemove,
                        &slot.to_string(),
                        json!({"slot":slot}),
                        &mut working.vector,
                    )?;
                    set_register(
                        &mut working.catalog,
                        format!("slot:{slot}"),
                        &operation.clock,
                        Value::Null,
                    );
                    working.operations.push(operation);
                    rebuild_slots(&mut working.catalog, &mut working.slots);
                }
                HistoryCommand::UpdateSettings(patch) => {
                    if patch.as_object().is_none_or(|m| m.is_empty()) {
                        continue;
                    }
                    let operation = self.local_operation(
                        SyncOperationKind::SharedSettingSet,
                        "shared-settings",
                        patch,
                        &mut working.vector,
                    )?;
                    let SyncEnvelope::Plain { body } = &operation.encrypted_body else {
                        unreachable!("new local operation is plain")
                    };
                    self.apply_remote_plain(&mut working, &operation, body)
                        .await?;
                    working.operations.push(operation);
                }
            }
        }
        if only_replace && working.operations.is_empty() {
            return Ok(None);
        }
        let tags: Vec<_> = working
            .catalog
            .snapshot
            .entries
            .iter()
            .filter_map(|e| e.snippet_tag.as_deref())
            .collect();
        if tags.iter().copied().collect::<HashSet<_>>().len() != tags.len() {
            return Err(DesktopError::new(
                "SNIPPET_TAG_CONFLICT",
                "SNIPPET_TAG_CONFLICT",
            ));
        }
        resolve_tags(&mut working);
        let mut tombstone_items: Vec<_> = deleted
            .into_iter()
            .filter(|(id, _)| !working.catalog.snapshot.entries.iter().any(|e| e.id == *id))
            .map(|(_, stored)| stored)
            .collect();
        if let Some((_, stored)) = &replacement {
            tombstone_items.push(stored.clone());
        }
        if !tombstone_items.is_empty() {
            let token = self.inner.options.ids.create_id();
            let expires = self.inner.options.clock.now_ms() + UNDO_WINDOW_MS;
            working.catalog.undo_tombstones.insert(
                token.clone(),
                StoredUndoTombstone {
                    token: token.clone(),
                    expires_at: expires,
                    items: tombstone_items,
                    replacement: replacement.as_ref().map(|(r, _)| r.clone()),
                },
            );
            working.commit.undo_token = Some(token);
            working.commit.expires_at = Some(expires);
        }
        working.commit.replacement = replacement.map(|(r, _)| r).or(restored_replacement);
        working.commit.reason = reason.into();
        rebuild_slots(&mut working.catalog, &mut working.slots);
        working.catalog.snapshot.revision += 1.0;
        working
            .catalog
            .snapshot
            .entries
            .sort_by(|a, b| compare_entries(a, b));
        self.seal_operations(&mut working.operations).await?;
        Self::record_operations(&mut working);
        Ok(Some(working))
    }
    fn delete_local(
        &self,
        working: &mut WorkingCommit,
        ids: &HashSet<String>,
        deleted: &mut IndexMap<String, StoredUndoItem>,
    ) -> DesktopResult<()> {
        let entries: Vec<_> = working
            .catalog
            .snapshot
            .entries
            .iter()
            .filter(|e| ids.contains(&e.id))
            .cloned()
            .collect();
        for entry in &entries {
            if let Some(revision) = working.catalog.payload_revisions.get(&entry.id) {
                deleted.insert(
                    entry.id.clone(),
                    StoredUndoItem {
                        entry: entry.as_ref().clone(),
                        payload_revision: revision.clone(),
                        thumbnail_revision: working
                            .catalog
                            .thumbnail_revisions
                            .get(&entry.id)
                            .cloned(),
                        thumbnail_media_revision: working
                            .catalog
                            .thumbnail_media_revisions
                            .get(&entry.id)
                            .copied(),
                        entry_order: working
                            .catalog
                            .entry_orders
                            .get(&entry.id)
                            .cloned()
                            .unwrap_or_else(|| Arc::new(catalog_entry_order(entry, None))),
                    },
                );
            }
        }
        for entry in &entries {
            // Undo may reference objects staged earlier in this same generation.
            drop_entry(working, &entry.id, true);
            changed(working, &entry.id);
            let operation = self.local_operation(
                SyncOperationKind::ClipDelete,
                &entry.id,
                json!({"deleted":true}),
                &mut working.vector,
            )?;
            working
                .catalog
                .field_clocks
                .insert(format!("clip:{}:delete", entry.id), operation.clock.clone());
            working.operations.push(operation);
        }
        let deleted_ids: HashSet<_> = entries.iter().map(|e| e.id.as_str()).collect();
        let slots: Vec<_> = working
            .slots
            .iter()
            .filter(|s| deleted_ids.contains(s.item_id.as_str()))
            .map(|s| s.slot)
            .collect();
        for slot in slots {
            let operation = self.local_operation(
                SyncOperationKind::SlotRemove,
                &slot.to_string(),
                json!({"slot":slot}),
                &mut working.vector,
            )?;
            set_register(
                &mut working.catalog,
                format!("slot:{slot}"),
                &operation.clock,
                Value::Null,
            );
            working.operations.push(operation);
        }
        working
            .slots
            .retain(|s| !deleted_ids.contains(s.item_id.as_str()));
        Ok(())
    }
    async fn apply_remote_plain(
        &self,
        working: &mut WorkingCommit,
        operation: &SyncOperation,
        body: &Value,
    ) -> DesktopResult<()> {
        let id = &operation.target_id;
        let clock = &operation.clock;
        match operation.kind {
            SyncOperationKind::ClipUpsert => {
                let raw = body
                    .get("item")
                    .ok_or_else(|| DesktopError::invalid("Invalid clip-upsert body"))?;
                let item = parse_item(raw)?;
                if item.id != *id {
                    return Err(DesktopError::invalid("Invalid clip-upsert target"));
                }
                self.apply_upsert(working, item, clock, Some(raw)).await?;
            }
            SyncOperationKind::ClipReplace => {
                let value: ClipReplaceBody = serde_json::from_value(body.clone())?;
                if value.item.id != *id
                    || trim_js(&value.from_id).is_empty()
                    || trim_js(&value.lineage.root_id).is_empty()
                    || body
                        .get("lineage")
                        .and_then(|l| l.get("generation"))
                        .is_none()
                    || value
                        .lineage
                        .generation
                        .as_ref()
                        .is_some_and(|c| !c.valid())
                {
                    return Err(DesktopError::invalid("Invalid clip-replace body"));
                }
                parse_item(
                    body.get("item")
                        .ok_or_else(|| DesktopError::invalid("Invalid replacement item"))?,
                )?;
                self.apply_replacement(working, value, clock, body.get("item"))
                    .await?;
            }
            SyncOperationKind::ClipDelete => {
                let key = format!("clip:{id}:delete");
                if newer(clock, working.catalog.field_clocks.get(&key))
                    && newer(
                        clock,
                        working
                            .catalog
                            .field_clocks
                            .get(&format!("clip:{id}:content")),
                    )
                {
                    drop_entry(working, id, false);
                    working.catalog.field_clocks.insert(key, clock.clone());
                    changed(working, id);
                }
            }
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
                    "ocr" => value.as_str().is_some_and(|s| string_len(s) <= 20_000),
                    _ => {
                        value.is_null()
                            || value.as_str().is_some_and(|s| {
                                validation::normalize_snippet_tag(s).as_deref() == Some(s)
                            })
                    }
                };
                if !valid {
                    return Err(DesktopError::invalid("Invalid metadata body"));
                }
                let key = format!("clip:{id}:{field}");
                if newer(clock, working.catalog.field_clocks.get(&key)) {
                    set_register(&mut working.catalog, key, clock, value.clone());
                    if field != "snippet"
                        && let Some(entry) = working
                            .catalog
                            .snapshot
                            .entries
                            .iter_mut()
                            .find(|e| e.id == *id)
                    {
                        let materialized = match field {
                            "pin" => {
                                entry.is_pinned = value == true;
                                true
                            }
                            "language" => {
                                entry.language = value.as_str().map(str::to_owned);
                                true
                            }
                            "ocr" if entry.clip_type == ClipboardType::Image => {
                                entry.ocr_text = value.as_str().map(str::to_owned);
                                true
                            }
                            _ => false,
                        };
                        if materialized {
                            if field == "language" {
                                working.catalog.touch_entry(id, "language");
                            } else if field == "ocr" {
                                working.catalog.touch_entry(id, "ocrText");
                            }
                            changed(working, id);
                        }
                    }
                }
            }
            SyncOperationKind::SlotAssign | SyncOperationKind::SlotRemove => {
                let slot = body
                    .get("slot")
                    .and_then(Value::as_f64)
                    .filter(|n| n.fract() == 0.0 && (1.0..=9.0).contains(n))
                    .ok_or_else(|| DesktopError::invalid("Invalid slot body"))?
                    as u8;
                if slot.to_string() != *id {
                    return Err(DesktopError::invalid("Invalid slot target"));
                }
                let item = body
                    .get("itemId")
                    .and_then(Value::as_str)
                    .filter(|s| !trim_js(s).is_empty());
                let assigning = operation.kind == SyncOperationKind::SlotAssign;
                if assigning && item.is_none() {
                    return Err(DesktopError::invalid("Invalid slot assignment"));
                }
                let key = format!("slot:{slot}");
                if newer(clock, working.catalog.field_clocks.get(&key)) {
                    set_register(
                        &mut working.catalog,
                        key,
                        clock,
                        if assigning { json!(item) } else { Value::Null },
                    );
                }
                if let Some(item) = item.filter(|_| assigning) {
                    let key = format!("clip:{item}:pin");
                    if newer(clock, working.catalog.field_clocks.get(&key)) {
                        set_register(&mut working.catalog, key, clock, json!(true));
                        if let Some(entry) = working
                            .catalog
                            .snapshot
                            .entries
                            .iter_mut()
                            .find(|e| e.id == item)
                        {
                            entry.is_pinned = true;
                            changed(working, item);
                        }
                    }
                }
            }
            SyncOperationKind::SharedSettingSet => {
                let patch = settings::normalize_sync_settings_patch(body)
                    .ok_or_else(|| DesktopError::invalid("Invalid shared-setting-set body"))?;
                if !settings::valid_sync_settings_patch(&working.settings, &patch) {
                    return Err(DesktopError::invalid("Invalid shared-setting-set body"));
                }
                for (field, value) in patch.as_object().expect("normalized settings") {
                    let key = format!("setting:{field}");
                    if newer(clock, working.catalog.field_clocks.get(&key)) {
                        set_register(&mut working.catalog, key, clock, value.clone());
                        working.settings = working.settings.merge(&json!({field:value}));
                    }
                }
            }
        }
        Ok(())
    }
    pub(crate) async fn build_remote_commit(
        &self,
        state: &RepositoryState,
        operations: Vec<SyncOperation>,
    ) -> DesktopResult<WorkingCommit> {
        let mut working = self.begin_commit(state)?;
        for operation in &operations {
            advance_vector(&mut working.vector, &operation.clock);
            let decrypted;
            let body = if self.crypto().is_encrypted() {
                decrypted = self.crypto().decrypt_sync_body(operation).await?;
                &decrypted
            } else {
                match &operation.encrypted_body {
                    SyncEnvelope::Plain { body } => body,
                    _ => {
                        return Err(DesktopError::new(
                            "UNSUPPORTED_CRYPTO_MODE",
                            "Encrypted operation requires encrypted profile",
                        ));
                    }
                }
            };
            self.apply_remote_plain(&mut working, operation, body)
                .await?;
        }
        working.operations = operations;
        Self::record_operations(&mut working);
        resolve_tags(&mut working);
        rebuild_slots(&mut working.catalog, &mut working.slots);
        working.catalog.snapshot.revision += 1.0;
        working
            .catalog
            .snapshot
            .entries
            .sort_by(|a, b| compare_entries(a, b));
        working.commit.reason = "native-sync".into();
        Ok(working)
    }
    pub(crate) async fn record_density_reset(&self) -> DesktopResult<()> {
        let state = self.state()?;
        let Some(floor) = &state.loaded.density_reset else {
            return Ok(());
        };
        let mut vector = state.vector.clone();
        advance_vector(&mut vector, floor);
        let mut operation = self.local_operation(
            SyncOperationKind::SharedSettingSet,
            "shared-settings",
            json!({"tooltipDensity":"compact"}),
            &mut vector,
        )?;
        self.seal_operations(std::slice::from_mut(&mut operation))
            .await?;
        let mut working = self.build_remote_commit(&state, vec![operation]).await?;
        working.commit.reason = "settings-change".into();
        self.persist_commit(working).await?;
        Ok(())
    }
}
fn command_reason(commands: &[HistoryCommand]) -> &'static str {
    fn name(command: &HistoryCommand) -> &'static str {
        match command {
            HistoryCommand::Put(_) => "add",
            HistoryCommand::Delete(_) | HistoryCommand::Clear => "delete",
            HistoryCommand::Restore(_) => "restore",
            HistoryCommand::SetPinned { .. } => "pin",
            HistoryCommand::UpdateLanguage { .. } => "update-language",
            HistoryCommand::SetOcrText { .. } => "update-ocr",
            HistoryCommand::SetSnippetTag { .. } => "update-snippet",
            HistoryCommand::ReplaceContent { .. } => "replace-content",
            HistoryCommand::AssignQuickSlot { .. } => "assign-slot",
            HistoryCommand::RemoveQuickSlot(_) => "remove-slot",
            HistoryCommand::UpdateSettings(_) => "shared-settings",
        }
    }
    let first = name(&commands[0]);
    if commands.iter().any(|c| name(c) != first) {
        return "replace";
    }
    if matches!(first, "assign-slot" | "remove-slot" | "shared-settings") {
        "settings-change"
    } else {
        first
    }
}
