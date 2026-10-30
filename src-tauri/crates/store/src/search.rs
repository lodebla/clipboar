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
/// Horspool over UTF-16 units. Low-byte collisions only shorten skips, preserving
/// lone-surrogate matching without allocating a 65,536-entry skip table.
struct Utf16Pattern<'a> {
    needle: &'a [u16],
    shifts: [usize; 256],
}
impl<'a> Utf16Pattern<'a> {
    fn new(needle: &'a [u16]) -> Self {
        let mut shifts = [needle.len().max(1); 256];
        for (index, unit) in needle
            .iter()
            .take(needle.len().saturating_sub(1))
            .enumerate()
        {
            shifts[*unit as usize & 255] = needle.len() - index - 1;
        }
        Self { needle, shifts }
    }
    fn find(&self, text: &[u16]) -> Option<usize> {
        if self.needle.is_empty() {
            return Some(0);
        }
        if self.needle.len() == 1 {
            return text.iter().position(|unit| *unit == self.needle[0]);
        }
        let last_start = text.len().checked_sub(self.needle.len())?;
        let last = self.needle.len() - 1;
        let mut start = 0;
        while start <= last_start {
            let tail = text[start + last];
            if tail == self.needle[last] && text[start..start + self.needle.len()] == *self.needle {
                return Some(start);
            }
            start += self.shifts[tail as usize & 255];
        }
        None
    }
}

