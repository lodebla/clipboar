//! Bounded, linear-time metadata extraction from untrusted HTML.
//!
//! Port of `extractLinkMetadata` in `src/shared/link-preview.ts`: no DOM and no
//! backtracking. Only the first `HTML_SCAN_CHARS` UTF-16 units of the page are
//! scanned, and only up to `</head`. Every delimiter is ASCII, so the scan works
//! on UTF-8 bytes and only converts byte offsets at those delimiters.

use super::limits::{HTML_SCAN_CHARS, SITE_NAME_CHARS, TITLE_CHARS};
use desktop_contracts::{link_preview::parse_previewable_url, trim_js};
use std::{borrow::Cow, collections::HashSet};
use url::Url;

const ICON_RELS: [&str; 3] = ["icon", "apple-touch-icon", "apple-touch-icon-precomposed"];
const MAX_TAG_NAME_BYTES: usize = 32;
/// Declared icon sizes up to this edge are preferred, largest first.
const PREFERRED_ICON_EDGE: u64 = 192;

/// Page metadata before optional remote images are fetched and bounded.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LinkMetadata {
    pub title: Option<String>,
    pub site_name: Option<String>,
    pub image_url: Option<String>,
    /// Raster icon candidates in preference order, ending with the origin's
    /// `/favicon.ico` when it is a previewable URL.
    pub icon_urls: Vec<String>,
}

/// Extracts the title, site name, preview image and icon candidates of `html`,
/// resolving relative references against `page_url`. Private/non-HTTP asset
/// URLs are dropped, as are SVG icon URLs. Image MIME checks happen at fetch.
pub fn extract_link_metadata(html: &str, page_url: &Url) -> LinkMetadata {
    let html = bounded_prefix(html, HTML_SCAN_CHARS);
    let scan_limit = find_head_end(html).unwrap_or(html.len());
    let mut meta = MetaTags::default();
    let mut icons: Vec<IconCandidate> = Vec::new();
    let mut title_text: Option<String> = None;
    let mut cursor = 0;

    while cursor < scan_limit {
        let Some(tag) = next_html_tag(html, cursor, scan_limit) else {
            break;
        };
        cursor = tag.end;
        if tag.closing {
            continue;
        }
        if tag.name.eq_ignore_ascii_case("meta") {
            collect_meta(&mut meta, tag.raw);
        } else if tag.name.eq_ignore_ascii_case("link") {
            collect_icon(&mut icons, tag.raw, page_url);
        } else if title_text.is_none() && tag.name.eq_ignore_ascii_case("title") {
            let closing = find_closing_tag(html, tag.end, scan_limit, "title");
            let title_end = closing.as_ref().map_or(scan_limit, |closing| closing.start);
            title_text = Some(strip_html_tags(&html[tag.end..title_end]));
            cursor = closing.map_or(scan_limit, |closing| closing.end);
        }
    }

    let MetaTags {
        og_title,
        twitter_title,
        og_site_name,
        og_image_secure_url,
        og_image,
        twitter_image,
        twitter_image_src,
    } = meta;
    let title = og_title.or(twitter_title).or_else(|| {
        clean_metadata_text(
            &decode_html_entities(title_text.as_deref().unwrap_or("")),
            TITLE_CHARS,
        )
    });
    let site_name = og_site_name
        .as_deref()
        .and_then(|name| clean_metadata_text(name, SITE_NAME_CHARS));
    let image_url = [
        og_image_secure_url,
        og_image,
        twitter_image,
        twitter_image_src,
    ]
    .iter()
    .find_map(|value| resolve_safe_asset(value.as_deref(), page_url))
    .map(String::from);

    icons.sort_by(|a, b| {
        let (rank_a, rank_b) = (icon_rank(a.size), icon_rank(b.size));
        rank_a
            .cmp(&rank_b)
            .then_with(|| {
                if rank_a == 0 {
                    b.size.cmp(&a.size)
                } else {
                    a.index.cmp(&b.index)
                }
            })
            .then_with(|| a.index.cmp(&b.index))
    });
    let mut seen: HashSet<&str> = HashSet::new();
    let mut icon_urls: Vec<String> = icons
        .iter()
        .filter(|icon| seen.insert(icon.url.as_str()))
        .map(|icon| icon.url.clone())
        .collect();
    if let Some(favicon) = resolve_safe_asset(Some("/favicon.ico"), page_url).map(String::from)
        && !icon_urls.contains(&favicon)
    {
        icon_urls.push(favicon);
    }

    LinkMetadata {
        title,
        site_name,
        image_url,
        icon_urls,
    }
}

