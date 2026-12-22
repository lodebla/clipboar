#![cfg(windows)]
use desktop_contracts::ports::ClipboardPort;
use desktop_contracts::{ClipboardType, HistoryPayload};
use desktop_platform::clipboard::{
    ClipboardObserver, SystemClipboard, clipboard_item, files::NativeFileCapture,
    files::describe_clipboard_files,
};
use desktop_platform::paste::{PasteClipboard, TargetAdapter, WindowsTargetAdapter};

#[test]
#[ignore = "Mutates the real clipboard; run only on a disposable interactive Windows desktop"]
fn native_clipboard_preserves_unicode_file_lists_and_revision_bound_snapshots() {
    let root = tempfile::tempdir().unwrap();
    let a = root.path().join("日本語 a.txt");
    let b = root.path().join("città report.txt");
    std::fs::write(&a, "a").unwrap();
    std::fs::write(&b, "b").unwrap();
    let paths = [
        a.to_string_lossy().into_owned(),
        b.to_string_lossy().into_owned(),
    ];
    let files = describe_clipboard_files(&paths, &NativeFileCapture);
    let clipboard = SystemClipboard::new().unwrap();
    clipboard
        .write_items(&[clipboard_item(
            ClipboardType::File,
            paths.join("\n"),
            Some(files),
        )])
        .unwrap();
    let observed = clipboard.observe().unwrap();
    assert!(!observed.stale);
    assert_eq!(observed.paths, paths);
    assert_eq!(observed.sequence, clipboard.sequence().unwrap());
    assert!(!clipboard.snapshot_is_complete(&clipboard.read_snapshot().unwrap()));
}

#[test]
#[ignore = "Mutates the real clipboard; run only on a disposable interactive Windows desktop"]
fn native_image_stage_returns_the_exact_gdi_raster_fingerprint_representation() {
    let image = image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(
        20,
        15,
        image::Rgba([55, 88, 123, 200]),
    ));
    let source = desktop_platform::images::png_data_url(&image).unwrap();
    let clipboard = SystemClipboard::new().unwrap();
    let staged = clipboard
        .stage_item(&clipboard_item(ClipboardType::Image, source, None))
        .unwrap();
    assert_eq!(
        clipboard.observe().unwrap().image.as_deref(),
        Some(staged.content.as_str())
    );
    let payload = HistoryPayload {
        id: "native".into(),
        clip_type: ClipboardType::Image,
        content: staged.content,
        files: None,
    };
    assert!(desktop_platform::images::decode_data_url(&payload.content).is_ok());
}

#[tokio::test]
async fn native_target_adapter_warms_in_process_and_rejects_invalid_handle_without_injecting() {
    let adapter = WindowsTargetAdapter::new();
    adapter.warm().await.unwrap();
    let lease = desktop_contracts::TargetLease {
        id: "invalid".into(),
        generation: 0.0,
        captured_at: 0.0,
        platform: "win32".into(),
        window_id: "invalid".into(),
        process_id: 1.0,
        executable_name: None,
        display_id: "test".into(),
        adapter: "window-keystroke".into(),
        caret_bounds: None,
        display_bounds: None,
    };
    assert!(!adapter.is_valid(&lease).await.unwrap());
    assert!(!adapter.reactivate(&lease).await.unwrap());
    assert_eq!(
        adapter.inject_paste(&lease).await.unwrap(),
        desktop_platform::paste::InjectionResult::Failed
    );
    adapter.dispose().await;
}
