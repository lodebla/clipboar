//! Authorization: which surface may invoke which channel, end to end through the
//! production dispatchers. A forbidden call is `INVALID_IPC_PAYLOAD` and never
//! reaches a controller.
//!
//! Ported from `tests/security/ipc-boundary.test.ts`: "authorizes each surface for
//! exactly the channels its renderer calls" and the "unauthorized window" case of
//! the four hostile inputs (the sender gate `surfaceMayInvoke` of the oracle).
mod invoke_common;

use desktop_contracts::{Channel, DesktopResult, Surface};
use invoke_common::*;
use serde_json::{Value, json};
use std::collections::BTreeSet;

fn is_rejection(result: &DesktopResult<String>) -> bool {
    matches!(result, Err(error) if error.code == "INVALID_IPC_PAYLOAD" && error.message == "Invalid IPC payload")
}

/// A valid request of `channel` for `surface` (the overlay state request names
/// the caller's own overlay).
fn request_for(surface: Surface, channel: Channel) -> Value {
    match (channel, surface) {
        (Channel::OverlayGetState, Surface::Armory) => json!({ "surface": "quick-armory" }),
        _ => valid_request(channel),
    }
}

/// The channels `surface` can reach end to end. Forbidden attempts are checked
/// to be clean rejections that touch no controller.
async fn reachable(harness: &Harness, surface: Surface) -> BTreeSet<&'static str> {
    let mut reachable = BTreeSet::new();
    for channel in Channel::ALL {
        harness.mock.clear();
        let result = harness
            .call(surface, *channel, &request_for(surface, *channel))
            .await;
        if result.is_ok() {
            assert_eq!(harness.mock.calls().len(), 1, "{}", channel.as_str());
            reachable.insert(channel.as_str());
        } else {
            assert!(is_rejection(&result), "{}: {result:?}", channel.as_str());
            assert!(
                harness.mock.calls().is_empty(),
                "{}: a rejected call reached a controller",
                channel.as_str()
            );
        }
    }
    reachable
}

fn names(channels: &[Channel]) -> BTreeSet<&'static str> {
    channels.iter().map(|c| c.as_str()).collect()
}

#[tokio::test]
async fn invoke_armory_may_invoke_exactly_its_ten_channels() {
    let harness = Harness::new();
    assert_eq!(
        reachable(&harness, Surface::Armory).await,
        names(&[
            Channel::HistoryGetArmorySession,
            Channel::HistoryGetThumbnail,
            Channel::HistoryGetFileAvailability,
            Channel::HistoryGetLinkPreview,
            Channel::HistoryGetAppIcon,
            Channel::PasteExecute,
            Channel::OverlayHideArmory,
            Channel::OverlayGetState,
            Channel::SettingsGetShared,
            Channel::SyncGetStatus,
        ])
    );
}

#[tokio::test]
async fn invoke_tooltip_and_settings_reach_their_channels_and_not_each_others() {
    let harness = Harness::new();
    let tooltip = reachable(&harness, Surface::Tooltip).await;
    let settings = reachable(&harness, Surface::Settings).await;
    let armory = reachable(&harness, Surface::Armory).await;

    for channel in [
        Channel::HistoryGetArmorySession,
        Channel::OverlayHideArmory,
        Channel::CryptoLock,
        Channel::CryptoRotatePassphrase,
        Channel::CryptoUnlockRecovery,
        Channel::CryptoPrepareEncryption,
        Channel::CryptoEnableEncryption,
        Channel::CryptoResetPassphrase,
        Channel::HistoryClear,
        Channel::HistoryExport,
        Channel::HistoryImport,
        Channel::DiagnosticsExport,
        Channel::PairingApprove,
        Channel::PairingRevoke,
        Channel::SettingsReset,
    ] {
        assert!(!tooltip.contains(channel.as_str()), "tooltip: {}", channel.as_str());
    }
    for channel in [
        Channel::PasteExecute,
        Channel::ClipboardCopyItem,
        Channel::ClipboardCopyItems,
        Channel::ClipboardPasteItems,
        Channel::OverlayHideTooltip,
        Channel::OverlayGetState,
        Channel::HistoryGetPayload,
        Channel::HistoryGetLinkPreview,
        Channel::ShellOpenLink,
        Channel::HistoryDeleteItems,
    ] {
        assert!(!settings.contains(channel.as_str()), "settings: {}", channel.as_str());
    }
    for channel in [
        Channel::CryptoPrepareEncryption,
        Channel::CryptoEnableEncryption,
        Channel::CryptoResetPassphrase,
    ] {
        assert!(settings.contains(channel.as_str()), "settings: {}", channel.as_str());
        assert!(!armory.contains(channel.as_str()), "armory: {}", channel.as_str());
    }
    assert!(tooltip.contains(Channel::HistoryQuery.as_str()));
    assert!(tooltip.contains(Channel::HistoryStartImageDrag.as_str()));
    assert!(!settings.contains(Channel::HistoryStartImageDrag.as_str()));
    assert!(!armory.contains(Channel::HistoryStartImageDrag.as_str()));
    assert!(tooltip.contains(Channel::TooltipSetPreviewOpen.as_str()));
    assert!(!settings.contains(Channel::TooltipSetPreviewOpen.as_str()));
    assert!(!armory.contains(Channel::TooltipSetPreviewOpen.as_str()));
    // Preview editing, snippet tags and OCR are Tooltip-only; source-app icons serve both overlays.
    for channel in [
        Channel::HistorySetOcrText,
        Channel::HistoryReplaceContent,
        Channel::HistoryAddDerivedImage,
        Channel::HistorySetSnippetTag,
        Channel::HistoryGetBySnippetTag,
    ] {
        assert!(tooltip.contains(channel.as_str()), "tooltip: {}", channel.as_str());
        assert!(!settings.contains(channel.as_str()), "settings: {}", channel.as_str());
        assert!(!armory.contains(channel.as_str()), "armory: {}", channel.as_str());
    }
    assert!(armory.contains(Channel::HistoryGetAppIcon.as_str()));
    assert!(settings.contains(Channel::PairingApprove.as_str()));
    for channel in [
        Channel::SettingsPickIgnoredAppExecutable,
        Channel::SettingsGetIgnoredAppIcon,
    ] {
        assert!(settings.contains(channel.as_str()), "settings: {}", channel.as_str());
        assert!(!tooltip.contains(channel.as_str()), "tooltip: {}", channel.as_str());
        assert!(!armory.contains(channel.as_str()), "armory: {}", channel.as_str());
    }
}