/// The `<meta>` keys that feed the result; the first non-empty value wins.
#[derive(Default)]
struct MetaTags {
    og_title: Option<String>,
    twitter_title: Option<String>,
    og_site_name: Option<String>,
    og_image_secure_url: Option<String>,
    og_image: Option<String>,
    twitter_image: Option<String>,
    twitter_image_src: Option<String>,
}

impl MetaTags {
    fn slot(&mut self, key: &str) -> Option<&mut Option<String>> {
        let is = |name: &str| key.eq_ignore_ascii_case(name);
        if is("og:title") {
            Some(&mut self.og_title)
        } else if is("twitter:title") {
            Some(&mut self.twitter_title)
        } else if is("og:site_name") {
            Some(&mut self.og_site_name)
        } else if is("og:image:secure_url") {
            Some(&mut self.og_image_secure_url)
        } else if is("og:image") {
            Some(&mut self.og_image)
        } else if is("twitter:image") {
            Some(&mut self.twitter_image)
        } else if is("twitter:image:src") {
            Some(&mut self.twitter_image_src)
        } else {
            None
        }
    }
}

struct IconCandidate {
    url: String,
    size: Option<u64>,
    index: usize,
}

fn icon_rank(size: Option<u64>) -> u8 {
    match size {
        None => 1,
        Some(size) if size <= PREFERRED_ICON_EDGE => 0,
        Some(_) => 2,
    }
}

fn collect_meta(meta: &mut MetaTags, raw: &str) {
    let attributes = parse_tag_attributes(raw);
    let key = [attributes.property.as_deref(), attributes.name.as_deref()]
        .into_iter()
        .flatten()
        .find(|value| !value.is_empty())
        .unwrap_or("");
    let Some(slot) = meta.slot(trim_js(key)) else {
        return;
    };
    if slot.is_none() {
        *slot = clean_metadata_text(attributes.content.as_deref().unwrap_or(""), TITLE_CHARS);
    }
}

fn collect_icon(icons: &mut Vec<IconCandidate>, raw: &str, page_url: &Url) {
    let attributes = parse_tag_attributes(raw);
    let is_icon = attributes
        .rel
        .as_deref()
        .unwrap_or("")
        .split(is_js_space)
        .any(|token| ICON_RELS.iter().any(|rel| token.eq_ignore_ascii_case(rel)));
    if !is_icon || contains_ignore_ascii_case(attributes.kind.as_deref().unwrap_or(""), "svg") {
        return;
    }
    let Some(safe) = resolve_safe_asset(attributes.href.as_deref(), page_url) else {
        return;
    };
    if is_svg_path(&safe) {
        return;
    }
    icons.push(IconCandidate {
        size: parse_declared_icon_size(attributes.sizes.as_deref()),
        index: icons.len(),
        url: String::from(safe),
    });
}

/// The longest prefix of `html` holding at most `max_units` UTF-16 code units,
/// never splitting a character.
fn bounded_prefix(html: &str, max_units: usize) -> &str {
    if html.len() <= max_units {
        return html;
    }
    let mut units = 0;
    for (index, character) in html.char_indices() {
        units += character.len_utf16();
        if units > max_units {
            return &html[..index];
        }
    }
    html
}

fn find_head_end(html: &str) -> Option<usize> {
    let start = html
        .as_bytes()
        .windows(b"</head".len())
        .position(|window| window.eq_ignore_ascii_case(b"</head"))?;
    // The TS scanner takes its index from a lowercased UTF-16 copy. A
    // lowercase expansion (notably U+0130) before the head shifts that index.
    let lower_units = html[..start]
        .chars()
        .flat_map(char::to_lowercase)
        .map(char::len_utf16)
        .sum();
    Some(bounded_prefix(html, lower_units).len())
}

