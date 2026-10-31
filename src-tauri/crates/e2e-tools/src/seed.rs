//! Writes the profile a [`Spec`] describes, with the application's own store.
//!
//! The layout is the application's: the history lives in `<userData>/profile`
//! (`manifest.json`, generations, clip and thumbnail objects, the encrypted or plain
//! mailbox) and the per-device settings in `<userData>/settings/desktop.json`.
//!
//! Order of work: open the profile, `settings.shared`, `settings.desktop`, `batches`
//! in order, then `generate` in order. An existing profile is extended (a second run
//! adds to it) as long as its mode and profile id match the spec; a failure after the
//! first commit leaves what was committed, so use a fresh directory for a clean seed.
use crate::{
    error::{PROFILE_MODE_MISMATCH, SeedError},
    keystore::MemoryKeyStore,
    spec::{Encryption, Spec},
    thumbnails,
};
use clipboard_manager_host::json;
use desktop_contracts::{
    CryptoProfileMetadata, HistoryCommand,
    ports::{Clock, HistoryStore, IdSource, KeyStore},
};
use desktop_crypto::{
    OsEntropy, ProfileCrypto, UnlockSecret, passphrase_policy::generate_recovery_key,
};
use desktop_store::{
    FileHistoryStore, StoreOptions, layout::FileLayout,
    load_crypto_profile_metadata_from_manifest, migration::recover_encryption_migration,
    settings::DesktopSettingsStore,
};
use serde_json::{Map, Value};
use std::{
    io::ErrorKind,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// The actor id the application writes its own commits under.
pub const ACTOR_ID: &str = "desktop-app";
/// Profile id of plain profiles (what the application composes when no manifest exists).
pub const PLAIN_PROFILE_ID: &str = "desktop";
/// The history directory below `userData`.
pub const PROFILE_DIRECTORY: &str = "profile";

/// The history root of a `userData` directory.
pub fn profile_root(user_data: &Path) -> PathBuf {
    user_data.join(PROFILE_DIRECTORY)
}

/// Milliseconds since the Unix epoch, as the application's clock reports them.
pub fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_millis() as f64)
}

struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> f64 {
        now_ms()
    }
}

struct UuidIds;

impl IdSource for UuidIds {
    fn create_id(&self) -> String {
        uuid::Uuid::new_v4().to_string()
    }
}

/// What a seed run did.
#[derive(Clone, Debug)]
pub struct SeedReport {
    /// History revision after the run.
    pub revision: u64,
    /// Clips added by `add` commands and generators.
    pub added: u64,
    /// `plain` or `encrypted`.
    pub mode: &'static str,
    /// Profile id from the manifest.
    pub profile_id: String,
    /// The recovery key, only when the run generated one.
    pub recovery_key: Option<String>,
    /// Wall time per phase, in execution order.
    pub timings: Vec<(String, Duration)>,
}

impl SeedReport {
    /// The success line printed on stdout.
    pub fn to_json(&self) -> Value {
        let mut line = Map::new();
        line.insert("ok".into(), true.into());
        line.insert("revision".into(), self.revision.into());
        line.insert("added".into(), self.added.into());
        line.insert("mode".into(), self.mode.into());
        line.insert("profileId".into(), self.profile_id.clone().into());
        if let Some(key) = &self.recovery_key {
            line.insert("recoveryKey".into(), key.clone().into());
        }
        Value::Object(line)
    }
}

struct Composition {
    crypto: Arc<ProfileCrypto>,
    generated_recovery_key: Option<String>,
}

fn read_metadata(root: &Path) -> Result<Option<CryptoProfileMetadata>, SeedError> {
    let bytes = match std::fs::read(FileLayout::new(root).manifest) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let manifest = json::parse(&bytes)
        .map_err(|_| SeedError::new("INVALID_DATA", "The repository manifest is not valid JSON"))?;
    load_crypto_profile_metadata_from_manifest(&manifest)
        .map(Some)
        .ok_or_else(|| SeedError::new("INVALID_DATA", "The repository manifest is invalid"))
}

fn plain(profile_id: &str) -> Result<Composition, SeedError> {
    Ok(Composition {
        crypto: Arc::new(ProfileCrypto::create_plain(profile_id)?),
        generated_recovery_key: None,
    })
}

async fn create_encrypted(encryption: &Encryption) -> Result<Composition, SeedError> {
    let entropy = Arc::new(OsEntropy);
    let key_store: Arc<dyn KeyStore> = Arc::new(MemoryKeyStore::new(*encryption.key));
    let (recovery_key, generated) = match &encryption.recovery_key {
        Some(key) => (key.to_string(), false),
        None => (generate_recovery_key(&*entropy)?, true),
    };
    let crypto = ProfileCrypto::create_encrypted(
        &encryption.profile_id,
        &encryption.passphrase,
        &recovery_key,
        key_store,
        entropy,
    )
    .await?;
    Ok(Composition {
        crypto: Arc::new(crypto),
        generated_recovery_key: generated.then_some(recovery_key),
    })
}

