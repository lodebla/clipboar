//! The `settings` section.
//!
//! The application's own settings merges silently drop unknown keys and invalid
//! values. A seeded profile must contain exactly what the spec says, so both
//! sections are validated strictly: a patch is accepted only when the application's
//! merge keeps every value as written (apart from the documented normalization of
//! `ignoredApps`).
//!
//! * `shared` keys are the synced settings (`themeName`, `historyLimit`, ...). They are
//!   committed to the history as one settings operation.
//! * `desktop` keys are the per-device settings (`shortcuts`, `tooltipPlacement`, ...).
//!   They are written to `<userData>/settings/desktop.json`.
use desktop_contracts::{
    DesktopSurfaceSettings, SharedSettings, equal_json, normalize_executable,
    valid_sync_settings_patch,
};
use serde_json::{Map, Value};

fn object(patch: &Value) -> Result<&Map<String, Value>, String> {
    patch.as_object().ok_or_else(|| "must be an object".to_owned())
}

/// Validates a `settings.shared` patch key by key.
pub fn validate_shared(patch: &Value) -> Result<(), String> {
    let base = SharedSettings::default();
    for (key, value) in object(patch)? {
        let mut single = Map::new();
        single.insert(key.clone(), value.clone());
        if !valid_sync_settings_patch(&base, &Value::Object(single)) {
            return Err(format!(
                "`{key}` is unknown or has a value the application would ignore or change"
            ));
        }
    }
    Ok(())
}

fn normalized_apps(value: &Value) -> Option<Value> {
    let mut apps: Vec<String> = Vec::new();
    for app in value.as_array()? {
        let app = normalize_executable(app.as_str()?);
        if !apps.contains(&app) {
            apps.push(app);
        }
    }
    Some(Value::from(apps))
}

fn shortcuts_kept(merged: &Value, patch: &Value) -> Result<bool, String> {
    let mut kept = true;
    for (name, accelerator) in object(patch)? {
        let current = merged
            .get(name)
            .ok_or_else(|| format!("unknown shortcut `{name}`"))?;
        kept &= equal_json(current, accelerator);
    }
    Ok(kept)
}

/// Validates a `settings.desktop` patch.
pub fn validate_desktop(patch: &Value) -> Result<(), String> {
    let map = object(patch)?;
    let merged = serde_json::to_value(DesktopSurfaceSettings::default().merge(patch))
        .map_err(|error| error.to_string())?;
    for (key, value) in map {
        let current = merged
            .get(key)
            .ok_or_else(|| format!("unknown setting `{key}`"))?;
        let kept = match key.as_str() {
            "ignoredApps" => {
                normalized_apps(value).is_some_and(|expected| equal_json(current, &expected))
            }
            "shortcuts" => shortcuts_kept(current, value)
                .map_err(|error| format!("shortcuts: {error}"))?,
            _ => equal_json(current, value),
        };
        if !kept {
            return Err(format!(
                "`{key}` has a value the application would ignore or change"
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn shared_patches_must_survive_the_applications_merge() {
        validate_shared(&json!({"themeName": "nord", "historyLimit": 50, "linkPreviews": false}))
            .unwrap();
        for (patch, expected) in [
            (json!({"themeName": "pink"}), "`themeName`"),
            (json!({"historyLimit": 1.5}), "`historyLimit`"),
            (json!({"historyLimit": -1}), "`historyLimit`"),
            (json!({"unknownSetting": true}), "`unknownSetting`"),
            (json!(["themeName"]), "must be an object"),
        ] {
            let error = validate_shared(&patch).unwrap_err();
            assert!(error.contains(expected), "{patch}: {error}");
        }
    }

    #[test]
    fn desktop_patches_must_survive_the_applications_merge() {
        validate_desktop(&json!({
            "tooltipPlacement": "near-caret",
            "pasteDelayMs": 120,
            "launchAtLogin": true,
            "shortcuts": {"toggleTooltip": "Ctrl+Alt+K"},
            "ignoredApps": ["C:\\Tools\\App.EXE", "c:\\tools\\app.exe"],
        }))
        .unwrap();
        for (patch, expected) in [
            (json!({"tooltipPlacement": "bottom"}), "`tooltipPlacement`"),
            (json!({"pasteDelayMs": 1.5}), "`pasteDelayMs`"),
            (json!({"launchAtLogin": "yes"}), "`launchAtLogin`"),
            (json!({"ignoredApps": ["  "]}), "`ignoredApps`"),
            (json!({"ignoredApps": "app.exe"}), "`ignoredApps`"),
            (json!({"shortcuts": {"toggleTooltip": " "}}), "`shortcuts`"),
            (json!({"shortcuts": {"nothing": "Ctrl+Q"}}), "unknown shortcut `nothing`"),
            (json!({"startMinimized": true}), "unknown setting `startMinimized`"),
            (json!(null), "must be an object"),
        ] {
            let error = validate_desktop(&patch).unwrap_err();
            assert!(error.contains(expected), "{patch}: {error}");
        }
    }
}
