//! The `generate` section: deterministic bulk clips.
//!
//! Clip `index` (0-based) of a generator is built from its fields only:
//!
//! * `id` = `idPrefix` + index (`text-` / `image-` by default);
//! * `content` = `contentTemplate` rendered for the index. An array of templates is
//!   cycled by `index % length`; every `longEvery`-th clip (index 0 included) uses
//!   `longTemplate` instead;
//! * `timestamp` = `timestampBase` (default: the run's start time) + `timestampOffset`
//!   + `timestampStep` x index, so the default step of -1 makes index 0 the newest;
//! * `isPinned` is true for every `pinnedEvery`-th clip (index 0 included).
//!
//! Clips are committed in transactions of `batch` clips. The defaults reproduce the
//! TypeScript scale and performance seeds (10,000 text clips in batches of 500, 500
//! image clips in batches of 100).
use crate::{
    spec::redact,
    template::{RenderContext, Template},
};
use desktop_contracts::{ClipboardItem, ClipboardType, validation::parse_sync_clip_item};
use serde::Deserialize;
use serde_json::Value;
use std::ops::Range;

/// Default `contentTemplate` of text generators.
pub const DEFAULT_TEXT_TEMPLATE: &str = "scale text clip number {index}";
/// Default `contentTemplate` of image generators.
pub const DEFAULT_IMAGE_TEMPLATE: &str = "{pixel}#{index}";
/// Largest accepted `padding`.
pub const MAX_PADDING: u32 = 16 * 1024 * 1024;
/// Largest accepted rendered clip.
pub const MAX_CLIP_BYTES: usize = 64 * 1024 * 1024;

/// The clip type a generator produces.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum GeneratorKind {
    /// `text` clips.
    Text,
    /// `image` clips (the store derives their thumbnails).
    Image,
}