async fn load_encrypted(
    encryption: &Encryption,
    metadata: CryptoProfileMetadata,
) -> Result<Composition, SeedError> {
    if metadata.profile_id != encryption.profile_id {
        return Err(SeedError::new(
            "PROFILE_MISMATCH",
            "The profile on disk has another profile id than `encryption.profileId`",
        ));
    }
    let key_store: Arc<dyn KeyStore> = Arc::new(MemoryKeyStore::new(*encryption.key));
    let crypto = ProfileCrypto::load(metadata, key_store, Arc::new(OsEntropy))?;
    let outcome = crypto.unlock(UnlockSecret::Windows).await;
    if !outcome.is_success() {
        return Err(SeedError::new(
            outcome.error_code().unwrap_or("PROFILE_LOCKED"),
            "The profile on disk could not be unlocked with `encryption.keyHex`",
        ));
    }
    Ok(Composition {
        crypto: Arc::new(crypto),
        generated_recovery_key: None,
    })
}

/// Creates the profile, or loads the one on disk, like the application's profile
/// composition does.
async fn compose(encryption: Option<&Encryption>, root: &Path) -> Result<Composition, SeedError> {
    match (encryption, read_metadata(root)?) {
        (None, None) => plain(PLAIN_PROFILE_ID),
        (None, Some(metadata)) if metadata.mode == "plain" => plain(&metadata.profile_id),
        (None, Some(_)) => Err(SeedError::new(
            PROFILE_MODE_MISMATCH,
            "The profile on disk is encrypted but the spec has no `encryption`",
        )),
        (Some(encryption), None) => create_encrypted(encryption).await,
        (Some(encryption), Some(metadata)) if metadata.mode == "encrypted" => {
            load_encrypted(encryption, metadata).await
        }
        (Some(_), Some(_)) => Err(SeedError::new(
            PROFILE_MODE_MISMATCH,
            "The profile on disk is plain but the spec has `encryption`",
        )),
    }
}

struct Laps(Vec<(String, Duration)>);

impl Laps {
    fn record(&mut self, label: impl Into<String>, since: Instant) {
        self.0.push((label.into(), since.elapsed()));
    }
}

fn put_count(commands: &[HistoryCommand]) -> u64 {
    commands
        .iter()
        .filter(|command| matches!(command, HistoryCommand::Put(_)))
        .count() as u64
}

/// Seeds `user_data` from `spec`. `now_ms` is the run's start time, the default
/// timestamp base of generators.
///
/// Generators are validated against the application's clip rules first, so a bad spec
/// fails before anything is written.
pub async fn seed_profile(
    spec: &Spec,
    user_data: &Path,
    now_ms: f64,
) -> Result<SeedReport, SeedError> {
    for (index, generator) in spec.generators.iter().enumerate() {
        generator
            .check(now_ms)
            .map_err(|error| SeedError::invalid_spec(format!("generate[{index}]: {error}")))?;
    }
    let mut laps = Laps(Vec::new());
    let started = Instant::now();
    let root = profile_root(user_data);
    std::fs::create_dir_all(user_data)?;
    recover_encryption_migration(&root)?;
    let composition = compose(spec.encryption.as_ref(), &root).await?;
    let store = FileHistoryStore::new(StoreOptions::new(
        root,
        ACTOR_ID.into(),
        composition.crypto.clone(),
        Some(thumbnails::options()),
        Arc::new(SystemClock),
        Arc::new(UuidIds),
    ))?;
    store.open().await?;
    laps.record("open profile", started);

    if let Some(patch) = &spec.shared_settings {
        let phase = Instant::now();
        store
            .transact(vec![HistoryCommand::UpdateSettings(patch.clone())])
            .await?;
        laps.record("settings.shared", phase);
    }
    if let Some(patch) = &spec.desktop_settings {
        let phase = Instant::now();
        DesktopSettingsStore::new(user_data)
            .update(patch.clone())
            .await?;
        laps.record("settings.desktop", phase);
    }

    let mut added = 0;
    if !spec.batches.is_empty() {
        let phase = Instant::now();
        for commands in spec.batches.iter().filter(|commands| !commands.is_empty()) {
            added += put_count(commands);
            store.transact(commands.clone()).await?;
        }
        laps.record(format!("batches x{}", spec.batches.len()), phase);
    }
    for (index, generator) in spec.generators.iter().enumerate() {
        let phase = Instant::now();
        for range in generator.batches() {
            let commands: Vec<_> = range
                .map(|clip| HistoryCommand::Put(generator.item(clip, now_ms)))
                .collect();
            added += put_count(&commands);
            store.transact(commands).await?;
        }
        laps.record(
            format!(
                "generate[{index}] {} x{}",
                generator.kind().as_str(),
                generator.count()
            ),
            phase,
        );
    }

    let revision = store.get_catalog().await?.revision as u64;
    store.close().await?;
    laps.record("total", started);
    Ok(SeedReport {
        revision,
        added,
        mode: if composition.crypto.is_encrypted() {
            "encrypted"
        } else {
            "plain"
        },
        profile_id: composition.crypto.profile_id(),
        recovery_key: composition.generated_recovery_key,
        timings: laps.0,
    })
}
