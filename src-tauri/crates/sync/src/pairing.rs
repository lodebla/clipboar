use clipboard_manager_host::{json, protocol};
use desktop_contracts::{
    DesktopError, DesktopResult,
    pairing::{DesktopPairingState, PairedBrowser, PairingCode, PendingPairing},
    ports::{Clock, CryptoEntropy, IdSource, KeyStore},
};
use desktop_crypto::{
    ProfileCrypto,
    handoff::{self, KeySessionReply, KeySessionRequest, NonceReplayCache},
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Arc};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

pub const PAIRING_CODE_TTL_MS: f64 = 300_000.0;
const MAX_CODE_ATTEMPTS: usize = 5;
const IDENTITY_PURPOSE: &str = "clipboard-manager/pairing/desktop-identity";

pub type RevocationCallback = dyn Fn(&str) + Send + Sync;

pub struct PairingOptions {
    pub directory: PathBuf,
    pub key_store: Arc<dyn KeyStore>,
    pub crypto: Arc<ProfileCrypto>,
    pub clock: Arc<dyn Clock>,
    pub entropy: Arc<dyn CryptoEntropy>,
    pub ids: Arc<dyn IdSource>,
    pub on_changed: Option<Arc<dyn Fn() + Send + Sync>>,
    pub on_revoked: Option<Arc<RevocationCallback>>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub browser_identity_key: String,
    pub browser_label: String,
    pub pairing_code: String,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequestResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop_identity_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pairing_generation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<f64>,
}
impl PairRequestResult {
    fn rejected() -> Self {
        Self {
            status: "rejected".into(),
            pairing_id: None,
            desktop_identity_key: None,
            pairing_generation: None,
            profile_id: None,
            expires_at: None,
        }
    }
    fn pending(entry: &Pending, identity: &str) -> Self {
        Self {
            status: "pending".into(),
            pairing_id: Some(entry.pairing_id.clone()),
            desktop_identity_key: Some(identity.to_owned()),
            expires_at: Some(entry.expires_at),
            ..Self::rejected()
        }
    }
}
pub enum KeySessionOutcome {
    Open(KeySessionReply),
    Refused(&'static str),
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredIdentity {
    id: String,
    public_key: String,
    wrapped_private_key: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredPairing {
    pairing_id: String,
    browser_identity_key: String,
    label: String,
    fingerprint: String,
    paired_at: f64,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredState {
    schema_version: u32,
    generation: f64,
    identity: Option<StoredIdentity>,
    pairings: Vec<StoredPairing>,
}
impl Default for StoredState {
    fn default() -> Self {
        Self {
            schema_version: 1,
            generation: 0.0,
            identity: None,
            pairings: Vec::new(),
        }
    }
}
struct Identity {
    public_key: String,
    private_key: Zeroizing<Vec<u8>>,
    fingerprint: String,
}
#[derive(Clone, Copy, Eq, PartialEq)]
enum Decision {
    Pending,
    Approved,
    Rejected,
}
struct Pending {
    pairing_id: String,
    browser_identity_key: String,
    label: String,
    fingerprint: String,
    expires_at: f64,
    status: Decision,
}
struct ActiveCode {
    value: PairingCode,
    attempts: usize,
}
#[derive(Default)]
struct Runtime {
    stored: Option<StoredState>,
    identity: Option<Identity>,
    code: Option<ActiveCode>,
    pending: IndexMap<String, Pending>,
    replay: NonceReplayCache,
}

/// Pairing decisions and handoff release share one serial queue, independent of
/// history transactions. Private identity DER is only cached in zeroizing memory.
pub struct PairingService {
    options: PairingOptions,
    runtime: Mutex<Runtime>,
}
impl PairingService {
    pub fn new(options: PairingOptions) -> Self {
        Self {
            options,
            runtime: Mutex::new(Runtime::default()),
        }
    }
    fn changed(&self) {
        if let Some(callback) = &self.options.on_changed {
            callback();
        }
    }
    fn expire(&self, runtime: &mut Runtime) {
        let now = self.options.clock.now_ms();
        if runtime
            .code
            .as_ref()
            .is_some_and(|c| c.value.expires_at <= now)
        {
            runtime.code = None;
        }
        runtime
            .pending
            .retain(|_, p| p.status != Decision::Pending || p.expires_at > now);
    }
    /// A missing or unreadable-as-v1 file starts empty; any other read failure is
    /// returned uncached, so a transient I/O error never lets a later save
    /// overwrite the identity and pairings with an empty state.
    async fn load(&self, runtime: &mut Runtime) -> DesktopResult<()> {
        if runtime.stored.is_some() {
            return Ok(());
        }
        let state = match tokio::fs::read(self.options.directory.join("pairing.json")).await {
            Ok(bytes) => json::parse(&bytes)
                .ok()
                .and_then(|v| serde_json::from_value::<StoredState>(v).ok())
                .filter(|s| s.schema_version == 1),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return Err(DesktopError::new("IO", "Pairing state is unreadable")),
        };
        runtime.stored = Some(state.unwrap_or_default());
        Ok(())
    }
    async fn save(&self, state: &StoredState) -> DesktopResult<()> {
        let value = serde_json::to_value(state)?;
        let file = self.options.directory.join("pairing.json");
        tokio::task::spawn_blocking(move || desktop_store::atomic::write_atomic_json(&file, &value))
            .await
            .map_err(|_| DesktopError::new("IO", "Pairing state publication failed"))?
    }
    async fn require_identity(&self, runtime: &mut Runtime) -> DesktopResult<()> {
        if runtime.identity.is_some() {
            return Ok(());
        }
        if !self.options.key_store.available() {
            return Err(unavailable());
        }
        self.load(runtime).await?;
        if runtime
            .stored
            .as_ref()
            .expect("loaded state")
            .identity
            .is_none()
        {
            let pair = handoff::generate_identity_key_pair(self.options.entropy.as_ref())?;
            let id = self.options.ids.create_id();
            let wrapped = self
                .options
                .key_store
                .protect(&format!("{IDENTITY_PURPOSE}/{id}"), &pair.private_key)
                .await?;
            let mut candidate = runtime.stored.clone().expect("loaded state");
            candidate.identity = Some(StoredIdentity {
                id,
                public_key: pair.public_key,
                wrapped_private_key: protocol::encode_base64(&wrapped),
            });
            self.save(&candidate).await?;
            runtime.stored = Some(candidate);
        }
        let identity = runtime
            .stored
            .as_ref()
            .expect("loaded state")
            .identity
            .as_ref()
            .expect("stored identity");
        let wrapped = protocol::decode_node_base64(&identity.wrapped_private_key);
        let private_key = Zeroizing::new(
            self.options
                .key_store
                .unprotect(&format!("{IDENTITY_PURPOSE}/{}", identity.id), &wrapped)
                .await?,
        );
        handoff::validate_identity_private_key(&private_key)?;
        runtime.identity = Some(Identity {
            public_key: identity.public_key.clone(),
            private_key,
            fingerprint: handoff::identity_fingerprint(&identity.public_key)?,
        });
        Ok(())
    }
    fn approved(&self, state: &StoredState, pairing: &StoredPairing) -> PairRequestResult {
        PairRequestResult {
            status: "approved".into(),
            pairing_id: Some(pairing.pairing_id.clone()),
            desktop_identity_key: state.identity.as_ref().map(|i| i.public_key.clone()),
            pairing_generation: Some(state.generation),
            profile_id: Some(self.options.crypto.profile_id()),
            expires_at: None,
        }
    }
    pub async fn state(&self) -> DesktopResult<DesktopPairingState> {
        let mut runtime = self.runtime.lock().await;
        self.expire(&mut runtime);
        self.load(&mut runtime).await?;
        let desktop_fingerprint = if self.require_identity(&mut runtime).await.is_ok() {
            runtime.identity.as_ref().map(|i| i.fingerprint.clone())
        } else {
            None
        };
        let state = runtime.stored.as_ref().expect("loaded state");
        Ok(DesktopPairingState {
            available: self.options.key_store.available(),
            desktop_fingerprint,
            code: runtime.code.as_ref().map(|c| c.value.clone()),
            pending: runtime
                .pending
                .values()
                .filter(|p| p.status == Decision::Pending)
                .map(|p| PendingPairing {
                    pairing_id: p.pairing_id.clone(),
                    label: p.label.clone(),
                    fingerprint: p.fingerprint.clone(),
                    expires_at: p.expires_at,
                })
                .collect(),
            paired: state
                .pairings
                .iter()
                .map(|p| PairedBrowser {
                    pairing_id: p.pairing_id.clone(),
                    label: p.label.clone(),
                    fingerprint: p.fingerprint.clone(),
                    paired_at: p.paired_at,
                })
                .collect(),
        })
    }
    pub async fn start(&self) -> DesktopResult<PairingCode> {
        let mut runtime = self.runtime.lock().await;
        self.require_identity(&mut runtime).await?;
        let code = PairingCode {
            code: handoff::generate_pairing_code(self.options.entropy.as_ref())?,
            expires_at: self.options.clock.now_ms() + PAIRING_CODE_TTL_MS,
        };
        runtime.code = Some(ActiveCode {
            value: code.clone(),
            attempts: 0,
        });
        drop(runtime);
        self.changed();
        Ok(code)
    }
    pub async fn cancel(&self) {
        self.runtime.lock().await.code = None;
        self.changed();
    }
    pub async fn approve(&self, pairing_id: &str) -> DesktopResult<()> {
        let mut runtime = self.runtime.lock().await;
        self.expire(&mut runtime);
        self.load(&mut runtime).await?;
        let entry = runtime
            .pending
            .values()
            .find(|p| p.pairing_id == pairing_id && p.status == Decision::Pending)
            .ok_or_else(|| DesktopError::new("PAIRING_NOT_PENDING", "Pairing is not pending"))?;
        let pairing = StoredPairing {
            pairing_id: entry.pairing_id.clone(),
            browser_identity_key: entry.browser_identity_key.clone(),
            label: entry.label.clone(),
            fingerprint: entry.fingerprint.clone(),
            paired_at: self.options.clock.now_ms(),
        };
        let key = entry.browser_identity_key.clone();
        let mut candidate = runtime.stored.clone().expect("loaded state");
        candidate.pairings.retain(|p| p.browser_identity_key != key);
        candidate.pairings.push(pairing);
        self.save(&candidate).await?;
        runtime.stored = Some(candidate);
        runtime.pending.get_mut(&key).expect("pending entry").status = Decision::Approved;
        drop(runtime);
        self.changed();
        Ok(())
    }
    pub async fn reject(&self, pairing_id: &str) -> DesktopResult<()> {
        let mut runtime = self.runtime.lock().await;
        let Some(entry) = runtime
            .pending
            .values_mut()
            .find(|p| p.pairing_id == pairing_id && p.status == Decision::Pending)
        else {
            return Ok(());
        };
        entry.status = Decision::Rejected;
        drop(runtime);
        self.changed();
        Ok(())
    }
    pub async fn is_paired(&self, pairing_id: &str) -> DesktopResult<bool> {
        let mut runtime = self.runtime.lock().await;
        self.load(&mut runtime).await?;
        Ok(runtime
            .stored
            .as_ref()
            .expect("loaded state")
            .pairings
            .iter()
            .any(|p| p.pairing_id == pairing_id))
    }
    pub async fn revoke(&self, pairing_id: &str) -> DesktopResult<()> {
        let mut runtime = self.runtime.lock().await;
        self.load(&mut runtime).await?;
        let mut candidate = runtime.stored.clone().expect("loaded state");
        let before = candidate.pairings.len();
        candidate.pairings.retain(|p| p.pairing_id != pairing_id);
        if before == candidate.pairings.len() {
            return Ok(());
        }
        candidate.generation += 1.0;
        // The cached state changes only after publication, so a failed write is retried.
        self.save(&candidate).await?;
        runtime.stored = Some(candidate);
        runtime.pending.retain(|_, p| p.pairing_id != pairing_id);
        drop(runtime);
        self.changed();
        if let Some(callback) = &self.options.on_revoked {
            callback(pairing_id);
        }
        Ok(())
    }
    pub async fn handle_pair_request(
        &self,
        request: PairRequest,
    ) -> DesktopResult<PairRequestResult> {
        let mut runtime = self.runtime.lock().await;
        self.expire(&mut runtime);
        self.load(&mut runtime).await?;
        if self.require_identity(&mut runtime).await.is_err() {
            return Ok(PairRequestResult::rejected());
        }
        if let Some(existing) = runtime.pending.get(&request.browser_identity_key) {
            let state = runtime.stored.as_ref().expect("loaded state");
            return Ok(match existing.status {
                Decision::Approved => state
                    .pairings
                    .iter()
                    .find(|p| p.pairing_id == existing.pairing_id)
                    .map(|p| self.approved(state, p))
                    .unwrap_or_else(PairRequestResult::rejected),
                Decision::Rejected => PairRequestResult::rejected(),
                Decision::Pending => PairRequestResult::pending(
                    existing,
                    &runtime.identity.as_ref().expect("identity").public_key,
                ),
            });
        }
        if !runtime
            .code
            .as_ref()
            .is_some_and(|c| handoff::pairing_codes_equal(&c.value.code, &request.pairing_code))
        {
            let changed = if let Some(code) = &mut runtime.code {
                code.attempts += 1;
                if code.attempts >= MAX_CODE_ATTEMPTS {
                    runtime.code = None;
                }
                true
            } else {
                false
            };
            drop(runtime);
            if changed {
                self.changed();
            }
            return Ok(PairRequestResult::rejected());
        }
        if handoff::validate_identity_public_key(&request.browser_identity_key).is_err() {
            return Ok(PairRequestResult::rejected());
        }
        let fingerprint = match handoff::identity_fingerprint(&request.browser_identity_key) {
            Ok(f) => f,
            Err(_) => return Ok(PairRequestResult::rejected()),
        };
        let active = runtime.code.take().expect("validated active code");
        let entry = Pending {
            pairing_id: self.options.ids.create_id(),
            browser_identity_key: request.browser_identity_key.clone(),
            label: request.browser_label,
            fingerprint,
            expires_at: active.value.expires_at,
            status: Decision::Pending,
        };
        let result = PairRequestResult::pending(
            &entry,
            &runtime.identity.as_ref().expect("identity").public_key,
        );
        runtime.pending.insert(request.browser_identity_key, entry);
        drop(runtime);
        self.changed();
        Ok(result)
    }
    pub async fn handle_key_session(
        &self,
        request: &KeySessionRequest,
    ) -> DesktopResult<KeySessionOutcome> {
        let mut runtime = self.runtime.lock().await;
        self.load(&mut runtime).await?;
        let Some(browser_key) = runtime
            .stored
            .as_ref()
            .expect("loaded state")
            .pairings
            .iter()
            .find(|p| p.pairing_id == request.pairing_id)
            .map(|p| p.browser_identity_key.clone())
        else {
            return Ok(KeySessionOutcome::Refused("NOT_PAIRED"));
        };
        if !self.options.crypto.is_encrypted() {
            return Ok(KeySessionOutcome::Refused("INVALID_MESSAGE"));
        }
        let generation = self.options.crypto.generation();
        let master = match self.options.crypto.export_master_key() {
            Ok(k) => k,
            Err(_) => return Ok(KeySessionOutcome::Refused("PROFILE_LOCKED")),
        };
        if self.require_identity(&mut runtime).await.is_err() {
            return Ok(KeySessionOutcome::Refused("INVALID_MESSAGE"));
        }
        let Runtime {
            identity, replay, ..
        } = &mut *runtime;
        let identity = identity.as_ref().expect("identity");
        let reply = handoff::create_key_session_reply(
            request,
            &self.options.crypto.profile_id(),
            &browser_key,
            &identity.private_key,
            &master,
            replay,
            self.options.clock.now_ms(),
            self.options.entropy.as_ref(),
        );
        if self.options.crypto.ensure_generation(generation).is_err()
            || self.options.crypto.is_locked()
        {
            return Ok(KeySessionOutcome::Refused("PROFILE_LOCKED"));
        }
        match reply {
            Ok(reply) => Ok(KeySessionOutcome::Open(reply)),
            Err(error)
                if matches!(
                    error.code,
                    "PROFILE_MISMATCH"
                        | "INVALID_KEY"
                        | "INVALID_SIGNATURE"
                        | "REPLAYED"
                        | "EXPIRED"
                        | "INVALID_BASE64"
                        | "AUTHENTICATION_FAILED"
                ) =>
            {
                Ok(KeySessionOutcome::Refused("INVALID_MESSAGE"))
            }
            Err(error) => Err(error),
        }
    }
}
fn unavailable() -> DesktopError {
    DesktopError::new("PAIRING_UNAVAILABLE", "Pairing unavailable")
}
