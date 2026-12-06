use desktop_contracts::{
    ClipboardType, DesktopError, DesktopResult, HistoryCommand,
    ports::{Clock, CryptoEntropy, HistoryStore, IdSource, KeyStore},
    sync::{RevisionVector, SyncOperation, SyncOperationKind},
};
use desktop_crypto::{
    OsEntropy, ProfileCrypto, UnlockSecret, encode_base64_url,
    handoff::KeySessionRequest,
};
use desktop_e2e_tools::keystore::MemoryKeyStore;
use desktop_platform::images::DesktopThumbnailGenerator;
use desktop_store::{FileHistoryStore, StoreOptions, ThumbnailOptions};
use desktop_sync::{PairingOptions, PairingService, pairing::{KeySessionOutcome, PairRequest}};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct TestClock(Mutex<f64>);

impl TestClock {
    fn new(now_ms: f64) -> Self {
        Self(Mutex::new(now_ms))
    }

    fn set(&self, now_ms: f64) {
        *self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = now_ms;
    }
}

impl Clock for TestClock {
    fn now_ms(&self) -> f64 {
        *self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

struct UuidIds;

impl IdSource for UuidIds {
    fn create_id(&self) -> String {
        uuid::Uuid::new_v4().to_string()
    }
}

struct Server {
    store: FileHistoryStore,
    crypto: Arc<ProfileCrypto>,
    pairing: PairingService,
    clock: Arc<TestClock>,
}

impl Server {
    async fn new(input: &Value) -> DesktopResult<(Self, Value)> {
        let root = PathBuf::from(required_string(input, "root")?);
        let profile_id = required_string(input, "profileId")?;
        let actor_id = required_string(input, "actorId")?;
        let now_ms = input["nowMs"].as_f64().unwrap_or_else(system_now_ms);
        let clock = Arc::new(TestClock::new(now_ms));
        let entropy: Arc<dyn CryptoEntropy> = Arc::new(OsEntropy);
        let key_store: Arc<dyn KeyStore> = Arc::new(MemoryKeyStore::new([4; 32]));
        let encrypted = input["encrypted"].as_bool().unwrap_or(false);
        let crypto = Arc::new(if encrypted {
            ProfileCrypto::create_encrypted(
                profile_id,
                "sync-interop test passphrase",
                "",
                key_store.clone(),
                entropy.clone(),
            )
            .await?
        } else {
            ProfileCrypto::create_plain(profile_id)?
        });
        tokio::fs::create_dir_all(&root).await?;
        let ids = Arc::new(UuidIds);
        let options = StoreOptions::new(
            root.join("history"),
            actor_id.to_owned(),
            crypto.clone(),
            Some(ThumbnailOptions {
                generator: Arc::new(DesktopThumbnailGenerator::new()),
                max_width: 640,
                max_height: 480,
                max_bytes: 256 * 1024,
            }),
            clock.clone(),
            ids.clone(),
        )
        .with_deduplicate_content(input["deduplicateContent"].as_bool().unwrap_or(false));
        let store = FileHistoryStore::new(options)?;
        store.open().await?;
        let pairing = PairingService::new(PairingOptions {
            directory: root.join("pairing"),
            key_store,
            crypto: crypto.clone(),
            clock: clock.clone(),
            entropy,
            ids,
            on_changed: None,
            on_revoked: None,
        });
        let master_key = crypto
            .export_master_key()
            .ok()
            .map(|key| encode_base64_url(&key[..]));
        Ok((
            Self {
                store,
                crypto,
                pairing,
                clock,
            },
            json!({
                "profileId": profile_id,
                "actorId": actor_id,
                "masterKey": master_key,
            }),
        ))
    }

    fn set_time(&self, input: &Value) {
        if let Some(now_ms) = input["nowMs"].as_f64() {
            self.clock.set(now_ms);
        }
    }

    async fn execute(&self, command: &str, input: &Value) -> DesktopResult<Value> {
        self.set_time(input);
        match command {
            "transact" => {
                let commands = parse_commands(required(input, "commands")?)?;
                serde_json::to_value(self.store.transact(commands).await?).map_err(Into::into)
            }
            "apply" => {
                let operations: Vec<SyncOperation> = parse(required(input, "operations")?)?;
                serde_json::to_value(self.store.apply_operations(operations).await?).map_err(Into::into)
            }
            "export" => {
                let since: RevisionVector = input
                    .get("since")
                    .cloned()
                    .map(serde_json::from_value)
                    .transpose()?
                    .unwrap_or_default();
                let limit = input.get("limit").and_then(Value::as_u64).map(|value| value as usize);
                serde_json::to_value(self.store.export_operations(since, limit).await?).map_err(Into::into)
            }
            "catalog" => serde_json::to_value(self.store.get_catalog().await?).map_err(Into::into),
            "payload" => {
                let id = required_string(input, "id")?;
                serde_json::to_value(self.store.get_payload(id).await?).map_err(Into::into)
            }
            "slots" => serde_json::to_value(self.store.get_quick_slots().await?).map_err(Into::into),
            "settings" => serde_json::to_value(self.store.get_shared_settings().await?).map_err(Into::into),
            "vector" => serde_json::to_value(self.store.current_revision_vector().await?).map_err(Into::into),
            "snippet-tag" => {
                let tag = required_string(input, "tag")?;
                let catalog = self.store.get_catalog().await?;
                let Some(entry) = catalog.entries.iter().find(|entry| entry.snippet_tag.as_deref() == Some(tag)) else {
                    return Ok(Value::Null);
                };
                let mut value = serde_json::to_value(entry)?;
                if let Some(payload) = self.store.get_payload(&entry.id).await?
                    && let (Value::Object(entry), Value::Object(payload)) =
                        (&mut value, serde_json::to_value(payload)?)
                {
                    entry.extend(payload);
                }
                Ok(value)
            }
            "clip-id" => {
                let clip_type: ClipboardType = parse(required(input, "type")?)?;
                let content = required_string(input, "content")?;
                Ok(Value::String(self.crypto.clip_id(clip_type, content).await?))
            }
            "sync-encrypt" => {
                let kind: SyncOperationKind = parse(required(input, "kind")?)?;
                let target_id = required_string(input, "targetId")?;
                serde_json::to_value(
                    self.crypto
                        .encrypt_sync_body(kind, target_id, required(input, "body")?)
                        .await?,
                )
                .map_err(Into::into)
            }
            "sync-decrypt" => {
                let operation: SyncOperation = parse(required(input, "operation")?)?;
                serde_json::to_value(self.crypto.decrypt_sync_body(&operation).await?).map_err(Into::into)
            }
            "pairing-start" => serde_json::to_value(self.pairing.start().await?).map_err(Into::into),
            "pairing-state" => serde_json::to_value(self.pairing.state().await?).map_err(Into::into),
            "pairing-approve" => {
                self.pairing.approve(required_string(input, "pairingId")?).await?;
                Ok(Value::Null)
            }
            "pairing-revoke" => {
                self.pairing.revoke(required_string(input, "pairingId")?).await?;
                Ok(Value::Null)
            }
            "pairing-request" => {
                let request: PairRequest = parse(required(input, "pairing")?)?;
                serde_json::to_value(self.pairing.handle_pair_request(request).await?).map_err(Into::into)
            }
            "key-session" => {
                let request: KeySessionRequest = parse(required(input, "session")?)?;
                match self.pairing.handle_key_session(&request).await? {
                    KeySessionOutcome::Open(reply) => serde_json::to_value(reply).map_err(Into::into),
                    KeySessionOutcome::Refused(code) => Err(DesktopError::new(code, code)),
                }
            }
            "profile-lock" => {
                self.crypto.lock();
                Ok(Value::Null)
            }
            "profile-unlock" => serde_json::to_value(self.crypto.unlock(UnlockSecret::Windows).await).map_err(Into::into),
            "shutdown" => {
                self.store.close().await?;
                Ok(Value::Null)
            }
            _ => Err(DesktopError::new("UNKNOWN_COMMAND", format!("Unknown command: {command}"))),
        }
    }
}

fn parse<T: DeserializeOwned>(value: &Value) -> DesktopResult<T> {
    serde_json::from_value(value.clone()).map_err(Into::into)
}

fn required<'a>(input: &'a Value, key: &'static str) -> DesktopResult<&'a Value> {
    input
        .get(key)
        .ok_or_else(|| DesktopError::new("INVALID_TEST_REQUEST", format!("Missing {key}")))
}

fn required_string<'a>(input: &'a Value, key: &'static str) -> DesktopResult<&'a str> {
    required(input, key)?
        .as_str()
        .ok_or_else(|| DesktopError::new("INVALID_TEST_REQUEST", format!("{key} must be a string")))
}

fn parse_commands(value: &Value) -> DesktopResult<Vec<HistoryCommand>> {
    let commands: Vec<Value> = parse(value)?;
    commands
        .iter()
        .map(|command| {
            let kind = required_string(command, "type")?;
            let id = || required_string(command, "id").map(str::to_owned);
            let invalid = || DesktopError::new("INVALID_TEST_REQUEST", format!("Invalid history command: {kind}"));
            Ok(match kind {
                "add" => HistoryCommand::Put(parse(required(command, "item")?)?),
                "delete" => HistoryCommand::Delete(parse(required(command, "ids")?)?),
                "set-pinned" => {
                    let pinned = command
                        .get("isPinned")
                        .or_else(|| command.get("pinned"))
                        .and_then(Value::as_bool)
                        .ok_or_else(invalid)?;
                    HistoryCommand::SetPinned { id: id()?, pinned }
                }
                "update-language" => HistoryCommand::UpdateLanguage {
                    id: id()?,
                    language: required_string(command, "language")?.to_owned(),
                },
                "set-ocr-text" => HistoryCommand::SetOcrText {
                    id: id()?,
                    text: required_string(command, "text")?.to_owned(),
                },
                "set-snippet-tag" => HistoryCommand::SetSnippetTag {
                    id: id()?,
                    tag: command.get("tag").and_then(Value::as_str).map(str::to_owned),
                },
                "replace-content" => HistoryCommand::ReplaceContent {
                    id: id()?,
                    content: required_string(command, "content")?.to_owned(),
                },
                "assign-slot" => HistoryCommand::AssignQuickSlot {
                    slot: command
                        .get("slot")
                        .and_then(Value::as_u64)
                        .and_then(|slot| u8::try_from(slot).ok())
                        .ok_or_else(invalid)?,
                    item_id: required_string(command, "itemId")?.to_owned(),
                    replace: command.get("replace").and_then(Value::as_bool).unwrap_or(false),
                },
                "remove-slot" => HistoryCommand::RemoveQuickSlot(
                    command
                        .get("slot")
                        .and_then(Value::as_u64)
                        .and_then(|slot| u8::try_from(slot).ok())
                        .ok_or_else(invalid)?,
                ),
                "update-settings" => HistoryCommand::UpdateSettings(
                    command
                        .get("patch")
                        .cloned()
                        .ok_or_else(invalid)?,
                ),
                "clear" => HistoryCommand::Clear,
                _ => return Err(invalid()),
            })
        })
        .collect()
}

fn system_now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |duration| duration.as_millis() as f64)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::BufWriter::new(tokio::io::stdout());
    let mut server: Option<Server> = None;
    while let Some(line) = lines.next_line().await? {
        let request: Value = match serde_json::from_str(&line) {
            Ok(value) => value,
            Err(error) => {
                let reply = json!({ "id": Value::Null, "error": { "code": "INVALID_JSON", "message": error.to_string() } });
                stdout.write_all(serde_json::to_string(&reply)?.as_bytes()).await?;
                stdout.write_all(b"\n").await?;
                stdout.flush().await?;
                continue;
            }
        };
        let id = request.get("id").cloned().unwrap_or(Value::Null);
        let command = request.get("command").and_then(Value::as_str).unwrap_or("");
        let args = request.get("args").unwrap_or(&Value::Null);
        let result = if command == "init" && server.is_none() {
            match Server::new(args).await {
                Ok((created, info)) => {
                    server = Some(created);
                    Ok(info)
                }
                Err(error) => Err(error),
            }
        } else if let Some(server) = server.as_ref() {
            server.execute(command, args).await
        } else {
            Err(DesktopError::new("INVALID_TEST_REQUEST", "Initialize the Rust interop process first"))
        };
        let shutdown = command == "shutdown" && result.is_ok();
        let reply = match result {
            Ok(value) => json!({ "id": id, "result": value }),
            Err(error) => json!({ "id": id, "error": { "code": error.code, "message": error.message } }),
        };
        stdout.write_all(serde_json::to_string(&reply)?.as_bytes()).await?;
        stdout.write_all(b"\n").await?;
        stdout.flush().await?;
        if shutdown {
            break;
        }
    }
    Ok(())
}