struct HtmlTag<'a> {
    name: &'a str,
    closing: bool,
    start: usize,
    end: usize,
    raw: &'a str,
}

/// The next element tag in `html[cursor..limit]`, skipping comments, doctypes
/// and nameless tags. Returns `None` when the remaining text holds no complete tag.
fn next_html_tag(html: &str, mut cursor: usize, limit: usize) -> Option<HtmlTag<'_>> {
    let bytes = html.as_bytes();
    while cursor < limit {
        let start = cursor + html.get(cursor..)?.find('<')?;
        if start >= limit {
            return None;
        }
        if html[start..].starts_with("<!--") {
            let comment_end = start + 4 + html.get(start + 4..)?.find("-->")?;
            if comment_end + 3 > limit {
                return None;
            }
            cursor = comment_end + 3;
            continue;
        }
        let close = find_html_tag_end(html, start, limit)?;
        let mut position = start + 1;
        let mut closing = false;
        if bytes.get(position) == Some(&b'/') {
            closing = true;
            position += 1;
        }
        while position < close && is_html_space(bytes[position]) {
            position += 1;
        }
        let name_start = position;
        while position < close && is_tag_name_byte(bytes[position]) {
            position += 1;
        }
        if position == name_start {
            cursor = close + 1;
            continue;
        }
        let name = if position - name_start <= MAX_TAG_NAME_BYTES {
            &html[name_start..position]
        } else {
            ""
        };
        return Some(HtmlTag {
            name,
            closing,
            start,
            end: close + 1,
            raw: &html[start..=close],
        });
    }
    None
}

/// Index of the `>` closing the tag opened at `start`; quoted `>` do not count.
fn find_html_tag_end(html: &str, start: usize, limit: usize) -> Option<usize> {
    let mut quote = 0u8;
    for (offset, &byte) in html.as_bytes().get(start + 1..limit)?.iter().enumerate() {
        if quote != 0 {
            if byte == quote {
                quote = 0;
            }
        } else if byte == b'"' || byte == b'\'' {
            quote = byte;
        } else if byte == b'>' {
            return Some(start + 1 + offset);
        }
    }
    None
}

fn find_closing_tag<'a>(
    html: &'a str,
    mut cursor: usize,
    limit: usize,
    name: &str,
) -> Option<HtmlTag<'a>> {
    while cursor < limit {
        let tag = next_html_tag(html, cursor, limit)?;
        if tag.closing && tag.name.eq_ignore_ascii_case(name) {
            return Some(tag);
        }
        cursor = tag.end;
    }
    None
}

fn strip_html_tags(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    let mut cursor = 0;
    while cursor < value.len() {
        let Some(offset) = value[cursor..].find('<') else {
            result.push_str(&value[cursor..]);
            return result;
        };
        let start = cursor + offset;
        let Some(end) = find_html_tag_end(value, start, value.len()) else {
            result.push_str(&value[cursor..]);
            return result;
        };
        result.push_str(&value[cursor..start]);
        cursor = end + 1;
    }
    result
}

/// The attributes of one tag that the extractor reads. Names are matched ASCII
/// case-insensitively, the first occurrence wins, values are entity-decoded.
#[derive(Default)]
struct Attributes {
    content: Option<String>,
    name: Option<String>,
    property: Option<String>,
    rel: Option<String>,
    kind: Option<String>,
    href: Option<String>,
    sizes: Option<String>,
}

impl Attributes {
    fn slot(&mut self, name: &str) -> Option<&mut Option<String>> {
        let is = |expected: &str| name.eq_ignore_ascii_case(expected);
        if is("content") {
            Some(&mut self.content)
        } else if is("name") {
            Some(&mut self.name)
        } else if is("property") {
            Some(&mut self.property)
        } else if is("rel") {
            Some(&mut self.rel)
        } else if is("type") {
            Some(&mut self.kind)
        } else if is("href") {
            Some(&mut self.href)
        } else if is("sizes") {
            Some(&mut self.sizes)
        } else {
            None
        }
    }
}

