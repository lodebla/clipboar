//! Content templates of the `generate` section.
//!
//! A template is literal text with placeholders in braces:
//!
//! | placeholder   | expands to                                              |
//! |---------------|---------------------------------------------------------|
//! | `{index}`     | the clip index, in decimal                              |
//! | `{marker}`    | the generator's `marker` (required when used)           |
//! | `{padding}`   | `padding` bytes of `A`                                  |
//! | `{pixel}`     | the 1x1 PNG data URL ([`crate::thumbnails::PIXEL`])     |
//! | `{lorem}`     | `lorem ipsum ` once                                     |
//! | `{lorem xN}`  | `lorem ipsum ` repeated N times                         |
//!
//! `{{` and `}}` are literal braces. Unknown placeholders and unbalanced braces are
//! errors, so a typo cannot silently produce different clips.
use crate::thumbnails::PIXEL;

const LOREM: &str = "lorem ipsum ";
/// Largest accepted `{lorem xN}` repeat count.
pub const MAX_LOREM_REPEAT: u32 = 1_000_000;
const INDEX_DIGITS: usize = 10;

#[derive(Clone, Debug, Eq, PartialEq)]
enum Part {
    Literal(String),
    Index,
    Marker,
    Padding,
    Pixel,
    Lorem(u32),
}

/// The values a template renders against.
#[derive(Clone, Copy, Debug)]
pub struct RenderContext<'a> {
    /// The generator's `marker`.
    pub marker: &'a str,
    /// The generator's `padding` string (`A` repeated).
    pub padding: &'a str,
}

/// A parsed content template.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Template {
    parts: Vec<Part>,
}

fn placeholder(name: &str) -> Result<Part, String> {
    match name {
        "index" => Ok(Part::Index),
        "marker" => Ok(Part::Marker),
        "padding" => Ok(Part::Padding),
        "pixel" => Ok(Part::Pixel),
        "lorem" => Ok(Part::Lorem(1)),
        other => match other
            .strip_prefix("lorem x")
            .and_then(|count| count.parse::<u32>().ok())
        {
            Some(count) if count <= MAX_LOREM_REPEAT => Ok(Part::Lorem(count)),
            Some(_) => Err(format!(
                "`{{{other}}}` repeats more than {MAX_LOREM_REPEAT} times"
            )),
            None => Err(format!("unknown placeholder `{{{other}}}`")),
        },
    }
}

impl Template {
    /// Parses `source`.
    pub fn parse(source: &str) -> Result<Self, String> {
        let bytes = source.as_bytes();
        let mut parts = Vec::new();
        let mut literal = String::new();
        let mut literal_start = 0;
        let mut index = 0;
        while index < bytes.len() {
            let next = bytes.get(index + 1);
            match bytes[index] {
                // Doubled braces keep their first brace; both are consumed.
                b'{' | b'}' if next == Some(&bytes[index]) => {
                    literal.push_str(&source[literal_start..=index]);
                    index += 2;
                    literal_start = index;
                }
                b'{' => {
                    literal.push_str(&source[literal_start..index]);
                    let close = source[index + 1..]
                        .find('}')
                        .map(|offset| index + 1 + offset)
                        .ok_or("unclosed `{` (write `{{` for a literal brace)")?;
                    if !literal.is_empty() {
                        parts.push(Part::Literal(std::mem::take(&mut literal)));
                    }
                    parts.push(placeholder(&source[index + 1..close])?);
                    index = close + 1;
                    literal_start = index;
                }
                b'}' => return Err("unmatched `}` (write `}}` for a literal brace)".into()),
                _ => index += 1,
            }
        }
        literal.push_str(&source[literal_start..]);
        if !literal.is_empty() {
            parts.push(Part::Literal(literal));
        }
        Ok(Self { parts })
    }

    /// Whether rendering needs the generator's `marker`.
    pub fn uses_marker(&self) -> bool {
        self.parts.contains(&Part::Marker)
    }

    /// Upper bound of a rendered clip in bytes (indexes count as ten digits).
    pub fn max_length(&self, marker: usize, padding: usize) -> usize {
        self.parts.iter().fold(0usize, |total, part| {
            total.saturating_add(match part {
                Part::Literal(text) => text.len(),
                Part::Index => INDEX_DIGITS,
                Part::Marker => marker,
                Part::Padding => padding,
                Part::Pixel => PIXEL.len(),
                Part::Lorem(count) => LOREM.len().saturating_mul(*count as usize),
            })
        })
    }

    /// Renders the clip `index`.
    pub fn render(&self, index: u32, context: &RenderContext<'_>) -> String {
        let mut output = String::with_capacity(
            self.max_length(context.marker.len(), context.padding.len()),
        );
        for part in &self.parts {
            match part {
                Part::Literal(text) => output.push_str(text),
                Part::Index => output.push_str(&index.to_string()),
                Part::Marker => output.push_str(context.marker),
                Part::Padding => output.push_str(context.padding),
                Part::Pixel => output.push_str(PIXEL),
                Part::Lorem(count) => {
                    for _ in 0..*count {
                        output.push_str(LOREM);
                    }
                }
            }
        }
        output
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render(source: &str, index: u32) -> String {
        Template::parse(source).unwrap().render(
            index,
            &RenderContext {
                marker: "needle",
                padding: "AAA",
            },
        )
    }

    #[test]
    fn expands_every_placeholder() {
        assert_eq!(render("n{index}-{marker}-{padding}", 7), "n7-needle-AAA");
        assert_eq!(render("{lorem}|{lorem x2}|{lorem x0}", 0), "lorem ipsum |lorem ipsum lorem ipsum |");
        assert_eq!(render("{pixel}#{index}", 42), format!("{PIXEL}#42"));
        assert_eq!(render("héllo wörld {index} ✓", 1), "héllo wörld 1 ✓");
    }

    #[test]
    fn doubled_braces_are_literal() {
        assert_eq!(render("{{index}} {index} }}", 3), "{index} 3 }");
        assert_eq!(render("{{}}", 0), "{}");
    }

    #[test]
    fn rejects_typos_instead_of_guessing() {
        for (source, expected) in [
            ("{idx}", "unknown placeholder `{idx}`"),
            ("{lorem x}", "unknown placeholder `{lorem x}`"),
            ("{lorem x2000000}", "repeats more than"),
            ("open {index", "unclosed"),
            ("close }", "unmatched"),
            ("{a{index}}", "unknown placeholder"),
        ] {
            let error = Template::parse(source).unwrap_err();
            assert!(error.contains(expected), "{source}: {error}");
        }
    }

    #[test]
    fn reports_marker_use_and_size_bounds() {
        assert!(Template::parse("a{marker}").unwrap().uses_marker());
        assert!(!Template::parse("a{index}").unwrap().uses_marker());
        let template = Template::parse("ab{index}{marker}{padding}{lorem x3}").unwrap();
        assert_eq!(template.max_length(5, 7), 2 + 10 + 5 + 7 + 36);
        assert!(template.render(u32::MAX, &RenderContext { marker: "12345", padding: "1234567" }).len() <= 2 + 10 + 5 + 7 + 36);
    }
}
