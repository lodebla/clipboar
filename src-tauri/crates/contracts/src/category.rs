use crate::validation::{regex_test, slice_utf16};
use crate::{CategoryRule, ClipboardType};
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    #[serde(rename = "type")]
    pub clip_type: ClipboardType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_category: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclusive_category: Option<String>,
}
impl Category {
    fn new(clip_type: ClipboardType) -> Self {
        Self {
            clip_type,
            language: None,
            custom_category: None,
            exclusive_category: None,
        }
    }
}
pub fn identify_category(content: &str, rules: &[CategoryRule]) -> Category {
    if content.is_empty() {
        return Category::new(ClipboardType::Text);
    }
    for rule in rules {
        let name = rule.category_name();
        if name.is_empty() || regex_test(&rule.regex, &rule.flags, content) != Some(true) {
            continue;
        }
        let clip_type = match rule.target_category.as_str() {
            "custom" | "text" => ClipboardType::Text,
            "image" => ClipboardType::Image,
            "link" => ClipboardType::Link,
            "code" => ClipboardType::Code,
            _ => continue,
        };
        return Category {
            clip_type,
            language: None,
            custom_category: Some(name.into()),
            exclusive_category: rule.exclusive.then(|| name.into()),
        };
    }
    if regex_test(
        r"^data:image/(png|jpg|jpeg|gif|webp|svg\+xml);base64,",
        "i",
        content,
    ) == Some(true)
    {
        return Category::new(ClipboardType::Image);
    }
    if regex_test(
        r"^(https?://|www\.)[^\s/$.?#].[^\s]*$",
        "i",
        crate::trim_js(content),
    ) == Some(true)
    {
        return Category::new(ClipboardType::Link);
    }
    let language = detect_language(content);
    if language != "text" {
        let mut category = Category::new(ClipboardType::Code);
        category.language = Some(language.into());
        category
    } else {
        Category::new(ClipboardType::Text)
    }
}
pub const CODE_LANGUAGES: &[&str] = &[
    "javascript",
    "typescript",
    "python",
    "go",
    "rust",
    "java",
    "c/c++",
    "sql",
    "json",
    "text",
];
const LANGUAGES: &[(&str, &[&str], &str)] = &[
    (
        "javascript",
        &[
            r"const\s+\w+\s*=",
            r"let\s+\w+\s*=",
            r"function\s+\w+\s*\(",
            r"=>",
            r"console\.log\(",
            r"import\s+.*\s+from",
        ],
        "",
    ),
    (
        "typescript",
        &[
            r"interface\s+\w+",
            r"type\s+\w+\s*=",
            r":\s*(string|number|boolean|any|void)",
            r"as\s+\w+",
            r"readonly\s+",
        ],
        "",
    ),
    (
        "python",
        &[
            r"def\s+\w+\s*\(.*\):",
            r"import\s+\w+",
            r"from\s+\w+\s+import",
            r"print\(.*\)",
            r#"if\s+__name__\s*==\s*['\"]__main__['\"]:"#,
            r"class\s+\w+:",
        ],
        "",
    ),
    (
        "go",
        &[
            r"func\s+\w+\s*\(.*\)",
            r"package\s+\w+",
            r"import\s+\(.*\)",
            r"chan\s+\w+",
            r"go\s+func",
        ],
        "",
    ),
    (
        "rust",
        &[
            r"fn\s+\w+\s*\(.*\)",
            r"let\s+mut\s+",
            r"match\s+\w+\s*{",
            r"pub\s+struct",
            r"use\s+std::",
        ],
        "",
    ),
    (
        "java",
        &[
            r"public\s+class\s+\w+",
            r"System\.out\.println",
            r"public\s+static\s+void\s+main",
            r"@Override",
        ],
        "",
    ),
    (
        "c/c++",
        &[
            r"#include\s+<.*>",
            r"int\s+main\s*\(.*\)",
            r"std::cout",
            r"using\s+namespace\s+std;",
        ],
        "",
    ),
    (
        "sql",
        &[
            r"SELECT\s+.*\s+FROM",
            r"INSERT\s+INTO",
            r"UPDATE\s+.*\s+SET",
            r"DELETE\s+FROM",
            r"CREATE\s+TABLE",
            r"JOIN\s+\w+\s+ON",
        ],
        "i",
    ),
    (
        "json",
        &[r#"^\s*{\s*"\w+"\s*:"#, r#"^\s*\[\s*{\s*"\w+"\s*:"#],
        "",
    ),
];
pub fn detect_language(content: &str) -> &'static str {
    let snippet = slice_utf16(content, 2000);
    let code_markers = snippet.chars().filter(|c| "{};".contains(*c)).count();
    if crate::string_len(&snippet) < 10 && code_markers == 0 {
        return "text";
    }
    let mut best = "text";
    let mut max = 0;
    for (name, patterns, flags) in LANGUAGES {
        let score = patterns
            .iter()
            .filter(|p| regex_test(p, flags, &snippet) == Some(true))
            .count();
        if score > max {
            max = score;
            best = name;
        }
    }
    best
}