/// Parses `<name attr=value ...>` without regular expressions. `tag` is the raw
/// tag text including both angle brackets.
fn parse_tag_attributes(tag: &str) -> Attributes {
    let bytes = tag.as_bytes();
    let at = |index: usize| bytes.get(index).copied().unwrap_or(0);
    let limit = bytes.len().saturating_sub(1);
    let mut attributes = Attributes::default();
    let mut cursor = 1;
    if at(cursor) == b'/' {
        cursor += 1;
    }
    while cursor < limit && is_html_space(at(cursor)) {
        cursor += 1;
    }
    while cursor < limit && is_tag_name_byte(at(cursor)) {
        cursor += 1;
    }
    while cursor < limit {
        while cursor < limit && (is_html_space(at(cursor)) || at(cursor) == b'/') {
            cursor += 1;
        }
        let name_start = cursor;
        while cursor < limit
            && !is_html_space(at(cursor))
            && at(cursor) != b'='
            && at(cursor) != b'/'
        {
            cursor += 1;
        }
        if cursor == name_start {
            cursor += 1;
            continue;
        }
        let name = &tag[name_start..cursor];
        while cursor < limit && is_html_space(at(cursor)) {
            cursor += 1;
        }
        let mut value = "";
        if at(cursor) == b'=' {
            cursor += 1;
            while cursor < limit && is_html_space(at(cursor)) {
                cursor += 1;
            }
            let quote = at(cursor);
            if quote == b'"' || quote == b'\'' {
                cursor += 1;
                let value_start = cursor;
                while cursor < limit && at(cursor) != quote {
                    cursor += 1;
                }
                value = &tag[value_start..cursor];
                if cursor < limit {
                    cursor += 1;
                }
            } else {
                let value_start = cursor;
                while cursor < limit && !is_html_space(at(cursor)) {
                    cursor += 1;
                }
                value = &tag[value_start..cursor];
            }
        }
        if let Some(slot) = attributes.slot(name)
            && slot.is_none()
        {
            *slot = Some(decode_html_entities(value).into_owned());
        }
    }
    attributes
}

fn is_html_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | 0x0c)
}

fn is_tag_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'-' | b'_')
}

/// JavaScript `\s` and `String.prototype.trim` whitespace; the same set as
/// `desktop_contracts::trim_js`.
fn is_js_space(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

fn contains_ignore_ascii_case(haystack: &str, needle: &str) -> bool {
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}

/// Collapses whitespace runs to one space, trims, and keeps at most `max_units`
/// UTF-16 code units without splitting a surrogate pair.
fn clean_metadata_text(value: &str, max_units: usize) -> Option<String> {
    let mut text = String::new();
    let mut units = 0usize;
    let mut pending_space = false;
    for character in value.chars() {
        if is_js_space(character) {
            pending_space = !text.is_empty();
            continue;
        }
        if pending_space {
            if units + 1 > max_units {
                break;
            }
            text.push(' ');
            units += 1;
            pending_space = false;
        }
        let width = character.len_utf16();
        if units + width > max_units {
            break;
        }
        text.push(character);
        units += width;
    }
    (!text.is_empty()).then_some(text)
}

/// Decodes numeric references and the small named-entity table of the Electron
/// extractor; unknown named entities are kept verbatim.
fn decode_html_entities(value: &str) -> Cow<'_, str> {
    let Some(mut ampersand) = value.find('&') else {
        return Cow::Borrowed(value);
    };
    let mut decoded = String::new();
    let mut copied = 0;
    loop {
        let mut next_search = ampersand + 1;
        if let Some((end, replacement)) = entity_at(value, ampersand) {
            if let Some(replacement) = replacement {
                if copied == 0 {
                    decoded.reserve(value.len());
                }
                decoded.push_str(&value[copied..ampersand]);
                decoded.push(replacement);
                copied = end;
            }
            next_search = end;
        }
        match value[next_search..].find('&') {
            Some(offset) => ampersand = next_search + offset,
            None => break,
        }
    }
    if copied == 0 {
        return Cow::Borrowed(value);
    }
    decoded.push_str(&value[copied..]);
    Cow::Owned(decoded)
}

