// The literal table of the fixed IPC commands.
//
// One row per renderer channel, `command_name => Channel variant`, in contract
// order. `build.rs` includes this file to declare the commands to Tauri's ACL
// (so every command needs an `allow-<command>` permission), and `commands.rs`
// expands the same table into the `#[tauri::command]` functions, the handler and
// the exhaustive channel check. A command can therefore never exist in one of
// them without the others, and a channel added to the contracts without a row
// here fails to compile.
//
// The file only defines a macro and a constant: it is compiled both as part of
// the library and, through `include!`, by the build script (so it uses plain
// comments: an included file cannot start with inner doc comments).

/// Calls `$callback! { command => Variant, ... }` with every renderer command.
macro_rules! command_table {
    ($callback:ident) => {
        $callback! {
            history_query => HistoryQuery,
            history_get_payload => HistoryGetPayload,
            history_get_link_preview => HistoryGetLinkPreview,
            history_get_thumbnail => HistoryGetThumbnail,
            history_start_image_drag => HistoryStartImageDrag,
            history_delete_items => HistoryDeleteItems,
            history_restore_delete => HistoryRestoreDelete,
            history_set_pinned => HistorySetPinned,
            history_update_language => HistoryUpdateLanguage,
            history_set_ocr_text => HistorySetOcrText,
            history_replace_content => HistoryReplaceContent,
            history_add_derived_image => HistoryAddDerivedImage,
            history_set_snippet_tag => HistorySetSnippetTag,
            history_get_by_snippet_tag => HistoryGetBySnippetTag,
            history_get_app_icon => HistoryGetAppIcon,
            history_get_file_availability => HistoryGetFileAvailability,
            history_get_quick_slots => HistoryGetQuickSlots,
            history_assign_quick_slot => HistoryAssignQuickSlot,
            history_remove_quick_slot => HistoryRemoveQuickSlot,
            history_get_armory_session => HistoryGetArmorySession,
            settings_get_shared => SettingsGetShared,
            settings_update_shared => SettingsUpdateShared,
            settings_get_desktop => SettingsGetDesktop,
            settings_update_desktop => SettingsUpdateDesktop,
            settings_pick_ignored_app_executable => SettingsPickIgnoredAppExecutable,
            settings_get_ignored_app_icon => SettingsGetIgnoredAppIcon,
            paste_execute => PasteExecute,
            clipboard_copy_item => ClipboardCopyItem,
            clipboard_copy_items => ClipboardCopyItems,
            clipboard_paste_items => ClipboardPasteItems,
            shell_open_link => ShellOpenLink,
            overlay_hide_tooltip => OverlayHideTooltip,
            tooltip_set_preview_open => TooltipSetPreviewOpen,
            overlay_hide_armory => OverlayHideArmory,
            overlay_get_state => OverlayGetState,
            overlay_open_settings => OverlayOpenSettings,
            crypto_get_status => CryptoGetStatus,
            crypto_unlock => CryptoUnlock,
            crypto_lock => CryptoLock,
            crypto_unlock_recovery => CryptoUnlockRecovery,
            crypto_rotate_passphrase => CryptoRotatePassphrase,
            crypto_prepare_encryption => CryptoPrepareEncryption,
            crypto_enable_encryption => CryptoEnableEncryption,
            crypto_reset_passphrase => CryptoResetPassphrase,
            settings_reset => SettingsReset,
            history_clear => HistoryClear,
            history_export => HistoryExport,
            history_import => HistoryImport,
            diagnostics_get => DiagnosticsGet,
            diagnostics_export => DiagnosticsExport,
            sync_get_status => SyncGetStatus,
            pairing_get_state => PairingGetState,
            pairing_start => PairingStart,
            pairing_cancel => PairingCancel,
            pairing_approve => PairingApprove,
            pairing_reject => PairingReject,
            pairing_revoke => PairingRevoke,
            onboarding_get_state => OnboardingGetState,
            onboarding_complete => OnboardingComplete,
            setup_generate_recovery_key => SetupGenerateRecoveryKey,
            setup_create_profile => SetupCreateProfile,
        }
    };
}

/// Fixed commands that are not renderer channels. Each is declared to the ACL
/// like the channel commands and granted to exactly one window by its
/// capability; add a name here together with its `#[tauri::command]`.
pub const PRIVATE_COMMANDS: &[&str] = &["ocr_complete"];