pub(crate) fn top_k<T>(
    values: &mut Vec<T>,
    count: usize,
    mut compare: impl FnMut(&T, &T) -> Ordering,
) {
    if values.len() > count {
        values.select_nth_unstable_by(count, &mut compare);
        values.truncate(count);
    }
    values.sort_unstable_by(compare);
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
    exact: Vec<bool>,
    overlaps: Vec<usize>,
    candidates: Vec<usize>,
    fuzzy: Vec<(usize, f64)>,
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
            exact: vec![false; documents.len()],
            overlaps: vec![0; documents.len()],
            candidates: Vec::new(),
            fuzzy: Vec::new(),
        }
    }
    pub fn search(
        &mut self,
        query: &str,
        exact_only: bool,
        eligible: &[bool],
        offset: usize,
        limit: usize,
        rules: &TextRules,
    ) -> (Vec<String>, bool) {
        let normalized = rules.normalize(trim_js(query));
        let query = clipboard_manager_host::json::utf16(&normalized).collect::<Vec<_>>();
        if query.is_empty() {
            return (vec![], false);
        }
        let pattern = Utf16Pattern::new(&query);
        let grams = trigrams(&query);
        self.candidates.clear();
        self.exact.fill(false);
        if query.len() >= 3 {
            let mut lists: Vec<_> = grams
                .iter()
                .filter_map(|gram| self.postings.get(gram))
                .collect();
            if lists.len() == grams.len() {
                lists.sort_unstable_by_key(|list| list.len());
                if let Some(first) = lists.first() {
                    self.candidates.extend_from_slice(first);
                    for list in lists.iter().skip(1) {
                        let mut next = 0;
                        self.candidates.retain(|id| {
                            while next < list.len() && list[next] < *id {
                                next += 1;
                            }
                            next < list.len() && list[next] == *id
                        });
                        if self.candidates.is_empty() {
                            break;
                        }
                    }
                }
            }
        } else {
            self.candidates.extend(0..self.documents.len());
        }
        let text = &self.text;
        let exact = &mut self.exact;
        self.candidates.retain(|id| {
            if pattern.find(&text[*id]).is_some() {
                exact[*id] = true;
                eligible.get(*id).copied().unwrap_or(false)
            } else {
                false
            }
        });
        let documents = &self.documents;
        let needed = offset.saturating_add(limit).saturating_add(1);
        top_k(&mut self.candidates, needed, |a, b| {
            stable_order(&documents[*a], &documents[*b])
        });
        // Exact matches precede every fuzzy result. Once the requested prefix
        // is full, overlap scoring cannot change this page or hasMore.
        if !exact_only && self.candidates.len() < needed {
            self.overlaps.fill(0);
            self.fuzzy.clear();
            for gram in &grams {
                if let Some(ids) = self.postings.get(gram) {
                    for id in ids {
                        self.overlaps[*id] += 1;
                    }
                }
            }
            for (id, overlap) in self.overlaps.iter().copied().enumerate() {
                if overlap == 0 || self.exact[id] || !eligible.get(id).copied().unwrap_or(false) {
                    continue;
                }
                let containment = overlap as f64 / grams.len().max(1) as f64;
                let dice = 2.0 * overlap as f64
                    / (grams.len() + self.counts[id].min(grams.len() * 4)).max(1) as f64;
                let score = containment * 0.8 + dice * 0.2;
                if score >= 0.28 {
                    self.fuzzy.push((id, score));
                }
            }
            top_k(
                &mut self.fuzzy,
                needed - self.candidates.len(),
                |(a, sa), (b, sb)| {
                    sb.partial_cmp(sa)
                        .unwrap_or(Ordering::Equal)
                        .then_with(|| stable_order(&documents[*a], &documents[*b]))
                },
            );
            self.candidates.extend(self.fuzzy.iter().map(|(id, _)| *id));
        }
        let has_more = self.candidates.len().saturating_sub(offset) > limit;
        (
            self.candidates
                .iter()
                .skip(offset)
                .take(limit)
                .map(|id| self.documents[*id].id.clone())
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
    let Some(index) = (!query_units.is_empty())
        .then(|| Utf16Pattern::new(&query_units).find(&lower_units))
        .flatten()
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

#[cfg(test)]
mod tests {
    use super::*;

    fn reference_search(
        index: &TrigramIndex,
        query: &str,
        exact_only: bool,
        eligible: &[bool],
        offset: usize,
        limit: usize,
        rules: &TextRules,
    ) -> (Vec<String>, bool) {
        let query = rules.normalize(trim_js(query));
        let query: Vec<_> = clipboard_manager_host::json::utf16(&query).collect();
        if query.is_empty() {
            return (vec![], false);
        }
        let mut exact: Vec<_> = index
            .text
            .iter()
            .enumerate()
            .filter_map(|(id, text)| {
                text.windows(query.len())
                    .any(|window| window == query)
                    .then_some(id)
            })
            .collect();
        exact.sort_by(|a, b| stable_order(&index.documents[*a], &index.documents[*b]));
        let mut ranked = exact;
        if !exact_only {
            let exact: HashSet<_> = ranked.iter().copied().collect();
            let grams = trigrams(&query);
            let mut overlaps: HashMap<usize, usize> = HashMap::new();
            for gram in &grams {
                if let Some(ids) = index.postings.get(gram) {
                    for id in ids {
                        *overlaps.entry(*id).or_default() += 1;
                    }
                }
            }
            let mut fuzzy: Vec<_> = overlaps
                .into_iter()
                .filter_map(|(id, overlap)| {
                    let containment = overlap as f64 / grams.len().max(1) as f64;
                    let dice = 2.0 * overlap as f64
                        / (grams.len() + index.counts[id].min(grams.len() * 4)).max(1) as f64;
                    let score = containment * 0.8 + dice * 0.2;
                    (!exact.contains(&id) && score >= 0.28).then_some((id, score))
                })
                .collect();
            fuzzy.sort_by(|(a, sa), (b, sb)| {
                sb.partial_cmp(sa)
                    .unwrap_or(Ordering::Equal)
                    .then_with(|| stable_order(&index.documents[*a], &index.documents[*b]))
            });
            ranked.extend(fuzzy.into_iter().map(|(id, _)| id));
        }
        let retained: Vec<_> = ranked
            .into_iter()
            .filter(|id| eligible[*id])
            .skip(offset)
            .take(limit + 1)
            .collect();
        let has_more = retained.len() > limit;
        (
            retained
                .into_iter()
                .take(limit)
                .map(|id| index.documents[id].id.clone())
                .collect(),
            has_more,
        )
    }

    #[test]
    fn posting_intersection_top_k_and_reused_scratch_match_full_scan_and_full_sort() {
        let rules = TextRules::new("en-US").unwrap();
        let texts = [
            "alpha benchmark needle ordinary text",
            "benchmark needler fuzzy text",
            "alpha beta gamma",
            "aaaaaabaaaaaa repeated repeated",
            "😀x needle benchmark",
            "unpaired \u{FDD0}D800 needle",
            "needle benchmark ordering",
            "alpha alpha alphas",
        ];
        let documents: Vec<_> = (0..128)
            .map(|id| StoredSearchDocument {
                id: format!("doc-{id}"),
                full_text: format!("{} {id}", texts[id % texts.len()]).into(),
                metadata_text: if id % 2 == 0 {
                    "rust editor text".into()
                } else {
                    "link browser".into()
                },
                preview: "".into(),
                is_pinned: id % 7 == 0,
                timestamp: (id % 5) as f64,
                order: id,
            })
            .collect();
        let mut index = TrigramIndex::new(&documents, &rules);
        for eligible in [
            vec![true; documents.len()],
            (0..documents.len()).map(|id| id % 3 != 0).collect(),
        ] {
            for query in [
                "a",
                "al",
                "alp",
                "alpha",
                "benchmark needle",
                "needlr",
                "repeated",
                "😀",
                "😀x",
                "\u{FDD0}D800",
                "missing xyz",
            ] {
                let exact_only = rules.normalized_code_points(query) < 4;
                for offset in [0, 1, 5, 70, 200] {
                    for limit in [1, 5, 30] {
                        let expected = reference_search(
                            &index, query, exact_only, &eligible, offset, limit, &rules,
                        );
                        assert_eq!(
                            index.search(query, exact_only, &eligible, offset, limit, &rules),
                            expected,
                            "{query:?} offset={offset} limit={limit}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn fast_utf16_substring_matches_windows_including_low_byte_collisions_and_surrogates() {
        let alphabet = [0, 1, 255, 256, 257, 0xD800, 0xDC00, 0xFDD0, 0xFFFF];
        let mut state = 17u64;
        for sample in 0..2000 {
            let mut next = || {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
                alphabet[(state >> 32) as usize % alphabet.len()]
            };
            let text: Vec<_> = (0..sample % 97).map(|_| next()).collect();
            let query: Vec<_> = if sample % 2 == 0 && !text.is_empty() {
                text[sample % text.len()..]
                    .iter()
                    .take(sample % 17)
                    .copied()
                    .collect()
            } else {
                (0..sample % 17).map(|_| next()).collect()
            };
            let expected = if query.is_empty() {
                Some(0)
            } else {
                text.windows(query.len()).position(|window| window == query)
            };
            assert_eq!(Utf16Pattern::new(&query).find(&text), expected);
        }
    }
}