/// Matches `&#x1F600;`, `&#128512;` or `&name;` at `start`. Returns the end of the
/// reference and its replacement (`None` for an unknown named entity).
fn entity_at(value: &str, start: usize) -> Option<(usize, Option<char>)> {
    let rest = value.as_bytes().get(start + 1..)?;
    if rest.first() == Some(&b'#') {
        let (digits_start, radix, max_digits) = match rest.get(1) {
            Some(b'x' | b'X') => (2usize, 16u32, 8usize),
            _ => (1usize, 10u32, 10usize),
        };
        let digits = rest.get(digits_start..)?;
        let length = digits
            .iter()
            .take_while(|byte| char::from(**byte).is_digit(radix))
            .count();
        if length == 0 || length > max_digits || digits.get(length) != Some(&b';') {
            return None;
        }
        let code = digits[..length].iter().try_fold(0u64, |code, byte| {
            Some(code * u64::from(radix) + u64::from(char::from(*byte).to_digit(radix)?))
        })?;
        let replacement = if code == 0 || code > 0x10_FFFF || (0xD800..=0xDFFF).contains(&code) {
            '\u{FFFD}'
        } else {
            u32::try_from(code)
                .ok()
                .and_then(char::from_u32)
                .unwrap_or('\u{FFFD}')
        };
        return Some((start + 1 + digits_start + length + 1, Some(replacement)));
    }
    let length = rest
        .iter()
        .take_while(|byte| byte.is_ascii_alphanumeric())
        .count();
    if length < 2 || !rest[0].is_ascii_alphabetic() || rest.get(length) != Some(&b';') {
        return None;
    }
    Some((
        start + 1 + length + 1,
        named_entity(&value[start + 1..start + 1 + length]),
    ))
}

fn named_entity(name: &str) -> Option<char> {
    const ENTITIES: [(&str, char); 16] = [
        ("amp", '&'),
        ("apos", '\''),
        ("copy", '\u{A9}'),
        ("gt", '>'),
        ("hellip", '\u{2026}'),
        ("ldquo", '\u{201C}'),
        ("lsquo", '\u{2018}'),
        ("lt", '<'),
        ("mdash", '\u{2014}'),
        // The Electron table decodes `&nbsp;` to a plain space.
        ("nbsp", ' '),
        ("ndash", '\u{2013}'),
        ("quot", '"'),
        ("rdquo", '\u{201D}'),
        ("reg", '\u{AE}'),
        ("rsquo", '\u{2019}'),
        ("trade", '\u{2122}'),
    ];
    ENTITIES
        .iter()
        .find(|(entity, _)| entity.eq_ignore_ascii_case(name))
        .map(|(_, character)| *character)
}

fn resolve_safe_asset(value: Option<&str>, base: &Url) -> Option<Url> {
    let value = trim_js(value?);
    if value.is_empty() {
        return None;
    }
    parse_previewable_url(base.join(value).ok()?.as_str())
}

fn is_svg_path(url: &Url) -> bool {
    let path = url.path().as_bytes();
    path.len() >= 4 && path[path.len() - 4..].eq_ignore_ascii_case(b".svg")
}

/// The largest edge among `WxH` tokens of a `sizes` attribute, or `None` when no
/// token declares a positive size.
fn parse_declared_icon_size(value: Option<&str>) -> Option<u64> {
    let mut largest = 0u64;
    for token in value?.split(is_js_space) {
        let Some((width, height)) = token.split_once(['x', 'X']) else {
            continue;
        };
        if let (Some(width), Some(height)) = (parse_dimension(width), parse_dimension(height)) {
            largest = largest.max(width.max(height));
        }
    }
    (largest > 0).then_some(largest)
}

fn parse_dimension(digits: &str) -> Option<u64> {
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(digits.bytes().fold(0u64, |value, byte| {
        value
            .saturating_mul(10)
            .saturating_add(u64::from(byte - b'0'))
    }))
}