/// Network-free color-category predicate; channel normalization belongs to presentation.
pub fn is_color(content: &str) -> bool {
    if crate::string_len(content) > 64 {
        return false;
    }
    let value = crate::trim_js(content).to_ascii_lowercase();
    if let Some(hex) = value.strip_prefix('#') {
        return [3, 4, 6, 8].contains(&hex.len()) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    let Some((kind, body)) = value.split_once('(') else {
        return false;
    };
    if !["rgb", "rgba", "hsl", "hsla"].contains(&kind) {
        return false;
    }
    let Some(body) = body.strip_suffix(')').filter(|s| !s.contains(['(', ')'])) else {
        return false;
    };
    let body = crate::trim_js(body);
    let comma = body.contains(',');
    if comma && body.contains('/') {
        return false;
    }
    let parts: Vec<_> = body
        .split(if comma { ',' } else { '/' })
        .map(crate::trim_js)
        .collect();
    if (comma && !(3..=4).contains(&parts.len())) || (!comma && parts.len() > 2) {
        return false;
    }
    let channels: Vec<_> = if comma {
        parts[..3].to_vec()
    } else {
        parts[0].split(|c:char| matches!(c,'\u{0009}'..='\u{000D}'|'\u{0020}'|'\u{00A0}'|'\u{1680}'|'\u{2000}'..='\u{200A}'|'\u{2028}'|'\u{2029}'|'\u{202F}'|'\u{205F}'|'\u{3000}'|'\u{FEFF}')).filter(|s|!s.is_empty()).collect()
    };
    if channels.len() != 3 {
        return false;
    }
    let hsl = kind.starts_with("hsl");
    let percentages: Vec<_> = channels.iter().map(|s| s.ends_with('%')).collect();
    if if hsl {
        percentages[0] || !percentages[1] || !percentages[2]
    } else {
        percentages.iter().any(|p| *p) && !percentages.iter().all(|p| *p)
    } {
        return false;
    }
    for (i, token) in channels.iter().enumerate() {
        if regex_test(r"^(?:\d+(?:\.\d+)?|\.\d+)(%)?$", "", token) != Some(true) {
            return false;
        }
        let n = token
            .trim_end_matches('%')
            .parse::<f64>()
            .unwrap_or(f64::NAN);
        let max = if hsl {
            if i == 0 { 360.0 } else { 100.0 }
        } else if percentages[i] {
            100.0
        } else {
            255.0
        };
        if !n.is_finite() || n > max {
            return false;
        }
    }
    let alpha = if comma { parts.get(3) } else { parts.get(1) };
    if let Some(token) = alpha {
        if regex_test(r"^(?:\d+(?:\.\d+)?|\.\d+)(%)?$", "", token) != Some(true) {
            return false;
        }
        let n = token
            .trim_end_matches('%')
            .parse::<f64>()
            .unwrap_or(f64::NAN)
            / if token.ends_with('%') { 100.0 } else { 1.0 };
        if !n.is_finite() || n > 1.0 {
            return false;
        }
    }
    true
}
