//! `trigram-v2`: UTF-16 trigrams, NFKC + resolved-locale lowercasing, exact-first ranking.
use crate::types::StoredSearchDocument;
use desktop_contracts::{
    DesktopError, DesktopResult, HistoryCatalogEntry, compare_strings, native_string, trim_js,
};
use icu_casemap::CaseMapper;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::Locale;
use std::{
    cmp::Ordering,
    collections::{HashMap, HashSet},
};
use unicode_normalization::UnicodeNormalization;

pub struct TextRules {
    locale: Locale,
    collator: CollatorBorrowed<'static>,
}
impl TextRules {
    /// The app supplies the platform's resolved default locale (also recorded by fixtures).
    pub fn new(locale: &str) -> DesktopResult<Self> {
        let locale: Locale = locale
            .parse()
            .map_err(|_| DesktopError::invalid("Invalid search locale"))?;
        let collator = Collator::try_new(locale.clone().into(), CollatorOptions::default())
            .map_err(|e| DesktopError::invalid(format!("Unavailable search locale: {e}")))?;
        Ok(Self { locale, collator })
    }
    pub fn lowercase(&self, value: &str) -> String {
        self.transform(value, false)
    }
    pub fn normalize(&self, value: &str) -> String {
        self.transform(value, true)
    }
    fn transform(&self, value: &str, nfkc: bool) -> String {
        if !value.contains('\u{FDD0}') {
            if !nfkc {
                return CaseMapper::new()
                    .lowercase_to_string(value, &self.locale.id)
                    .into_owned();
            }
            let normalized = value.nfkc().collect::<String>();
            return match CaseMapper::new().lowercase_to_string(&normalized, &self.locale.id) {
                std::borrow::Cow::Borrowed(_) => normalized,
                std::borrow::Cow::Owned(lowercase) => lowercase,
            };
        }
        let mut output = String::new();
        let mut segment = String::new();
        let flush = |segment: &mut String, output: &mut String| {
            if segment.is_empty() {
                return;
            }
            let normalized = if nfkc {
                segment.nfkc().collect::<String>()
            } else {
                std::mem::take(segment)
            };
            output.push_str(&native_string(
                &CaseMapper::new().lowercase_to_string(&normalized, &self.locale.id),
            ));
            segment.clear();
        };
        for scalar in char::decode_utf16(clipboard_manager_host::json::utf16(value)) {
            match scalar {
                Ok(c) => segment.push(c),
                Err(e) => {
                    flush(&mut segment, &mut output);
                    use std::fmt::Write;
                    let _ = write!(output, "\u{FDD0}{:04X}", e.unpaired_surrogate());
                }
            }
        }
        flush(&mut segment, &mut output);
        output
    }
    pub fn compare(&self, left: &str, right: &str) -> Ordering {
        if !left.contains('\u{FDD0}') && !right.contains('\u{FDD0}') {
            return self.collator.compare(left, right);
        }
        self.collator.compare_utf16(
            &clipboard_manager_host::json::utf16(left).collect::<Vec<_>>(),
            &clipboard_manager_host::json::utf16(right).collect::<Vec<_>>(),
        )
    }
    pub fn normalized_code_points(&self, value: &str) -> usize {
        if !value.contains('\u{FDD0}') {
            return value.nfkc().count();
        }
        // Fuzzy boundary is NFKC code points BEFORE locale lowercasing, per HistoryQueryService.
        let mut length = 0;
        let mut segment = String::new();
        for scalar in char::decode_utf16(clipboard_manager_host::json::utf16(value)) {
            match scalar {
                Ok(c) => segment.push(c),
                Err(_) => {
                    length += segment.nfkc().count() + 1;
                    segment.clear();
                }
            }
        }
        length + segment.nfkc().count()
    }
}
pub fn metadata_text(entry: &HistoryCatalogEntry) -> String {
    let mut values: Vec<&str> = Vec::new();
    if let Some(context) = &entry.source_context {
        values.extend([context.page_title.as_str(), context.domain.as_str()]);
    }
    values.extend(entry.language.as_deref());
    values.push(entry.clip_type.as_str());
    values.push(&entry.source);
    values.extend(entry.custom_category.as_deref());
    values.extend(entry.exclusive_category.as_deref());
    if let Some(app) = &entry.source_app {
        values.extend([app.name.as_str(), app.executable.as_str()]);
        values.extend(app.window_title.as_deref());
    }
    values.extend(entry.snippet_tag.as_deref());
    for file in entry.files.iter().flatten() {
        values.extend([file.name.as_str(), file.extension.as_str()]);
        values.extend(file.preview.as_ref().and_then(|p| p.text.as_deref()));
    }
    values.retain(|value| !value.is_empty());
    values.join(" ")
}
pub(crate) fn includes(text: &[u16], query: &[u16]) -> bool {
    query.is_empty() || text.windows(query.len()).any(|w| w == query)
}
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Gram {
    units: [u16; 3],
    length: u8,
}
fn trigrams(text: &[u16]) -> HashSet<Gram> {
    if text.len() < 3 {
        if text.is_empty() {
            HashSet::new()
        } else {
            let mut units = [0; 3];
            units[..text.len()].copy_from_slice(text);
            HashSet::from([Gram {
                units,
                length: text.len() as u8,
            }])
        }
    } else {
        text.windows(3)
            .map(|units| Gram {
                units: [units[0], units[1], units[2]],
                length: 3,
            })
            .collect()
    }
}
struct SearchRank {
    id: String,
    is_pinned: bool,
    timestamp: f64,
    order: usize,
}
fn stable_order(left: &SearchRank, right: &SearchRank) -> Ordering {
    right
        .is_pinned
        .cmp(&left.is_pinned)
        .then_with(|| {
            right
                .timestamp
                .partial_cmp(&left.timestamp)
                .unwrap_or(Ordering::Equal)
        })
        .then(left.order.cmp(&right.order))
}

