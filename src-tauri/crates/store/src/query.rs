//! HistoryQueryService parity: filters/facets, stale-offset reset and contextual previews.
use crate::{
    search::{TextRules, TrigramIndex, ordinal_sort, top_k},
    types::{SharedCatalogEntry, StoredCatalogSnapshot, StoredSearchIndex, compare_entries},
};
use desktop_contracts::*;
use indexmap::IndexMap;
use std::{
    collections::HashSet,
    sync::{Arc, Mutex},
};

struct EligibilityCache {
    category: String,
    filters: HistoryFilters,
    date_start: f64,
    entries: Vec<bool>,
}
struct FacetCache {
    filters: HistoryFilters,
    date_start: f64,
    value: HistoryFacets,
}
struct RevisionCache {
    revision: f64,
    engine: Option<TrigramIndex>,
    eligibility: Option<EligibilityCache>,
    facets: Option<FacetCache>,
}
pub struct HistoryQueryService {
    pub(crate) rules: Arc<TextRules>,
    cache: Mutex<Option<RevisionCache>>,
}
impl HistoryQueryService {
    pub fn new(locale: &str) -> DesktopResult<Self> {
        Ok(Self {
            rules: Arc::new(TextRules::new(locale)?),
            cache: Mutex::new(None),
        })
    }
    pub fn invalidate(&self) {
        if let Ok(mut cache) = self.cache.lock() {
            *cache = None;
        }
    }
    pub fn query(
        &self,
        snapshot: &StoredCatalogSnapshot,
        index: &StoredSearchIndex,
        request: HistoryQuery,
        now: f64,
    ) -> DesktopResult<HistoryPage> {
        let mut query = request.normalized();
        if query.category.is_empty() {
            query.category = "all".into();
        }
        query.filters.language = trim_js(&query.filters.language).into();
        query.filters.app = settings::normalize_executable(&query.filters.app);
        query.filters.format = settings::normalize_file_format(&query.filters.format);
        let reset = query
            .expected_revision
            .is_some_and(|revision| revision != snapshot.revision);
        let offset = if reset { 0 } else { query.offset as usize };
        let limit = query.limit as usize;
        let start = date_start(&query.filters.date, now)?;
        let cached_start = if query.filters.date == "all" {
            0.0
        } else {
            start
        };
        let mut guard = self
            .cache
            .lock()
            .map_err(|_| DesktopError::new("INTERNAL", "Search cache lock poisoned"))?;
        if guard
            .as_ref()
            .is_none_or(|cache| cache.revision != snapshot.revision)
        {
            *guard = Some(RevisionCache {
                revision: snapshot.revision,
                engine: None,
                eligibility: None,
                facets: None,
            });
        }
        let cache = guard.as_mut().expect("created revision cache");
        if cache.eligibility.as_ref().is_none_or(|cached| {
            cached.category != query.category
                || cached.filters != query.filters
                || cached.date_start != cached_start
        }) {
            cache.eligibility = Some(EligibilityCache {
                category: query.category.clone(),
                filters: query.filters.clone(),
                date_start: cached_start,
                entries: snapshot
                    .entries
                    .iter()
                    .map(|entry| {
                        matches_category(entry, &query.category)
                            && matches_filters(entry, &query.filters, start)
                    })
                    .collect(),
            });
        }
        let eligible = &cache
            .eligibility
            .as_ref()
            .expect("created eligibility")
            .entries;
        let (items, has_more) = if query.query.is_empty() {
            let mut ordered: Vec<_> = eligible
                .iter()
                .enumerate()
                .filter_map(|(index, eligible)| eligible.then_some(index))
                .collect();
            top_k(
                &mut ordered,
                offset.saturating_add(limit).saturating_add(1),
                |a, b| compare_entries(&snapshot.entries[*a], &snapshot.entries[*b]).then(a.cmp(b)),
            );
            let has_more = ordered.len().saturating_sub(offset) > limit;
            (
                ordered
                    .into_iter()
                    .skip(offset)
                    .take(limit)
                    .map(|index| snapshot.entries[index].as_ref().clone())
                    .collect::<Vec<_>>(),
                has_more,
            )
        } else {
            let engine = cache
                .engine
                .get_or_insert_with(|| TrigramIndex::new(&index.documents, &self.rules));
            let (ids, has_more) = engine.search(
                &query.query,
                self.rules.normalized_code_points(&query.query) < 4,
                eligible,
                offset,
                limit,
                &self.rules,
            );
            (
                ids.into_iter()
                    .filter_map(|id| {
                        index
                            .by_id
                            .get(&id)
                            .map(|index| snapshot.entries[*index].as_ref().clone())
                    })
                    .collect(),
                has_more,
            )
        };
        let mut facet_filters = query.filters.clone();
        facet_filters.language.clear();
        if cache.facets.as_ref().is_none_or(|cached| {
            cached.filters != facet_filters || cached.date_start != cached_start
        }) {
            cache.facets = Some(FacetCache {
                filters: facet_filters,
                date_start: cached_start,
                value: create_facets(&snapshot.entries, &query.filters, start, &self.rules),
            });
        }
        Ok(HistoryPage {
            success: true,
            items,
            revision: snapshot.revision,
            token: query.token,
            has_more,
            reset,
            facets: cache.facets.as_ref().expect("created facets").value.clone(),
            stale: None,
            error: None,
        })
    }
}
pub fn matches_category(entry: &HistoryCatalogEntry, category: &str) -> bool {
    let exclusive = entry
        .exclusive_category
        .as_deref()
        .filter(|s| !s.is_empty());
    if category == "all" {
        return exclusive.is_none();
    }
    if let Some(exclusive) = exclusive {
        return exclusive == category;
    }
    entry.clip_type.as_str() == category
        || entry.custom_category.as_deref() == Some(category)
        || (category == "color"
            && entry.clip_type == ClipboardType::Text
            && desktop_contracts::category::is_color(&entry.preview))
}
fn matches_filters(entry: &HistoryCatalogEntry, filters: &HistoryFilters, start: f64) -> bool {
    if filters.pin == "pinned" && !entry.is_pinned
        || filters.pin == "unpinned" && entry.is_pinned
        || filters.source != "all" && entry.source != filters.source
        || !filters.language.is_empty() && entry.language.as_deref() != Some(&filters.language)
    {
        return false;
    }
    if !filters.app.is_empty()
        && settings::normalize_executable(
            entry
                .source_app
                .as_ref()
                .map_or("", |a| a.executable.as_str()),
        ) != filters.app
    {
        return false;
    }
    if !filters.format.is_empty()
        && (entry.clip_type != ClipboardType::File
            || !entry
                .files
                .iter()
                .flatten()
                .any(|f| settings::normalize_file_format(&f.extension) == filters.format))
    {
        return false;
    }
    filters.date == "all" || entry.timestamp >= start
}
fn date_start(filter: &str, now: f64) -> DesktopResult<f64> {
    if filter != "today" {
        return Ok(now - if filter == "7d" { 7.0 } else { 30.0 } * 86_400_000.0);
    }
    // Built-in Date supplies the platform's local DST behavior. One data-only
    // context and compiled function per executor thread; the injected timestamp
    // is passed on EVERY call, not cached as a day/result.
    thread_local! {
        static LOCAL_DAY: DesktopResult<rquickjs::Context> = (||{
            let runtime=rquickjs::Runtime::new().map_err(|_|DesktopError::new("INTERNAL","Cannot create date context"))?;
            let context=rquickjs::Context::full(&runtime).map_err(|_|DesktopError::new("INTERNAL","Cannot create date context"))?;
            context.with(|ctx|ctx.eval::<(),_>("globalThis.__desktopDayStart=function(now){const date=new Date(now);date.setHours(0,0,0,0);return date.getTime()};")).map_err(|_|DesktopError::new("INTERNAL","Cannot compile local day start"))?;
            Ok(context)
        })();
    }
    LOCAL_DAY.with(|context| {
        let context = context
            .as_ref()
            .map_err(|error| DesktopError::new(error.code, &error.message))?;
        context
            .with(|ctx| {
                let function: rquickjs::Function = ctx.globals().get("__desktopDayStart")?;
                function.call::<_, f64>((now,))
            })
            .map_err(|_| DesktopError::new("INTERNAL", "Cannot determine local day start"))
    })
}
fn create_facets(
    entries: &[SharedCatalogEntry],
    filters: &HistoryFilters,
    start: f64,
    rules: &TextRules,
) -> HistoryFacets {
    let mut relaxed = filters.clone();
    relaxed.language.clear();
    let filtered: Vec<_> = entries
        .iter()
        .filter(|e| matches_filters(e, &relaxed, start))
        .collect();
    let mut categories: IndexMap<String, ()> = IndexMap::from([
        ("all".into(), ()),
        ("text".into(), ()),
        ("link".into(), ()),
        ("code".into(), ()),
        ("image".into(), ()),
        ("file".into(), ()),
        ("color".into(), ()),
    ]);
    for entry in entries {
        for category in [&entry.custom_category, &entry.exclusive_category]
            .into_iter()
            .flatten()
        {
            if !category.is_empty() {
                categories.insert(category.clone(), ());
            }
        }
    }
    let tab_counts = categories
        .into_keys()
        .map(|category| {
            let count = filtered
                .iter()
                .filter(|e| matches_category(e, &category))
                .count();
            (category, count)
        })
        .collect();
    let mut languages: Vec<_> = filtered
        .iter()
        .filter(|e| e.clip_type == ClipboardType::Code)
        .filter_map(|e| e.language.as_ref().filter(|s| !s.is_empty()).cloned())
        .collect();
    ordinal_sort(&mut languages);
    languages.dedup();
    relaxed.app.clear();
    relaxed.format.clear();
    let mut apps: IndexMap<String, FacetApp> = IndexMap::new();
    let mut formats = HashSet::new();
    for entry in entries
        .iter()
        .filter(|e| matches_filters(e, &relaxed, start))
    {
        if let Some(app) = &entry.source_app {
            apps.entry(settings::normalize_executable(&app.executable))
                .or_insert_with(|| FacetApp {
                    name: app.name.clone(),
                    executable: app.executable.clone(),
                });
        }
        for file in entry.files.iter().flatten() {
            let format = settings::normalize_file_format(&file.extension);
            if !format.is_empty() {
                formats.insert(format);
            }
        }
    }
    let mut apps: Vec<_> = apps.into_values().collect();
    apps.sort_by(|a, b| rules.compare(&a.name, &b.name));
    let mut formats: Vec<_> = formats.into_iter().collect();
    ordinal_sort(&mut formats);
    HistoryFacets {
        tab_counts,
        languages,
        apps,
        formats,
    }
}
