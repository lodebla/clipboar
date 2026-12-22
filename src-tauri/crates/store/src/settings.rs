//! Surface-local settings are deliberately outside the synced profile generations.
use crate::atomic::{read_json, write_atomic_json};
use desktop_contracts::{DesktopResult, DesktopSurfaceSettings};
use indexmap::IndexMap;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

/// The native shortcut adapter registers the candidate first; a failed disk
/// publication reapplies the prior bindings, keeping the durable file authoritative.
pub trait ShortcutGate: Send + Sync {
    fn apply(&self, shortcuts: &IndexMap<String, String>) -> DesktopResult<()>;
}
pub struct DesktopSettingsStore {
    file: PathBuf,
    queue: tokio::sync::Mutex<()>,
    gate: Option<Arc<dyn ShortcutGate>>,
}
impl DesktopSettingsStore {
    pub fn new(user_data_root: &Path) -> Self {
        Self {
            file: user_data_root.join("settings/desktop.json"),
            queue: tokio::sync::Mutex::new(()),
            gate: None,
        }
    }
    pub fn with_shortcut_gate(mut self, gate: Arc<dyn ShortcutGate>) -> Self {
        self.gate = Some(gate);
        self
    }
    pub fn path(&self) -> &Path {
        &self.file
    }
    pub async fn get(&self) -> DesktopResult<DesktopSurfaceSettings> {
        Ok(DesktopSurfaceSettings::default().merge(&read_json(&self.file).unwrap_or(Value::Null)))
    }
    pub async fn update(&self, patch: Value) -> DesktopResult<DesktopSurfaceSettings> {
        let _queue = self.queue.lock().await;
        let current = self.get().await?;
        let mut merged = serde_json::to_value(&current)?;
        if let Some(patch) = patch.as_object() {
            for (field, value) in patch {
                if field == "shortcuts" && value.is_object() {
                    if let (Some(next), Some(old)) = (
                        value.as_object(),
                        merged.get_mut("shortcuts").and_then(Value::as_object_mut),
                    ) {
                        for (key, value) in next {
                            old.insert(key.clone(), value.clone());
                        }
                    }
                } else {
                    merged
                        .as_object_mut()
                        .expect("settings object")
                        .insert(field.clone(), value.clone());
                }
            }
        }
        let next = DesktopSurfaceSettings::default().merge(&merged);
        self.persist(next, &current)
    }
    pub async fn reset(&self) -> DesktopResult<DesktopSurfaceSettings> {
        let _queue = self.queue.lock().await;
        let current = self.get().await?;
        self.persist(DesktopSurfaceSettings::default(), &current)
    }
    fn persist(
        &self,
        next: DesktopSurfaceSettings,
        current: &DesktopSurfaceSettings,
    ) -> DesktopResult<DesktopSurfaceSettings> {
        let shortcuts_changed = next.shortcuts != current.shortcuts;
        if shortcuts_changed && let Some(gate) = &self.gate {
            gate.apply(&next.shortcuts)?;
        }
        if let Err(error) = write_atomic_json(&self.file, &serde_json::to_value(&next)?) {
            if shortcuts_changed && let Some(gate) = &self.gate {
                let _ = gate.apply(&current.shortcuts);
            }
            return Err(error);
        }
        Ok(next)
    }
}
