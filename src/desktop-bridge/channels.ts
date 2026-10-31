/**
 * Frozen desktop IPC surface.
 *
 * REQUEST channels are the fixed command endpoints of the native backend (each
 * one maps to a single snake-case Tauri command, `history:query` ->
 * `history_query`): every renderer call is validated before it is sent and
 * every reply is validated before it is handed back to the renderer.
 *
 * EVENT channels are backend-to-renderer invalidations; renderers subscribe
 * through the fixed `on*` methods of `window.clipboardDesktop` only.
 */
export const DESKTOP_IPC_CHANNELS = {
  historyQuery: "history:query",
  historyGetPayload: "history:get-payload",
  historyGetLinkPreview: "history:get-link-preview",
  historyGetThumbnail: "history:get-thumbnail",
  historyStartImageDrag: "history:start-image-drag",
  historyDeleteItems: "history:delete-items",
  historyRestoreDelete: "history:restore-delete",
  historySetPinned: "history:set-pinned",
  historyUpdateLanguage: "history:update-language",
  historySetOcrText: "history:set-ocr-text",
  historyReplaceContent: "history:replace-content",
  historyAddDerivedImage: "history:add-derived-image",
  historySetSnippetTag: "history:set-snippet-tag",
  historyGetBySnippetTag: "history:get-by-snippet-tag",
  historyGetAppIcon: "history:get-app-icon",
  historyGetFileAvailability: "history:get-file-availability",
  historyGetQuickSlots: "history:get-quick-slots",
  historyAssignQuickSlot: "history:assign-quick-slot",
  historyRemoveQuickSlot: "history:remove-quick-slot",
  historyGetArmorySession: "history:get-armory-session",
  settingsGetShared: "settings:get-shared",
  settingsUpdateShared: "settings:update-shared",
  settingsGetDesktop: "settings:get-desktop",
  settingsUpdateDesktop: "settings:update-desktop",
  settingsPickIgnoredAppExecutable: "settings:pick-ignored-app-executable",
  settingsGetIgnoredAppIcon: "settings:get-ignored-app-icon",
  pasteExecute: "paste:execute",
  clipboardCopyItem: "clipboard:copy-item",
  clipboardCopyItems: "clipboard:copy-items",
  clipboardPasteItems: "clipboard:paste-items",
  shellOpenLink: "shell:open-link",
  overlayHideTooltip: "overlay:hide-tooltip",
  tooltipSetPreviewOpen: "tooltip:set-preview-open",
  overlayHideArmory: "overlay:hide-armory",
  overlayGetState: "overlay:get-state",
  overlayOpenSettings: "overlay:open-settings",
  cryptoGetStatus: "crypto:get-status",
  cryptoUnlock: "crypto:unlock",
  cryptoLock: "crypto:lock",
  cryptoUnlockRecovery: "crypto:unlock-recovery",
  cryptoRotatePassphrase: "crypto:rotate-passphrase",
  cryptoPrepareEncryption: "crypto:prepare-encryption",
  cryptoEnableEncryption: "crypto:enable-encryption",
  cryptoResetPassphrase: "crypto:reset-passphrase",
  settingsReset: "settings:reset",
  historyClear: "history:clear",
  historyExport: "history:export",
  historyImport: "history:import",
  diagnosticsGet: "diagnostics:get",
  diagnosticsExport: "diagnostics:export",
  syncGetStatus: "sync:get-status",
  pairingGetState: "pairing:get-state",
  pairingStart: "pairing:start",
  pairingCancel: "pairing:cancel",
  pairingApprove: "pairing:approve",
  pairingReject: "pairing:reject",
  pairingRevoke: "pairing:revoke",
  onboardingGetState: "onboarding:get-state",
  onboardingComplete: "onboarding:complete",
} as const;

/**
 * First-run profile setup (Phase A). Authorized only while the setup window
 * is active, before the runtime (and its IPC surface) starts.
 */
export const SETUP_IPC_CHANNELS = {
  generateRecoveryKey: "setup:generate-recovery-key",
  createProfile: "setup:create-profile",
} as const;

export const DESKTOP_IPC_EVENTS = {
  historyInvalidated: "history:invalidated",
  quickArmoryInvalidated: "quick-armory:invalidated",
  settingsInvalidated: "settings:invalidated",
  lockStateChanged: "lock-state:changed",
  syncStatusChanged: "sync-status:changed",
  overlayStateChanged: "overlay-state:changed",
  pairingChanged: "pairing:changed",
} as const;

export type DesktopIpcChannel =
  (typeof DESKTOP_IPC_CHANNELS)[keyof typeof DESKTOP_IPC_CHANNELS];

export type SetupIpcChannel =
  (typeof SETUP_IPC_CHANNELS)[keyof typeof SETUP_IPC_CHANNELS];

export type DesktopIpcEvent =
  (typeof DESKTOP_IPC_EVENTS)[keyof typeof DESKTOP_IPC_EVENTS];
