use crate::{
    FileHistoryStore,
    atomic::*,
    layout::{FileLayout, is_canonical_generation, is_generation_id, safe_segment},
    migration::recover_encryption_migration,
    repository::{GenerationSearch, read_required},
    types::*,
};
use desktop_contracts::{sync::compare_hybrid_logical_clock, *};
use desktop_crypto::RecordType;
use indexmap::IndexMap;
use serde_json::{Value, json};
use std::{collections::HashSet, fs, io};

pub(crate) fn fatal_recovery_error(error: &DesktopError) -> bool {
    matches!(
        error.code,
        "IO" | "DERIVED_RECOVERY"
            | "PROFILE_LOCKED"
            | "PROFILE_MISMATCH"
            | "AUTHENTICATION_FAILED"
            | "UNSUPPORTED_CRYPTO_MODE"
            | "WRONG_KEY_VERSION"
            | "WINDOWS_KEY_STORE_UNAVAILABLE"
            | "INJECTED_CRASH"
    )
}
impl FileHistoryStore {
    pub(crate) async fn initialize(&self) -> DesktopResult<()> {
        recover_encryption_migration(self.root())?;
        self.layout().ensure()?;
        let current_bytes = read_optional_bytes(&self.layout().current)?;
        let current = current_bytes
            .as_ref()
            .map(|v| String::from_utf8_lossy(v).trim().to_owned())
            .filter(|s| !s.is_empty());
        let manifest_value = read_optional_json(&self.layout().manifest)?;
        let names: Vec<_> = list(&self.layout().generations, true)?
            .into_iter()
            .filter(|s| is_canonical_generation(s))
            .collect();
        let journals = list(&self.layout().transactions, false)?;
        if current_bytes.as_ref().is_none_or(|v| v.is_empty())
            && manifest_value.is_none()
            && names.is_empty()
        {
            return self.initialize_empty().await;
        }
        let manifest = manifest_value.as_ref().and_then(RepositoryManifest::parse);
        if let Some(manifest) = &manifest {
            self.assert_manifest_compatible(manifest)?;
        }
        let mut current_error =
            DesktopError::invalid("CURRENT does not contain a valid generation id");
        if let Some(generation) = current.as_ref().filter(|g| is_generation_id(g)) {
            match self.load_generation(generation).await {
                Ok(loaded) => {
                    let vector = vector_from_log(&loaded.catalog.operation_log);
                    let profile_id = self.crypto().profile_id();
                    let matches = manifest.as_ref().is_some_and(|m| {
                        m.profile_id == profile_id
                            && m.committed_generation == *generation
                            && m.revision_vector == vector
                    });
                    self.install_state(RepositoryState {
                        generation: generation.clone(),
                        profile_id,
                        vector,
                        loaded,
                    })?;
                    if !matches || !journals.is_empty() {
                        self.record_and_repair(
                            if matches {
                                "interrupted-transaction"
                            } else {
                                "manifest-current-mismatch"
                            },
                            current.as_deref(),
                            None,
                        )
                        .await?;
                    }
                    return Ok(());
                }
                Err(error) if fatal_recovery_error(&error) => return Err(error),
                Err(error) => current_error = error,
            }
        }
        let only_bootstrap = names.len() == 1
            && names[0] == "generation-1"
            && current.as_ref().is_none_or(|g| !is_generation_id(g));
        if only_bootstrap
            && manifest
                .as_ref()
                .is_some_and(|m| m.committed_generation == "generation-1")
        {
            match self.load_generation("generation-1").await {
                Ok(loaded)
                    if loaded.catalog.previous_generation.is_none()
                        && loaded.catalog.snapshot.revision == 0.0
                        && loaded.catalog.snapshot.entries.is_empty()
                        && loaded.catalog.operation_log.is_empty() =>
                {
                    self.install_state(RepositoryState {
                        generation: "generation-1".into(),
                        profile_id: self.crypto().profile_id(),
                        vector: IndexMap::new(),
                        loaded,
                    })?;
                    self.record_and_repair(
                        "interrupted-bootstrap",
                        current.as_deref(),
                        Some(&current_error),
                    )
                    .await?;
                    return Ok(());
                }
                Err(error) if fatal_recovery_error(&error) => return Err(error),
                _ => {}
            }
        }
        if only_bootstrap
            && manifest
                .as_ref()
                .is_none_or(|m| m.committed_generation == "generation-1")
            && read_optional_json(&self.layout().generation("generation-1").commit)?
                .as_ref()
                .and_then(|v| GenerationCommitMarker::parse(v, "generation-1"))
                .is_none()
        {
            self.archive_recovery(
                "incomplete-bootstrap",
                current.as_deref(),
                "generation-1",
                Some(&current_error),
            )?;
            return self.initialize_empty().await;
        }
        let mut visited = HashSet::new();
        let generation_set: HashSet<_> = names.into_iter().collect();
        let mut cursor = current
            .as_ref()
            .filter(|g| is_generation_id(g))
            .cloned()
            .or_else(|| manifest.as_ref().map(|m| m.committed_generation.clone()));
        while let Some(generation) = cursor {
            if !visited.insert(generation.clone()) {
                break;
            }
            let Some(previous) = self.previous_generation(&generation).await? else {
                break;
            };
            if !generation_set.contains(&previous) {
                break;
            }
            cursor = Some(previous.clone());
            match self.load_generation(&previous).await {
                Ok(loaded) => {
                    let vector = vector_from_log(&loaded.catalog.operation_log);
                    self.install_state(RepositoryState {
                        generation: previous,
                        profile_id: self.crypto().profile_id(),
                        vector,
                        loaded,
                    })?;
                    self.record_and_repair(
                        "invalid-current-generation",
                        current.as_deref(),
                        Some(&current_error),
                    )
                    .await?;
                    return Ok(());
                }
                Err(error) if matches!(error.code, "IO" | "DERIVED_RECOVERY") => return Err(error),
                Err(_) => {}
            }
        }
        Err(DesktopError::invalid(format!(
            "No valid repository generation is available: {}",
            current_error.message
        )))
    }
    pub(crate) async fn initialize_empty(&self) -> DesktopResult<()> {
        let catalog = StoredGenerationCatalog::empty("generation-1");
        let settings = SharedSettings::default();
        let slots = vec![];
        let search = StoredSearchIndex::new(0.0, vec![]);
        let vector = IndexMap::new();
        self.write_generation(
            &catalog,
            &settings,
            &slots,
            GenerationSearch::Existing(&search),
            &vector,
            None,
        )
        .await?;
        write_atomic_file(&self.layout().current, b"generation-1\n")?;
        self.install_state(RepositoryState {
            generation: "generation-1".into(),
            profile_id: self.crypto().profile_id(),
            vector,
            loaded: LoadedGeneration {
                catalog,
                shared_settings: settings,
                quick_slots: slots,
                search_index: search,
                density_reset: None,
            },
        })
    }
    pub(crate) async fn load_generation(
        &self,
        generation: &str,
    ) -> DesktopResult<LoadedGeneration> {
        let paths = self.layout().generation(generation);
        let catalog_bytes = read_required(&paths.catalog)?;
        let settings_bytes = read_required(&paths.shared_settings)?;
        let slots_bytes = read_required(&paths.quick_slots)?;
        let marker =
            GenerationCommitMarker::parse(&parse_json(&read_required(&paths.commit)?)?, generation)
                .ok_or_else(|| DesktopError::invalid("Invalid commit marker"))?;
        if !marker.files.catalog.matches(&catalog_bytes)
            || !marker.files.shared_settings.matches(&settings_bytes)
            || !marker.files.quick_slots.matches(&slots_bytes)
        {
            return Err(DesktopError::invalid("Generation digest does not match"));
        }
        let mut catalog_body: Value = self
            .decode(&catalog_bytes, RecordType::Catalog, "catalog", generation)
            .await?;
        let settings_body: Value = self
            .decode(
                &settings_bytes,
                RecordType::SharedSettings,
                "shared-settings",
                generation,
            )
            .await?;
        let slots_body: Value = self
            .decode(
                &slots_bytes,
                RecordType::QuickSlots,
                "quick-slots",
                generation,
            )
            .await?;
        let (settings_body, density_reset) = migrate_density(settings_body, &mut catalog_body);
        let (mut catalog, embedded, legacy_values) = parse_catalog(catalog_body, generation)?;
        for operation in embedded {
            let reference = catalog
                .operation_log
                .iter_mut()
                .find(|r| r.operation_id == operation.operation_id)
                .expect("embedded operation reference");
            if reference.storage_id.is_none() && self.crypto().is_encrypted() {
                reference.storage_id = Some(uuid::Uuid::new_v4().to_string());
            }
            self.persist_operation(&operation, reference.storage_id.as_deref(), None)
                .await?;
        }
        for reference in &catalog.operation_log {
            self.read_operation(reference).await?;
        }
        let settings = parse_settings(settings_body)?;
        let slots = parse_slots(slots_body, &catalog.snapshot)?;
        if legacy_values {
            for entry in &catalog.snapshot.entries {
                for (field, value) in [
                    ("pin", json!(entry.is_pinned)),
                    ("language", json!(entry.language)),
                ] {
                    let key = format!("clip:{}:{field}", entry.id);
                    if catalog.field_clocks.contains_key(&key) {
                        catalog.field_values.insert(key, value);
                    }
                }
            }
            for slot in 1..=9 {
                let key = format!("slot:{slot}");
                if catalog.field_clocks.contains_key(&key) {
                    catalog.field_values.insert(
                        key,
                        json!(slots.iter().find(|s| s.slot == slot).map(|s| &s.item_id)),
                    );
                }
            }
            for (field, value) in serde_json::to_value(&settings)?
                .as_object()
                .expect("settings object")
            {
                let key = format!("setting:{field}");
                if catalog.field_clocks.contains_key(&key) {
                    catalog.field_values.insert(key, value.clone());
                }
            }
        }
        if marker.revision != catalog.snapshot.revision
            || marker.previous_generation != catalog.previous_generation
            || marker.counts.entries != catalog.snapshot.entries.len()
            || marker.counts.payloads != catalog.payload_revisions.len()
            || marker.counts.thumbnails != catalog.thumbnail_revisions.len()
            || marker
                .counts
                .link_previews
                .is_some_and(|n| n != catalog.link_preview_revisions.len())
            || marker.counts.slots != slots.len()
        {
            return Err(DesktopError::invalid("Generation counts do not match"));
        }
        for entry in &catalog.snapshot.entries {
            let revision = catalog
                .payload_revisions
                .get(&entry.id)
                .ok_or_else(|| DesktopError::invalid("Missing payload reference"))?;
            let payload = self
                .read_payload(&entry.id, revision)
                .await?
                .ok_or_else(|| DesktopError::invalid("Invalid payload object"))?;
            if payload.clip_type != entry.clip_type {
                return Err(DesktopError::invalid("Payload type mismatch"));
            }
        }
        let mut expected_slots = Vec::new();
        crate::transaction::rebuild_slots(&mut catalog, &mut expected_slots);
        if expected_slots != slots {
            return Err(DesktopError::invalid("Quick Slot registers do not match"));
        }
        self.ensure_thumbnails(&mut catalog).await?;
        let search = self.ensure_search(&catalog).await?;
        Ok(LoadedGeneration {
            catalog,
            shared_settings: settings,
            quick_slots: slots,
            search_index: search,
            density_reset,
        })
    }
    pub(crate) async fn previous_generation(
        &self,
        generation: &str,
    ) -> DesktopResult<Option<String>> {
        let paths = self.layout().generation(generation);
        let marker = read_optional_json(&paths.commit)?
            .as_ref()
            .and_then(|v| GenerationCommitMarker::parse(v, generation));
        let result = async {
            let bytes = read_required(&paths.catalog)?;
            let body = self
                .decode(&bytes, RecordType::Catalog, "catalog", generation)
                .await?;
            let (catalog, _, _) = parse_catalog(body, generation)?;
            if let Some(marker) = &marker
                && (!marker.files.catalog.matches(&bytes)
                    || marker.previous_generation != catalog.previous_generation)
            {
                return Err(DesktopError::invalid(
                    "Previous generation evidence mismatch",
                ));
            }
            Ok(catalog.previous_generation)
        }
        .await;
        match result {
            Ok(previous) => Ok(previous),
            Err(error) if error.code == "IO" => Err(error),
            Err(_) => Ok(marker.and_then(|m| m.previous_generation)),
        }
    }
    pub(crate) fn archive_recovery(
        &self,
        reason: &str,
        current: Option<&str>,
        selected: &str,
        error: Option<&DesktopError>,
    ) -> DesktopResult<()> {
        let timestamp = self.inner.options.clock.now_ms();
        let id = format!("{timestamp}-{reason}-{}", uuid::Uuid::new_v4());
        let archived = quarantine_manifest(self.layout(), &id)?;
        let journals = quarantine_journals(self.layout(), &id)?;
        let mut context = json!({"currentGeneration":current,"selectedGeneration":selected});
        let map = context.as_object_mut().expect("object");
        if self.crypto().is_encrypted() {
            map.insert(
                "error".into(),
                json!("encrypted repository validation failed"),
            );
        } else if let Some(error) = error {
            map.insert("error".into(), json!(error.message));
        }
        if let Some(name) = archived {
            map.insert("archivedManifest".into(), json!(name));
        }
        map.insert("quarantinedJournals".into(), json!(journals));
        record_recovery(self.layout(), reason, context, timestamp)
    }
    pub(crate) async fn record_and_repair(
        &self,
        reason: &str,
        current: Option<&str>,
        error: Option<&DesktopError>,
    ) -> DesktopResult<()> {
        self.crash(FailPoint::RecoveryRepair)?;
        let state = self.state()?;
        self.archive_recovery(reason, current, &state.generation, error)?;
        self.write_manifest(
            &state.generation,
            &state.vector,
            &self.crypto().metadata(),
            None,
        )?;
        write_atomic_file(
            &self.layout().current,
            format!("{}\n", state.generation).as_bytes(),
        )
    }
    pub(crate) async fn cache_retained_generations(&self) -> DesktopResult<()> {
        let state = self.state()?;
        let mut retained = vec![state.generation.clone()];
        let mut previous = state.loaded.catalog.previous_generation.clone();
        while let Some(generation) = previous {
            if retained.len() == 3 || retained.contains(&generation) {
                break;
            }
            retained.push(generation.clone());
            if retained.len() == 3 {
                break;
            }
            previous = self.previous_generation(&generation).await?;
        }
        *self
            .inner
            .retained_generations
            .lock()
            .map_err(|_| DesktopError::new("INTERNAL", "Retention cache lock poisoned"))? =
            retained;
        Ok(())
    }
    pub(crate) async fn prune_generations(&self, current: &str) -> DesktopResult<()> {
        let cached = self
            .inner
            .retained_generations
            .lock()
            .map_err(|_| DesktopError::new("INTERNAL", "Retention cache lock poisoned"))?
            .clone();
        let mut retained = HashSet::new();
        if cached
            .first()
            .is_some_and(|generation| generation == current)
        {
            retained.extend(cached);
        } else {
            let mut generation = Some(current.to_owned());
            while let Some(id) = generation {
                if retained.len() >= 3 || !retained.insert(id.clone()) {
                    break;
                }
                generation = self.previous_generation(&id).await?;
            }
        }
        for candidate in list(&self.layout().generations, true)? {
            if !is_canonical_generation(&candidate) || retained.contains(&candidate) {
                continue;
            }
            fs::remove_dir_all(self.layout().generation(&candidate).root)?;
            remove_file(
                &self
                    .layout()
                    .derived_index(SEARCH_ENGINE_VERSION, &candidate),
            )?;
        }
        Ok(())
    }
    pub(crate) fn prune_link_previews(&self) -> DesktopResult<()> {
        let state = self.state()?;
        let retained: HashSet<_> = state
            .loaded
            .catalog
            .link_preview_revisions
            .iter()
            .map(|(id, r)| self.object_path(RecordType::LinkPreview, id, r))
            .collect();
        for segment in list(&self.layout().link_preview_objects, true)? {
            let directory = self.layout().link_preview_objects.join(segment);
            for file in list(&directory, false)? {
                let path = directory.join(file);
                if !retained.contains(&path) {
                    remove_file(&path)?;
                }
            }
            if list(&directory, false)?.is_empty() {
                fs::remove_dir_all(directory)?;
            }
        }
        Ok(())
    }
}
fn quarantine_manifest(layout: &FileLayout, id: &str) -> DesktopResult<Option<String>> {
    ensure_durable_directory(&layout.recovery)?;
    let name = format!("{}-manifest.json", safe_segment(id));
    match fs::rename(&layout.manifest, layout.recovery.join(&name)) {
        Ok(()) => Ok(Some(name)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}
fn quarantine_journals(layout: &FileLayout, id: &str) -> DesktopResult<Vec<String>> {
    let mut journals: Vec<_> = list(&layout.transactions, false)?
        .into_iter()
        .filter(|s| s.ends_with(".journal"))
        .collect();
    let rules = crate::search::TextRules::new("en-US")?;
    journals.sort_by(|a, b| rules.compare(a, b));
    if !journals.is_empty() {
        ensure_durable_directory(&layout.recovery)?;
    }
    let mut names = Vec::new();
    for journal in journals {
        let prefix = format!("{}-{}", safe_segment(id), safe_segment(&journal));
        let mut name = prefix.clone();
        let mut suffix = 0;
        loop {
            match fs::rename(
                layout.transactions.join(&journal),
                layout.recovery.join(&name),
            ) {
                Ok(()) => {
                    names.push(name);
                    break;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => break,
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    suffix += 1;
                    name = format!("{prefix}-{suffix}");
                }
                Err(e) => return Err(e.into()),
            }
        }
    }
    Ok(names)
}
fn record_recovery(
    layout: &FileLayout,
    reason: &str,
    context: Value,
    timestamp: f64,
) -> DesktopResult<()> {
    let id = format!("{timestamp}-{reason}-{}", uuid::Uuid::new_v4());
    write_atomic_json(
        &layout.recovery_record(&id),
        &json!({"schemaVersion":1,"timestamp":timestamp,"reason":reason,"context":context}),
    )
}
fn migrate_density(
    mut settings: Value,
    catalog: &mut Value,
) -> (Value, Option<HybridLogicalClock>) {
    let clock_values = catalog.get("fieldClocks").and_then(Value::as_object);
    let field_values = catalog.get("fieldValues").and_then(Value::as_object);
    let Some(map) = settings.as_object() else {
        return (settings, None);
    };
    let legacy_setting = map.get("historyViewDensity");
    let legacy_clock = clock_values.and_then(|m| m.get("setting:historyViewDensity"));
    let legacy_value = field_values.and_then(|m| m.get("setting:historyViewDensity"));
    if legacy_setting.is_none() && legacy_clock.is_none() && legacy_value.is_none() {
        return (settings, None);
    }
    let tooltip_setting = map.get("tooltipDensity");
    let tooltip_clock = clock_values.and_then(|m| m.get("setting:tooltipDensity"));
    let tooltip_value = field_values.and_then(|m| m.get("setting:tooltipDensity"));
    let density = |v: &Value| {
        v.as_str()
            .is_some_and(|s| ["compact", "detailed", "cards"].contains(&s))
    };
    let parse_clock = |v: &Value| {
        serde_json::from_value::<HybridLogicalClock>(v.clone())
            .ok()
            .filter(|c| c.valid())
    };
    let old_clock = legacy_clock.and_then(parse_clock);
    let new_clock = tooltip_clock.and_then(parse_clock);
    let old_value = legacy_value.or(legacy_setting);
    if legacy_clock.is_some() && (old_clock.is_none() || old_value.is_none_or(|v| !density(v)))
        || legacy_value.is_some() && legacy_clock.is_none()
        || legacy_setting.is_some_and(|v| !density(v))
        || legacy_setting.is_some() && legacy_value.is_some() && legacy_setting != legacy_value
        || tooltip_clock.is_some() && new_clock.is_none()
        || tooltip_value.is_some_and(|v| !density(v))
        || tooltip_setting.is_some_and(|v| !density(v))
    {
        return (settings, None);
    }
    let winner = old_clock.filter(|old| {
        new_clock
            .as_ref()
            .is_none_or(|new| compare_hybrid_logical_clock(old, new).is_gt())
    });
    let value = if winner.is_some() {
        old_value.cloned().expect("validated legacy density")
    } else {
        tooltip_setting
            .or(tooltip_value)
            .cloned()
            .unwrap_or_else(|| json!("compact"))
    };
    let had_legacy_clock = legacy_clock.is_some();
    let had_legacy_value = legacy_value.is_some();
    let map = settings.as_object_mut().expect("settings object");
    map.insert("tooltipDensity".into(), value.clone());
    map.shift_remove("historyViewDensity");
    if let Some(clocks) = catalog
        .get_mut("fieldClocks")
        .and_then(Value::as_object_mut)
        && clocks.shift_remove("setting:historyViewDensity").is_some()
        && let Some(winner) = &winner
    {
        clocks.insert("setting:tooltipDensity".into(), json!(winner));
    }
    if let Some(values) = catalog
        .get_mut("fieldValues")
        .and_then(Value::as_object_mut)
        && (had_legacy_value || had_legacy_clock)
    {
        values.shift_remove("setting:historyViewDensity");
        if winner.is_some() {
            values.insert("setting:tooltipDensity".into(), value.clone());
        }
    }
    let reset = winner.filter(|_| value != json!("compact"));
    (settings, reset)
}