#[tokio::test]
async fn invoke_every_channel_is_reachable_from_some_surface() {
    let harness = Harness::new();
    let mut union = BTreeSet::new();
    for surface in [
        Surface::Tooltip,
        Surface::Armory,
        Surface::Settings,
        Surface::ProfileSetup,
    ] {
        union.extend(reachable(&harness, surface).await);
    }
    let all: BTreeSet<&str> = Channel::ALL.iter().map(|c| c.as_str()).collect();
    assert_eq!(union, all, "a channel nobody may call is dead");
}

#[tokio::test]
async fn invoke_ocr_runtime_reaches_nothing() {
    let harness = Harness::new();
    assert!(reachable(&harness, Surface::OcrRuntime).await.is_empty());
    // Not even through the setup dispatcher.
    for channel in [Channel::SetupGenerateRecoveryKey, Channel::SetupCreateProfile] {
        let result = harness
            .setup
            .invoke(Surface::OcrRuntime, channel, &text(&valid_request(channel)))
            .await;
        assert!(is_rejection(&result), "{}", channel.as_str());
    }
    assert!(harness.mock.calls().is_empty());
}

#[tokio::test]
async fn invoke_setup_channels_are_unreachable_through_the_regular_dispatcher() {
    let harness = Harness::new();
    for surface in SURFACES {
        for channel in [Channel::SetupGenerateRecoveryKey, Channel::SetupCreateProfile] {
            let result = harness
                .dispatcher
                .invoke(surface, channel, &text(&valid_request(channel)))
                .await;
            assert!(is_rejection(&result), "{surface:?} {}", channel.as_str());
        }
    }
    assert!(harness.mock.calls().is_empty());
}

#[tokio::test]
async fn invoke_setup_dispatcher_serves_only_the_profile_setup_surface_and_channels() {
    let harness = Harness::new();
    for surface in SURFACES {
        for channel in Channel::ALL {
            harness.mock.clear();
            let result = harness
                .setup
                .invoke(surface, *channel, &text(&request_for(surface, *channel)))
                .await;
            let served = surface == Surface::ProfileSetup && is_setup(*channel);
            assert_eq!(result.is_ok(), served, "{surface:?} {}", channel.as_str());
            if served {
                assert_eq!(harness.mock.calls().len(), 1);
            } else {
                assert!(is_rejection(&result), "{surface:?} {}", channel.as_str());
                assert!(harness.mock.calls().is_empty());
            }
        }
    }
}

// ipc-boundary: "Overlay state only for the caller's own overlay".
#[tokio::test]
async fn invoke_overlay_state_is_served_only_for_the_callers_own_overlay() {
    let harness = Harness::new();
    let asks = |surface: &'static str| json!({ "surface": surface });
    let cases = [
        (Surface::Tooltip, "tooltip", true),
        (Surface::Tooltip, "quick-armory", false),
        (Surface::Armory, "quick-armory", true),
        (Surface::Armory, "tooltip", false),
    ];
    for (caller, requested, allowed) in cases {
        harness.mock.clear();
        let result = harness
            .call(caller, Channel::OverlayGetState, &asks(requested))
            .await;
        assert_eq!(result.is_ok(), allowed, "{caller:?} asks about {requested}");
        assert_eq!(harness.mock.calls().len(), usize::from(allowed));
        if !allowed {
            assert!(is_rejection(&result));
        }
    }
    // The settings window has no overlay of its own at all.
    for requested in ["tooltip", "quick-armory"] {
        let result = harness
            .call(Surface::Settings, Channel::OverlayGetState, &asks(requested))
            .await;
        assert!(is_rejection(&result), "settings asks about {requested}");
    }
}
