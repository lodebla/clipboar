use desktop_contracts::{SourceApp, validation::valid_source_app};
use serde_json::Value;
use std::time::Duration;

#[derive(Clone, Debug, Default, PartialEq)]
pub enum CaptureSource {
    App(SourceApp),
    OwnProcess,
    #[default]
    NoOwner,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceOutcome {
    Ok,
    Timeout,
    Failed,
    NoOwner,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedSource {
    pub app: Option<SourceApp>,
    pub ignored: bool,
    pub outcome: SourceOutcome,
}

pub fn normalize_executable(value: &str) -> String {
    desktop_contracts::lowercase(&desktop_contracts::trim_js(value).replace('\\', "/"))
}

pub fn parse_source(value: &Value) -> Result<CaptureSource, SourceOutcome> {
    if value.is_null() {
        return Ok(CaptureSource::NoOwner);
    }
    if value.get("ownProcess").and_then(Value::as_bool) == Some(true) {
        return Ok(CaptureSource::OwnProcess);
    }
    let mut model = value.clone();
    if let Some(fields) = model.as_object_mut() {
        for name in ["name", "executable", "windowTitle"] {
            if let Some(Value::String(value)) = fields.get_mut(name)
                && value.contains('\u{fdd0}')
            {
                *value = desktop_contracts::native_string(value);
            }
        }
    }
    if !valid_source_app(&model) {
        return Err(SourceOutcome::Failed);
    }
    let source: SourceApp = serde_json::from_value(model).map_err(|_| SourceOutcome::Failed)?;
    if !std::path::Path::new(&source.executable).is_absolute()
        && !super::files::is_windows_absolute(&source.executable)
    {
        return Err(SourceOutcome::Failed);
    }
    Ok(CaptureSource::App(source))
}

pub fn classify_source(
    source: Result<CaptureSource, SourceOutcome>,
    ignored_apps: &[String],
) -> ResolvedSource {
    match source {
        Ok(CaptureSource::App(app)) => {
            let executable = normalize_executable(&app.executable);
            let ignored = ignored_apps
                .iter()
                .any(|candidate| normalize_executable(candidate) == executable);
            ResolvedSource {
                app: Some(app),
                ignored,
                outcome: SourceOutcome::Ok,
            }
        }
        Ok(CaptureSource::OwnProcess) => ResolvedSource {
            app: None,
            ignored: true,
            outcome: SourceOutcome::NoOwner,
        },
        Ok(CaptureSource::NoOwner) => ResolvedSource {
            app: None,
            ignored: false,
            outcome: SourceOutcome::NoOwner,
        },
        Err(outcome) => ResolvedSource {
            app: None,
            ignored: false,
            outcome,
        },
    }
}

pub async fn resolve_capture_source<F>(
    query: F,
    ignored_apps: &[String],
    timeout: Duration,
) -> ResolvedSource
where
    F: Future<Output = Result<Value, ()>>,
{
    let result = match tokio::time::timeout(timeout, query).await {
        Ok(Ok(value)) => parse_source(&value),
        Ok(Err(())) => Err(SourceOutcome::Failed),
        Err(_) => Err(SourceOutcome::Timeout),
    };
    classify_source(result, ignored_apps)
}
