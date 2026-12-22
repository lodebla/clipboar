use async_trait::async_trait;
use desktop_services::diagnostics::{DiagnosticsService, DiagnosticsSources};
use serde_json::{Value, json};
use std::sync::Arc;

struct LifecycleSources {
    secret: String,
    preview: String,
    passphrase: String,
    recovery_key: String,
    master_key: String,
    failed: bool,
}

#[async_trait]
impl DiagnosticsSources for LifecycleSources {
    async fn watcher(&self) -> Result<Value, String> {
        if self.failed {
            Err(self.secret.clone())
        } else {
            Ok(json!({"running": true, "content": self.secret, "preview": self.preview}))
        }
    }

    async fn crypto(&self) -> Result<Value, String> {
        if self.failed {
            Err(self.passphrase.clone())
        } else {
            Ok(json!({
                "mode": "encrypted",
                "passphrase": self.passphrase,
                "recoveryKey": self.recovery_key,
                "masterKey": self.master_key
            }))
        }
    }

    async fn sync(&self) -> Result<String, String> {
        if self.failed {
            Err(self.master_key.clone())
        } else {
            Ok("offline".into())
        }
    }

    async fn shortcuts(&self) -> Result<Value, String> {
        if self.failed {
            Err(self.recovery_key.clone())
        } else {
            Ok(json!({"content": self.secret, "shortcutLabel": self.preview}))
        }
    }

    async fn settings(&self) -> Result<Value, String> {
        if self.failed {
            Err(self.preview.clone())
        } else {
            Ok(json!({"launchAtLogin": true, "clipboardContent": self.secret}))
        }
    }
}

fn assert_no_secret_text(export: &str, secrets: &[String]) {
    for secret in secrets {
        assert!(!export.contains(secret), "diagnostics exported a private sentinel");
        let quoted = serde_json::to_string(secret).unwrap();
        let escaped = &quoted[1..quoted.len() - 1];
        assert!(!export.contains(escaped), "diagnostics exported an escaped private sentinel");
    }
}

#[tokio::test]
async fn security_diagnostics_never_export_secrets_during_success_or_failure() {
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let secret = format!("clipboard-{nonce}");
    let preview = format!("preview-\"{nonce}\nprivate-ending");
    let passphrase = format!("passphrase-{nonce}");
    let recovery_key = format!("recovery-{nonce}");
    let master_key = format!("master-key-{nonce}");
    let secrets = [
        secret.clone(), preview.clone(), passphrase.clone(), recovery_key.clone(), master_key.clone(),
    ];
    let diagnostics = DiagnosticsService::new("test", "linux", "x64", Arc::new(|| 1234.0));

    diagnostics.set_sources(Arc::new(LifecycleSources {
        secret: secret.clone(),
        preview: preview.clone(),
        passphrase: passphrase.clone(),
        recovery_key: recovery_key.clone(),
        master_key: master_key.clone(),
        failed: false,
    }));
    diagnostics.record(json!({
        "code": "CAPTURE_OK",
        "content": secret,
        "preview": preview,
        "passphrase": passphrase,
        "recoveryKey": recovery_key,
        "decryptedBody": master_key
    }));
    let successful_export = diagnostics.export().await;
    assert_no_secret_text(&successful_export, &secrets);
    let successful: Value = serde_json::from_str(&successful_export).unwrap();
    assert_eq!(successful["watcher"]["running"], true);
    assert_eq!(successful["crypto"]["mode"], "encrypted");
    assert_eq!(successful["events"][0]["code"], "CAPTURE_OK");

    diagnostics.set_sources(Arc::new(LifecycleSources {
        secret: secrets[0].clone(),
        preview: secrets[1].clone(),
        passphrase: secrets[2].clone(),
        recovery_key: secrets[3].clone(),
        master_key: secrets[4].clone(),
        failed: true,
    }));
    diagnostics.record(json!({
        "code": "CAPTURE_FAILED",
        "content": &secrets[0],
        "passphrase": &secrets[2],
        "recoveryKey": &secrets[3],
        "errorMessage": &secrets[4]
    }));
    let failure_export = diagnostics.export().await;
    assert_no_secret_text(&failure_export, &secrets);
    let failed: Value = serde_json::from_str(&failure_export).unwrap();
    assert_eq!(failed["watcher"], Value::Null);
    assert_eq!(failed["crypto"], Value::Null);
    assert_eq!(failed["sync"], Value::Null);
    assert_eq!(failed["events"][1]["code"], "CAPTURE_FAILED");
}
