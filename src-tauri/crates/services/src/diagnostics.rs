//! Desktop diagnostics never carry clipboard content, previews, passphrases,
//! keys, source domains, or decrypted bodies: every record passes an allowlist
//! redactor, so newly added sensitive fields are dropped by default instead of
//! leaking. Port of `src-electron/diagnostics/diagnostics-service.ts`.
use async_trait::async_trait;
use clipboard_manager_host::json;
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

/// The only keys that may appear in diagnostics, at any depth.
const ALLOWED_KEYS: &[&str] = &[
    "code",
    "diagnosticCode",
    "operationId",
    "status",
    "adapter",
    "at",
    "timestamp",
    "count",
    "version",
    "platform",
    "arch",
    "mode",
    "locked",
    "keyVersion",
    "watcherPaused",
    "running",
    "sourceAppLookups",
    "ok",
    "timeout",
    "failed",
    "no-owner",
    "lastCaptureAt",
    "lastErrorCode",
    "cadenceMs",
    "surface",
    "durationMs",
    "visible",
    "action",
    "accelerator",
    "applied",
    "conflicts",
    "sync",
    "watcher",
    "crypto",
    "shortcuts",
    "paste",
    "events",
    "launchAtLogin",
    "autoPasteEnabled",
    "pasteDelayMs",
    "tooltipPlacement",
    "armoryPlacement",
    "copied",
    "injected",
    "generatedAt",
];

const MAX_STRING: usize = 200;
const MAX_EVENTS: usize = 200;

/// First `MAX_STRING` UTF-16 units of a model string (`String.prototype.slice(0, 200)`).
fn truncate(value: &str) -> String {
    if desktop_contracts::string_len(value) <= MAX_STRING {
        return value.to_owned();
    }
    let mut output = String::new();
    for unit in char::decode_utf16(json::utf16(value).take(MAX_STRING)) {
        match unit {
            Ok(c) => {
                output.push(c);
                if c == '\u{FDD0}' {
                    output.push(c);
                }
            }
            Err(error) => {
                use std::fmt::Write;
                write!(output, "\u{FDD0}{:04x}", error.unpaired_surrogate()).expect("String write");
            }
        }
    }
    output
}

fn redact_value(value: &Value) -> Option<Value> {
    match value {
        Value::Null => Some(Value::Null),
        Value::String(text) => Some(Value::String(truncate(text))),
        Value::Number(number) => Some(if number.as_f64().is_some_and(f64::is_finite) {
            Value::Number(number.clone())
        } else {
            Value::Null
        }),
        Value::Bool(flag) => Some(Value::Bool(*flag)),
        Value::Array(entries) => Some(Value::Array(entries.iter().filter_map(redact_value).collect())),
        Value::Object(record) => Some(Value::Object(redact_diagnostic(record))),
    }
}

/// Keeps only allowlisted keys, at any depth, with bounded strings.
pub fn redact_diagnostic(record: &Map<String, Value>) -> Map<String, Value> {
    let mut redacted = Map::new();
    for (key, value) in record {
        if !ALLOWED_KEYS.contains(&key.as_str()) {
            continue;
        }
        if let Some(safe) = redact_value(value) {
            redacted.insert(key.clone(), safe);
        }
    }
    redacted
}

/// Live state the snapshot reads. A failing source is reported as `null`.
#[async_trait]
pub trait DiagnosticsSources: Send + Sync {
    async fn watcher(&self) -> Result<Value, String>;
    async fn crypto(&self) -> Result<Value, String>;
    async fn sync(&self) -> Result<String, String>;
    async fn shortcuts(&self) -> Result<Value, String>;
    async fn settings(&self) -> Result<Value, String>;
}

pub struct DiagnosticsService {
    version: String,
    platform: String,
    arch: String,
    now: Arc<dyn Fn() -> f64 + Send + Sync>,
    sources: Mutex<Option<Arc<dyn DiagnosticsSources>>>,
    events: Mutex<VecDeque<Map<String, Value>>>,
}

impl DiagnosticsService {
    pub fn new(
        version: impl Into<String>,
        platform: impl Into<String>,
        arch: impl Into<String>,
        now: Arc<dyn Fn() -> f64 + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            version: version.into(),
            platform: platform.into(),
            arch: arch.into(),
            now,
            sources: Mutex::new(None),
            events: Mutex::new(VecDeque::new()),
        })
    }

    /// Installs the state sources once the runtime components exist.
    pub fn set_sources(&self, sources: Arc<dyn DiagnosticsSources>) {
        *self.sources.lock().expect("diagnostics sources lock") = Some(sources);
    }

    /// Records one redacted event in a bounded ring buffer.
    pub fn record(&self, event: Value) {
        let mut record = Map::new();
        record.insert("at".into(), Value::from((self.now)()));
        if let Value::Object(fields) = event {
            for (key, value) in fields {
                record.insert(key, value);
            }
        }
        let mut events = self.events.lock().expect("diagnostics events lock");
        events.push_back(redact_diagnostic(&record));
        while events.len() > MAX_EVENTS {
            events.pop_front();
        }
    }

    pub async fn snapshot(&self) -> Value {
        let sources = self.sources.lock().expect("diagnostics sources lock").clone();
        let (watcher, crypto, sync, shortcuts, settings) = match &sources {
            Some(sources) => tokio::join!(
                sources.watcher(),
                sources.crypto(),
                sources.sync(),
                sources.shortcuts(),
                sources.settings(),
            ),
            None => (
                Err(String::new()),
                Err(String::new()),
                Err(String::new()),
                Err(String::new()),
                Err(String::new()),
            ),
        };
        let mut record = Map::new();
        record.insert("generatedAt".into(), Value::from((self.now)()));
        record.insert("version".into(), Value::String(self.version.clone()));
        record.insert("platform".into(), Value::String(self.platform.clone()));
        record.insert("arch".into(), Value::String(self.arch.clone()));
        record.insert("watcher".into(), watcher.unwrap_or(Value::Null));
        record.insert("crypto".into(), crypto.unwrap_or(Value::Null));
        record.insert("sync".into(), sync.map(Value::String).unwrap_or(Value::Null));
        record.insert("shortcuts".into(), shortcuts.unwrap_or(Value::Null));
        if let Ok(Value::Object(fields)) = settings {
            for (key, value) in fields {
                record.insert(key, value);
            }
        }
        let events: Vec<Value> = self
            .events
            .lock()
            .expect("diagnostics events lock")
            .iter()
            .cloned()
            .map(Value::Object)
            .collect();
        record.insert("events".into(), Value::Array(events));
        Value::Object(redact_diagnostic(&record))
    }

    /// Redacted JSON for the Settings export (two-space indented like `JSON.stringify(x, null, 2)`).
    pub async fn export(&self) -> String {
        let snapshot = self.snapshot().await;
        String::from_utf8(json::pretty_bytes(&snapshot)).expect("the JSON writer emits UTF-8")
    }
}