impl GeneratorKind {
    /// The spec spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Image => "image",
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Templates {
    One(String),
    Many(Vec<String>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawGenerator {
    kind: GeneratorKind,
    count: u32,
    id_prefix: Option<String>,
    content_template: Option<Templates>,
    long_every: Option<u32>,
    long_template: Option<String>,
    marker: Option<String>,
    padding: Option<u32>,
    timestamp_base: Option<f64>,
    timestamp_offset: Option<f64>,
    timestamp_step: Option<f64>,
    batch: Option<u32>,
    pinned_every: Option<u32>,
    source: Option<String>,
}

/// A validated generator.
#[derive(Clone, Debug)]
pub struct Generator {
    kind: GeneratorKind,
    count: u32,
    id_prefix: String,
    templates: Vec<Template>,
    long: Option<(u32, Template)>,
    marker: String,
    padding: String,
    timestamp_base: Option<f64>,
    timestamp_offset: f64,
    timestamp_step: f64,
    batch: u32,
    pinned_every: Option<u32>,
    source: String,
}

impl Generator {
    /// Validates one `generate` element. Errors carry no path; the caller adds it.
    pub fn from_value(value: &Value) -> Result<Self, String> {
        if !value.is_object() {
            return Err("must be an object".into());
        }
        let raw = RawGenerator::deserialize(value).map_err(|error| redact(&error.to_string()))?;
        let (default_prefix, default_template, default_batch) = match raw.kind {
            GeneratorKind::Text => ("text-", DEFAULT_TEXT_TEMPLATE, 500),
            GeneratorKind::Image => ("image-", DEFAULT_IMAGE_TEMPLATE, 100),
        };
        let templates = match raw.content_template {
            None => vec![Template::parse(default_template)?],
            Some(Templates::One(source)) => vec![
                Template::parse(&source).map_err(|error| format!("contentTemplate: {error}"))?,
            ],
            Some(Templates::Many(sources)) if sources.is_empty() => {
                return Err("`contentTemplate` needs at least one template".into());
            }
            Some(Templates::Many(sources)) => sources
                .iter()
                .enumerate()
                .map(|(index, source)| {
                    Template::parse(source)
                        .map_err(|error| format!("contentTemplate[{index}]: {error}"))
                })
                .collect::<Result<_, _>>()?,
        };
        let long = match (raw.long_every, raw.long_template) {
            (None, None) => None,
            (Some(0), _) => return Err("`longEvery` must be at least 1".into()),
            (Some(every), Some(source)) => Some((
                every,
                Template::parse(&source).map_err(|error| format!("longTemplate: {error}"))?,
            )),
            (Some(_), None) => return Err("`longEvery` needs `longTemplate`".into()),
            (None, Some(_)) => return Err("`longTemplate` needs `longEvery`".into()),
        };
        let padding_length = raw.padding.unwrap_or(0);
        if padding_length > MAX_PADDING {
            return Err(format!("`padding` is limited to {MAX_PADDING} bytes"));
        }
        let marker_length = raw.marker.as_deref().map_or(0, str::len);
        for template in templates.iter().chain(long.iter().map(|(_, template)| template)) {
            if template.uses_marker() && raw.marker.is_none() {
                return Err("a template uses `{marker}` but `marker` is not set".into());
            }
            if template.max_length(marker_length, padding_length as usize) > MAX_CLIP_BYTES {
                return Err(format!(
                    "a template can expand beyond {} MiB per clip",
                    MAX_CLIP_BYTES / (1024 * 1024)
                ));
            }
        }
        if raw.batch == Some(0) {
            return Err("`batch` must be at least 1".into());
        }
        if raw.pinned_every == Some(0) {
            return Err("`pinnedEvery` must be at least 1".into());
        }
        let source = raw.source.unwrap_or_else(|| "desktop".into());
        if !["desktop", "extension"].contains(&source.as_str()) {
            return Err("`source` must be `desktop` or `extension`".into());
        }
        Ok(Self {
            kind: raw.kind,
            count: raw.count,
            id_prefix: raw.id_prefix.unwrap_or_else(|| default_prefix.into()),
            templates,
            long,
            marker: raw.marker.unwrap_or_default(),
            padding: "A".repeat(padding_length as usize),
            timestamp_base: raw.timestamp_base,
            timestamp_offset: raw.timestamp_offset.unwrap_or(0.0),
            timestamp_step: raw.timestamp_step.unwrap_or(-1.0),
            batch: raw.batch.unwrap_or(default_batch),
            pinned_every: raw.pinned_every,
            source,
        })
    }

    /// The clip type produced.
    pub fn kind(&self) -> GeneratorKind {
        self.kind
    }

    /// How many clips the generator produces.
    pub fn count(&self) -> u32 {
        self.count
    }

    /// The index ranges of the transactions, in commit order.
    pub fn batches(&self) -> impl Iterator<Item = Range<u32>> + use<> {
        let (count, batch) = (self.count, self.batch);
        (0..count)
            .step_by(batch as usize)
            .map(move |start| start..start.saturating_add(batch).min(count))
    }

    /// Clip `index`; `now_ms` replaces an absent `timestampBase`.
    pub fn item(&self, index: u32, now_ms: f64) -> ClipboardItem {
        let template = match &self.long {
            Some((every, long)) if index.is_multiple_of(*every) => long,
            _ => &self.templates[index as usize % self.templates.len()],
        };
        self.build(index, template, now_ms)
    }

    fn build(&self, index: u32, template: &Template, now_ms: f64) -> ClipboardItem {
        ClipboardItem {
            id: format!("{}{index}", self.id_prefix),
            position_id: None,
            timestamp: self.timestamp_base.unwrap_or(now_ms)
                + self.timestamp_offset
                + self.timestamp_step * f64::from(index),
            clip_type: match self.kind {
                GeneratorKind::Text => ClipboardType::Text,
                GeneratorKind::Image => ClipboardType::Image,
            },
            content: template.render(
                index,
                &RenderContext {
                    marker: &self.marker,
                    padding: &self.padding,
                },
            ),
            language: None,
            is_pinned: self.pinned_every.is_some_and(|every| index.is_multiple_of(every)),
            source: self.source.clone(),
            searchable_text: None,
            ocr_text: None,
            files: None,
            source_app: None,
            snippet_tag: None,
            custom_category: None,
            exclusive_category: None,
            source_context: None,
        }
    }

    /// Validates the first and last clip and every template against the application's
    /// clip validation, so a bad generator fails before anything is written.
    pub fn check(&self, now_ms: f64) -> Result<(), String> {
        let Some(last) = self.count.checked_sub(1) else {
            return Ok(());
        };
        let templates = self.templates.iter().chain(self.long.iter().map(|(_, long)| long));
        let samples = [self.item(0, now_ms), self.item(last, now_ms)]
            .into_iter()
            .chain(templates.map(|template| self.build(0, template, now_ms)));
        for item in samples {
            if !item.timestamp.is_finite() || item.timestamp < 0.0 {
                return Err(format!(
                    "clip `{}` would get a negative or non-finite timestamp; raise `timestampBase`",
                    item.id
                ));
            }
            let value = serde_json::to_value(&item).map_err(|error| error.to_string())?;
            if parse_sync_clip_item(&value).is_none() {
                return Err(format!(
                    "clip `{}` fails the application's clip validation",
                    item.id
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::thumbnails::PIXEL;
    use serde_json::json;

    const NOW: f64 = 1_800_000_000_000.0;

    fn generator(value: Value) -> Generator {
        Generator::from_value(&value).unwrap()
    }

    fn perf_text() -> Generator {
        generator(json!({
            "kind": "text", "count": 10000,
            "longEvery": 100,
            "longTemplate": "scale text clip number {index} {lorem x400}full-body-tail-{index}",
        }))
    }

    #[test]
    fn text_clips_follow_the_typescript_performance_seed() {
        let generator = perf_text();
        assert_eq!(generator.count(), 10_000);
        assert_eq!(generator.batches().count(), 20);
        for index in [0u32, 99, 100, 101, 5000, 9999] {
            let clip = generator.item(index, NOW);
            let expected = if index % 100 == 0 {
                format!(
                    "scale text clip number {index} {}full-body-tail-{index}",
                    "lorem ipsum ".repeat(400)
                )
            } else {
                format!("scale text clip number {index}")
            };
            assert_eq!(clip.id, format!("text-{index}"));
            assert_eq!(clip.content, expected);
            assert_eq!(clip.timestamp, NOW - f64::from(index));
            assert_eq!(clip.clip_type, ClipboardType::Text);
            assert!(!clip.is_pinned);
            assert_eq!(clip.source, "desktop");
        }
    }

    #[test]
    fn image_clips_follow_the_typescript_performance_seed() {
        let generator = generator(json!({
            "kind": "image", "count": 500, "timestampOffset": -10000,
            "contentTemplate": "{pixel}#{index}-{padding}full-image-original",
            "padding": 32768,
        }));
        assert_eq!(generator.batches().count(), 5);
        let clip = generator.item(7, NOW);
        assert_eq!(clip.id, "image-7");
        assert_eq!(
            clip.content,
            format!("{PIXEL}#7-{}full-image-original", "A".repeat(32768))
        );
        assert_eq!(clip.timestamp, NOW - 10_000.0 - 7.0);
        assert_eq!(clip.clip_type, ClipboardType::Image);
    }

    #[test]
    fn batches_cover_every_index_once() {
        let sample = generator(json!({"kind": "text", "count": 1203, "batch": 500}));
        let ranges: Vec<_> = sample.batches().collect();
        assert_eq!(ranges, [0..500, 500..1000, 1000..1203]);
        let empty = generator(json!({"kind": "image", "count": 0}));
        assert_eq!(empty.batches().count(), 0);
        empty.check(NOW).unwrap();
    }

    #[test]
    fn templates_cycle_and_every_nth_clip_is_pinned() {
        let generator = generator(json!({
            "kind": "text", "count": 400, "idPrefix": "bench-",
            "contentTemplate": ["Text {index} needle", "Text {index} sample", "Text {index} sample"],
            "pinnedEvery": 101, "timestampBase": 1_800_000_000_000i64, "source": "extension",
        }));
        let contents: Vec<_> = (0..4).map(|index| generator.item(index, 5.0).content).collect();
        assert_eq!(
            contents,
            ["Text 0 needle", "Text 1 sample", "Text 2 sample", "Text 3 needle"]
        );
        let pinned: Vec<_> = (0..400)
            .filter(|index| generator.item(*index, 5.0).is_pinned)
            .collect();
        assert_eq!(pinned, [0, 101, 202, 303]);
        let clip = generator.item(3, 5.0);
        assert_eq!((clip.id.as_str(), clip.source.as_str()), ("bench-3", "extension"));
        assert_eq!(clip.timestamp, NOW - 3.0);
    }

    #[test]
    fn rejects_ambiguous_or_unsafe_generators() {
        for (spec, expected) in [
            (json!({"count": 1}), "missing field `kind`"),
            (json!({"kind": "text"}), "missing field `count`"),
            (json!({"kind": "link", "count": 1}), "unknown variant `link`"),
            (json!({"kind": "text", "count": 1, "colour": 1}), "unknown field `colour`"),
            (json!({"kind": "text", "count": "ten"}), "invalid type: string, expected u32"),
            (json!({"kind": "text", "count": -1}), "invalid value: integer, expected u32"),
            (json!({"kind": "text", "count": 1, "longEvery": 5}), "needs `longTemplate`"),
            (json!({"kind": "text", "count": 1, "longTemplate": "x"}), "needs `longEvery`"),
            (json!({"kind": "text", "count": 1, "longEvery": 0, "longTemplate": "x"}), "at least 1"),
            (json!({"kind": "text", "count": 1, "contentTemplate": []}), "at least one template"),
            (json!({"kind": "text", "count": 1, "contentTemplate": "{marker}"}), "`marker` is not set"),
            (json!({"kind": "text", "count": 1, "contentTemplate": ["ok", "{idx}"]}), "contentTemplate[1]: unknown placeholder"),
            (json!({"kind": "text", "count": 1, "batch": 0}), "`batch` must be at least 1"),
            (json!({"kind": "text", "count": 1, "pinnedEvery": 0}), "`pinnedEvery` must be at least 1"),
            (json!({"kind": "text", "count": 1, "source": "phone"}), "`source` must be"),
            (json!({"kind": "text", "count": 1, "padding": 16777217}), "`padding` is limited"),
            (json!({"kind": "text", "count": 1, "contentTemplate": "{lorem x1000000}{lorem x1000000}{lorem x1000000}{lorem x1000000}{lorem x1000000}{lorem x1000000}"}), "beyond 64 MiB"),
        ] {
            let error = Generator::from_value(&spec).unwrap_err();
            assert!(error.contains(expected), "{spec}: {error}");
        }
    }

    #[test]
    fn check_rejects_clips_the_application_would_refuse() {
        let negative = generator(json!({"kind": "text", "count": 20, "timestampBase": 5}));
        assert!(negative.check(NOW).unwrap_err().contains("negative"));
        let late = generator(json!({"kind": "text", "count": 2, "timestampBase": 1}));
        late.check(NOW).unwrap();
        perf_text().check(NOW).unwrap();
    }
}
