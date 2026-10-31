//! Run after `npm exec tsx -- scripts/rust-fixtures/benchmark.ts --prepare <root>`, or prepare an
//! equivalent root without Node using the Rust seeder. It writes the TypeScript script's item mix
//! (10,000 text clips, every third containing "benchmark needle" and every 101st pinned, plus 500
//! image clips) as a plain profile in `<root>/profile`:
//!
//! ```text
//! cargo run --release -p desktop-e2e-tools --bin seed-profile -- --print-example 3 > benchmark-spec.json
//! cargo run --release -p desktop-e2e-tools --bin seed-profile -- --user-data <root> --spec benchmark-spec.json --verbose
//! ```
//!
//! The seeded image clips are 1x1 PNG bodies padded to about 28 KB (the script writes 96x96 noise
//! PNGs), so compare timings only between roots prepared the same way.
use desktop_contracts::{
    ports::{Clock, HistoryStore, IdSource},
    *,
};
use desktop_crypto::ProfileCrypto;
use desktop_store::{FileHistoryStore, StoreOptions, load_crypto_profile_metadata_from_manifest};
use std::{fs, path::Path, sync::Arc, time::Instant};
struct BenchmarkClock;
impl Clock for BenchmarkClock {
    fn now_ms(&self) -> f64 {
        1_800_000_000_000.0
    }
}
struct BenchmarkIds;
impl IdSource for BenchmarkIds {
    fn create_id(&self) -> String {
        uuid::Uuid::new_v4().to_string()
    }
}
fn copy_tree(source: &Path, target: &Path) -> std::io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            copy_tree(&entry.path(), &target.join(entry.file_name()))?;
        } else if entry.file_type()?.is_file() {
            fs::copy(entry.path(), target.join(entry.file_name()))?;
        } else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Benchmark source is not a regular tree",
            ));
        }
    }
    Ok(())
}
fn median(values: &[f64]) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    sorted[sorted.len() / 2]
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = std::env::args_os().nth(1).ok_or(
        "Usage: cargo run --release -p desktop-store --example benchmark -- <prepared-root>",
    )?;
    let temporary = tempfile::tempdir()?;
    let profile = temporary.path().join("profile");
    copy_tree(&Path::new(&root).join("profile"), &profile)?;
    let value = clipboard_manager_host::json::parse(&fs::read(profile.join("manifest.json"))?)
        .map_err(|e| format!("Invalid benchmark manifest: {e:?}"))?;
    let metadata = load_crypto_profile_metadata_from_manifest(&value)
        .ok_or("Invalid benchmark profile metadata")?;
    if metadata.mode != "plain" {
        return Err("Benchmark requires the prepared plain TS profile".into());
    }
    let ids = Arc::new(BenchmarkIds);
    let construct = || -> DesktopResult<FileHistoryStore> {
        FileHistoryStore::new(StoreOptions::new(
            profile.clone(),
            "benchmark-rust".into(),
            Arc::new(ProfileCrypto::create_plain(&metadata.profile_id)?),
            None,
            Arc::new(BenchmarkClock),
            ids.clone(),
        ))
    };
    let mut open = Vec::with_capacity(5);
    for _ in 0..5 {
        let store = construct()?;
        let before = Instant::now();
        store.open().await?;
        open.push(before.elapsed().as_secs_f64() * 1000.0);
        store.close().await?;
    }
    let store = construct()?;
    store.open().await?;
    let catalog = store.get_catalog().await?;
    assert_eq!(
        catalog
            .entries
            .iter()
            .filter(|entry| entry.clip_type == ClipboardType::Text)
            .count(),
        10_000
    );
    assert_eq!(
        catalog
            .entries
            .iter()
            .filter(|entry| entry.clip_type == ClipboardType::Image)
            .count(),
        500
    );
    let request = HistoryQuery {
        query: "benchmark needle".into(),
        limit: 30.0,
        ..Default::default()
    };
    store.query_history(request.clone()).await?;
    let mut query = Vec::with_capacity(20);
    for token in 0..20 {
        let before = Instant::now();
        let mut request = request.clone();
        request.token = token as f64;
        store.query_history(request).await?;
        query.push(before.elapsed().as_secs_f64() * 1000.0);
    }
    let mut capture = Vec::with_capacity(5);
    for index in 0..5 {
        let item: ClipboardItem = serde_json::from_value(
            serde_json::json!({"id":format!("benchmark-new-{index}"),"timestamp":1_800_000_000_001.0+index as f64,"type":"text","content":format!("benchmark capture {index}"),"source":"desktop","isPinned":false}),
        )?;
        let before = Instant::now();
        store.transact(vec![HistoryCommand::Put(item)]).await?;
        capture.push(before.elapsed().as_secs_f64() * 1000.0);
    }
    store.close().await?;
    let value = serde_json::json!({
        "implementation": "Rust (release)",
        "textCount": 10_000,
        "imageCount": 500,
        "query": request.query,
        "queryLimit": request.limit,
        "openMs": median(&open),
        "queryMs": median(&query),
        "captureMs": median(&capture),
        "openSamples": open,
        "querySamples": query,
        "captureSamples": capture
    });
    println!(
        "{}",
        String::from_utf8(clipboard_manager_host::json::bytes(&value))?
    );
    Ok(())
}