pub struct TrigramIndex {
    documents: Vec<SearchRank>,
    text: Vec<Vec<u16>>,
    postings: HashMap<Gram, Vec<usize>>,
    counts: Vec<usize>,
}
impl TrigramIndex {
    pub fn new(documents: &[StoredSearchDocument], rules: &TextRules) -> Self {
        let mut postings: HashMap<Gram, Vec<usize>> = HashMap::new();
        let mut text = Vec::with_capacity(documents.len());
        let mut counts = Vec::with_capacity(documents.len());
        for (index, document) in documents.iter().enumerate() {
            let normalized = rules.normalize(&format!(
                "{} {}",
                document.full_text, document.metadata_text
            ));
            let units = clipboard_manager_host::json::utf16(&normalized).collect::<Vec<_>>();
            let grams = trigrams(&units);
            counts.push(grams.len());
            for gram in grams {
                postings.entry(gram).or_default().push(index);
            }
            text.push(units);
        }
        Self {
            documents: documents
                .iter()
                .map(|document| SearchRank {
                    id: document.id.clone(),
                    is_pinned: document.is_pinned,
                    timestamp: document.timestamp,
                    order: document.order,
                })
                .collect(),
            text,
            postings,
            counts,
        }
    }
    pub fn search(
        &self,
        query: &str,
        exact_only: bool,
        eligible: &HashSet<&str>,
        offset: usize,
        limit: usize,
        rules: &TextRules,
    ) -> (Vec<String>, bool) {
        let normalized = rules.normalize(trim_js(query));
        let query = clipboard_manager_host::json::utf16(&normalized).collect::<Vec<_>>();
        if query.is_empty() {
            return (vec![], false);
        }
        let mut exact: Vec<usize> = self
            .text
            .iter()
            .enumerate()
            .filter_map(|(i, text)| includes(text, &query).then_some(i))
            .collect();
        exact.sort_by(|a, b| stable_order(&self.documents[*a], &self.documents[*b]));
        let mut ranked = exact;
        if !exact_only {
            let exact: HashSet<_> = ranked.iter().copied().collect();
            let grams = trigrams(&query);
            let mut overlaps: HashMap<usize, usize> = HashMap::new();
            for gram in &grams {
                if let Some(ids) = self.postings.get(gram) {
                    for id in ids {
                        *overlaps.entry(*id).or_default() += 1;
                    }
                }
            }
            let mut fuzzy: Vec<_> = overlaps
                .into_iter()
                .filter_map(|(i, overlap)| {
                    let containment = overlap as f64 / grams.len().max(1) as f64;
                    let dice = 2.0 * overlap as f64
                        / (grams.len() + self.counts[i].min(grams.len() * 4)).max(1) as f64;
                    let score = containment * 0.8 + dice * 0.2;
                    (!exact.contains(&i) && score >= 0.28).then_some((i, score))
                })
                .collect();
            fuzzy.sort_by(|(a, sa), (b, sb)| {
                sb.partial_cmp(sa)
                    .unwrap_or(Ordering::Equal)
                    .then_with(|| stable_order(&self.documents[*a], &self.documents[*b]))
            });
            ranked.extend(fuzzy.into_iter().map(|(i, _)| i));
        }
        let retained: Vec<_> = ranked
            .into_iter()
            .filter(|i| eligible.contains(self.documents[*i].id.as_str()))
            .skip(offset)
            .take(limit.saturating_add(1))
            .collect();
        let has_more = retained.len() > limit;
        (
            retained
                .into_iter()
                .take(limit)
                .map(|i| self.documents[i].id.clone())
                .collect(),
            has_more,
        )
    }
}

pub(crate) fn context_preview(content: &str, query: &str, rules: &TextRules) -> String {
    if content.len() <= 512 {
        return content.into();
    }
    let content_units = clipboard_manager_host::json::utf16(content).collect::<Vec<_>>();
    if content_units.len() <= 512 {
        return content.into();
    }
    let lower = rules.lowercase(content);
    let lower_query = rules.lowercase(query);
    let lower_units = clipboard_manager_host::json::utf16(&lower).collect::<Vec<_>>();
    let query_units = clipboard_manager_host::json::utf16(&lower_query).collect::<Vec<_>>();
    let Some(index) = lower_units
        .windows(query_units.len().max(1))
        .position(|w| w == query_units)
    else {
        return desktop_contracts::validation::slice_utf16(content, 512);
    };
    let preferred =
        index as f64 - ((510.0 - desktop_contracts::string_len(query) as f64) / 2.0).floor();
    let start = preferred.max(0.0).min((content_units.len() - 510) as f64) as usize;
    let end = (start + 510).min(content_units.len());
    let mut value = units_string(&content_units[start..end]);
    if start > 0 {
        value.insert(0, '…');
    }
    if end < content_units.len() {
        value.push('…');
    }
    value
}
pub(crate) fn units_string(units: &[u16]) -> String {
    let mut value = String::new();
    for c in char::decode_utf16(units.iter().copied()) {
        match c {
            Ok('\u{FDD0}') => value.push_str("\u{FDD0}\u{FDD0}"),
            Ok(c) => value.push(c),
            Err(e) => {
                use std::fmt::Write;
                let _ = write!(value, "\u{FDD0}{:04X}", e.unpaired_surrogate());
            }
        }
    }
    value
}
pub(crate) fn ordinal_sort(values: &mut [String]) {
    values.sort_by(|a, b| compare_strings(a, b));
}
