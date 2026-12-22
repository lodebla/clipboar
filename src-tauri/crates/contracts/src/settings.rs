use crate::{string_len, trim_js};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CategoryRule {
    pub id: String,
    pub name: String,
    pub regex: String,
    pub flags: String,
    pub target_category: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_category_name: Option<String>,
    pub exclusive: bool,
}
impl CategoryRule {
    pub fn parse(value: &Value) -> Option<Self> {
        if value
            .get("customCategoryName")
            .is_some_and(|v| !v.is_string())
        {
            return None;
        }
        let rule = Self::deserialize(value).ok()?;
        if trim_js(&rule.id).is_empty()
            || trim_js(&rule.name).is_empty()
            || rule.regex.is_empty()
            || !rule.flags.chars().all(|c| "dgimsuy".contains(c))
            || !["text", "image", "link", "code", "custom"].contains(&rule.target_category.as_str())
            || (rule.target_category == "custom"
                && rule
                    .custom_category_name
                    .as_deref()
                    .is_none_or(|s| trim_js(s).is_empty()))
            || !crate::validation::regex_valid(&rule.regex, &rule.flags)
        {
            return None;
        }
        Some(rule)
    }
    pub fn category_name(&self) -> &str {
        if self.target_category == "custom"
            && let Some(name) = &self.custom_category_name
            && !trim_js(name).is_empty()
        {
            return trim_js(name);
        }
        trim_js(&self.name)
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedSettings {
    pub history_limit: f64,
    pub retention_days: f64,
    pub tooltip_density: String,
    pub theme_name: String,
    pub category_rules: Vec<CategoryRule>,
    pub armory_mode: String,
    pub armory_history_limit: f64,
    pub armory_size: String,
    pub date_format: String,
    pub show_absolute_date_in_detail: bool,
    pub link_previews: bool,
    pub ocr_enabled: bool,
    pub color_category: bool,
    pub multi_paste_separator: String,
}
impl Default for SharedSettings {
    fn default() -> Self {
        Self {
            history_limit: 0.0,
            retention_days: 30.0,
            tooltip_density: "compact".into(),
            theme_name: "midnight".into(),
            category_rules: vec![],
            armory_mode: "chronological".into(),
            armory_history_limit: 20.0,
            armory_size: "standard".into(),
            date_format: "relative".into(),
            show_absolute_date_in_detail: true,
            link_previews: false,
            ocr_enabled: true,
            color_category: false,
            multi_paste_separator: "newline".into(),
        }
    }
}
impl SharedSettings {
    pub fn merge(&self, patch: &Value) -> Self {
        let mut next = self.clone();
        let Some(map) = patch.as_object() else {
            return next;
        };
        for (key, value) in map {
            match key.as_str() {
                "historyLimit" => {
                    if let Some(n) = nonnegative(value) {
                        next.history_limit = n.trunc();
                    }
                }
                "retentionDays" => {
                    if let Some(n) = nonnegative(value) {
                        next.retention_days = n.trunc();
                    }
                }
                "tooltipDensity" => set_enum(
                    &mut next.tooltip_density,
                    value,
                    &["compact", "detailed", "cards"],
                ),
                "themeName" => set_enum(
                    &mut next.theme_name,
                    value,
                    &["midnight", "light", "nord", "cyberpunk", "noir", "phosphor"],
                ),
                "categoryRules" => {
                    if let Some(rules) = value.as_array().and_then(|a| {
                        a.iter()
                            .map(CategoryRule::parse)
                            .collect::<Option<Vec<_>>>()
                    }) {
                        next.category_rules = rules;
                    }
                }
                "armoryMode" => set_enum(
                    &mut next.armory_mode,
                    value,
                    &["chronological", "assigned", "mixed"],
                ),
                "armoryHistoryLimit" => {
                    if let Some(n) = value.as_f64().filter(|n| n.is_finite()) {
                        next.armory_history_limit = n.trunc().clamp(1.0, 20.0);
                    }
                }
                "armorySize" => set_enum(&mut next.armory_size, value, &["standard", "large"]),
                "dateFormat" => set_enum(&mut next.date_format, value, &["relative", "absolute"]),
                "showAbsoluteDateInDetail" => {
                    if let Some(v) = value.as_bool() {
                        next.show_absolute_date_in_detail = v;
                    }
                }
                "linkPreviews" => {
                    if let Some(v) = value.as_bool() {
                        next.link_previews = v;
                    }
                }
                "ocrEnabled" => {
                    if let Some(v) = value.as_bool() {
                        next.ocr_enabled = v;
                    }
                }
                "colorCategory" => {
                    if let Some(v) = value.as_bool() {
                        next.color_category = v;
                    }
                }
                "multiPasteSeparator" => set_enum(
                    &mut next.multi_paste_separator,
                    value,
                    &["newline", "space", "none"],
                ),
                _ => {}
            }
        }
        next
    }
}
pub type SharedSettingsPatch = Value;
fn set_enum(target: &mut String, value: &Value, choices: &[&str]) {
    if let Some(v) = value.as_str().filter(|v| choices.contains(v)) {
        *target = v.to_owned();
    }
}
fn nonnegative(value: &Value) -> Option<f64> {
    value.as_f64().filter(|n| n.is_finite() && *n >= 0.0)
}
pub fn normalize_sync_settings_patch(value: &Value) -> Option<Value> {
    let mut map = value.as_object()?.clone();
    if let Some(legacy) = map.shift_remove("historyViewDensity") {
        map.entry("tooltipDensity").or_insert(legacy);
    }
    Some(Value::Object(map))
}
pub fn valid_sync_settings_patch(base: &SharedSettings, value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    if map.is_empty() {
        return false;
    }
    let merged = serde_json::to_value(base.merge(value)).expect("serializable settings");
    map.iter().all(|(key, value)| {
        merged
            .get(key)
            .is_some_and(|normalized| crate::equal_json(normalized, value))
    })
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopRectangle {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}
impl DesktopRectangle {
    pub fn valid(&self) -> bool {
        [self.x, self.y, self.width, self.height]
            .iter()
            .all(|n| n.is_finite())
            && self.width > 0.0
            && self.height > 0.0
    }
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSurfaceSettings {
    pub launch_at_login: bool,
    pub watcher_paused: bool,
    pub auto_paste_enabled: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub contextual_ranking: bool,
    pub paste_delay_ms: f64,
    pub armory_retain_confirmed_item_in_clipboard: bool,
    pub tooltip_placement: String,
    pub armory_placement: String,
    pub tooltip_pinned: bool,
    pub tooltip_bounds_by_display: IndexMap<String, DesktopRectangle>,
    pub ignored_apps: Vec<String>,
    pub shortcuts: IndexMap<String, String>,
}
impl Default for DesktopSurfaceSettings {
    fn default() -> Self {
        let mut shortcuts = IndexMap::from([
            ("toggleTooltip".into(), "CommandOrControl+Shift+V".into()),
            ("toggleArmory".into(), "CommandOrControl+Shift+K".into()),
            ("pauseWatcher".into(), "CommandOrControl+Shift+P".into()),
        ]);
        for n in 1..=9 {
            shortcuts.insert(format!("pasteItem{n}"), format!("Control+Alt+{n}"));
        }
        Self {
            launch_at_login: true,
            watcher_paused: false,
            auto_paste_enabled: true,
            contextual_ranking: false,
            paste_delay_ms: 100.0,
            armory_retain_confirmed_item_in_clipboard: true,
            tooltip_placement: "active-monitor-center".into(),
            armory_placement: "bottom-center".into(),
            tooltip_pinned: false,
            tooltip_bounds_by_display: IndexMap::new(),
            ignored_apps: vec![],
            shortcuts,
        }
    }
}
impl DesktopSurfaceSettings {
    pub fn merge(&self, patch: &Value) -> Self {
        let mut output = serde_json::to_value(self).expect("serializable settings");
        let Some(map) = patch.as_object() else {
            return self.clone();
        };
        for key in [
            "launchAtLogin",
            "watcherPaused",
            "autoPasteEnabled",
            "contextualRanking",
            "armoryRetainConfirmedItemInClipboard",
            "tooltipPinned",
        ] {
            if let Some(v) = map.get(key).filter(|v| v.is_boolean()) {
                output[key] = v.clone();
            }
        }
        if let Some(n) = map.get("pasteDelayMs").and_then(nonnegative) {
            output["pasteDelayMs"] = json!(n.trunc());
        }
        for (key, choices) in [
            (
                "tooltipPlacement",
                &["active-monitor-center", "near-caret", "last-position"][..],
            ),
            (
                "armoryPlacement",
                &["bottom-center", "near-caret", "screen-center"][..],
            ),
        ] {
            if let Some(v) = map
                .get(key)
                .and_then(Value::as_str)
                .filter(|s| choices.contains(s))
            {
                output[key] = json!(v);
            }
        }
        if let Some(bounds) = map.get("tooltipBoundsByDisplay").and_then(Value::as_object) {
            output["tooltipBoundsByDisplay"] = json!({});
            for (id, value) in bounds {
                if trim_js(id).is_empty() {
                    continue;
                }
                if let Ok(rectangle) = DesktopRectangle::deserialize(value)
                    && rectangle.valid()
                {
                    output["tooltipBoundsByDisplay"][id] = json!(rectangle);
                }
            }
        }
        if let Some(apps) = map
            .get("ignoredApps")
            .and_then(Value::as_array)
            .filter(|a| {
                a.len() <= 100
                    && a.iter().all(|v| {
                        v.as_str().is_some_and(|s| {
                            !trim_js(s).is_empty() && string_len(s) <= 4096 && !s.contains('\0')
                        })
                    })
            })
        {
            let mut normalized = Vec::new();
            for app in apps {
                let app = normalize_executable(app.as_str().expect("checked"));
                if !normalized.contains(&app) {
                    normalized.push(app);
                }
            }
            output["ignoredApps"] = json!(normalized);
        }
        if let Some(shortcuts) = map.get("shortcuts").and_then(Value::as_object) {
            for key in self.shortcuts.keys() {
                if let Some(v) = shortcuts
                    .get(key)
                    .and_then(Value::as_str)
                    .filter(|s| !trim_js(s).is_empty())
                {
                    output["shortcuts"][key] = json!(v);
                }
            }
        }
        serde_json::from_value(output).expect("normalized settings")
    }
}
pub fn normalize_executable(value: &str) -> String {
    let mut output = crate::lowercase(trim_js(value));
    let mut start = 0;
    while let Some(relative) = output[start..].find('\\') {
        let index = start + relative;
        output.replace_range(index..index + 1, "/");
        start = index + 1;
    }
    output
}
pub fn normalize_file_format(value: &str) -> String {
    let trimmed = trim_js(value);
    crate::lowercase(trimmed.strip_prefix('.').unwrap_or(trimmed))
}
