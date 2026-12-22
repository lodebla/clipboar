fn main() {
    let package = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../package.json");
    println!("cargo:rerun-if-changed={}", package.display());
    let text = std::fs::read_to_string(package).expect("package metadata unavailable");
    let value: serde_json::Value = serde_json::from_str(&text).expect("invalid package metadata");
    let version = value["version"].as_str().expect("missing app version");
    println!("cargo:rustc-env=CLIPBOARD_APP_VERSION={version}");
}
