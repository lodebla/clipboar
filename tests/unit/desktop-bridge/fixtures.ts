import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";
import { DESKTOP_IPC_CHANNELS as CHANNELS } from "../../../src/desktop-bridge/channels";

/** Shared fixtures of the desktop bridge suites. */

export const INVALID_IPC_PAYLOAD = { code: "INVALID_IPC_PAYLOAD" };

/** The command Rust derives from a channel (`Channel::command_name`). */
export function commandOf(channel: string): string {
  return channel.replace(/[:-]/g, "_");
}

/** What a void or absent value looks like on the wire: the fixed JSON text `null`. */
export function wireReply(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value);
}

export const VALID_QUERY = {
  clientId: "tooltip",
  token: 1,
  query: "",
  category: "all",
  filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
  offset: 0,
  limit: 30,
};

export const VALID_PASTE_REQUEST = {
  itemId: "clip-1",
  source: "quick-armory",
};

export const VALID_SHARED_SETTINGS = {
  historyLimit: 200,
  retentionDays: 30,
  tooltipDensity: "compact",
  themeName: "midnight",
  categoryRules: [],
  armoryMode: "chronological",
  armoryHistoryLimit: 9,
  armorySize: "standard",
  dateFormat: "relative",
  showAbsoluteDateInDetail: true,
  linkPreviews: false,
  ocrEnabled: true,
  colorCategory: false,
  multiPasteSeparator: "newline",
};

const HISTORY_MUTATION = { revision: 2, reason: "pin", ids: ["clip-1"] };

export const PAIRING_STATE = {
  available: true,
  desktopFingerprint: "ABCD-EFGH-JKLM-NPQR",
  code: { code: "ABCDEFGH", expiresAt: 120000 },
  pending: [{ pairingId: "browser_123", label: "Firefox", fingerprint: "ABCD-EFGH-JKLM-NPQR", expiresAt: 120000 }],
  paired: [{ pairingId: "browser_456", label: "Chrome", fingerprint: "ABCD-EFGH-JKLM-NPQR", pairedAt: 1000 }],
};

/** A valid reply for every command method; `undefined` marks the void commands. */
export const VALID_RESPONSES: Record<string, unknown> = {
  queryHistory: {
    success: true,
    items: [],
    revision: 1,
    token: 1,
    hasMore: false,
    reset: true,
    facets: { tabCounts: {}, languages: [], apps: [], formats: [] },
  },
  getPayload: {
    success: true,
    payload: { id: "clip-1", type: "text", content: "hello" },
  },
  getThumbnail: { success: true, id: "clip-1", state: "missing" },
  startImageDrag: undefined,
  getLinkPreview: null,
  deleteItems: { revision: 2, reason: "delete", ids: ["clip-1"], undoToken: "undo-1" },
  restoreDelete: { revision: 3, reason: "restore", ids: ["clip-1"] },
  setPinned: HISTORY_MUTATION,
  updateLanguage: { revision: 2, reason: "update-language", ids: ["clip-1"] },
  setOcrText: { revision: 2, reason: "update-ocr", ids: ["clip-1"] },
  addDerivedImage: { revision: 2, reason: "add", ids: ["image-new"] },
  replaceItemContent: {
    revision: 3,
    reason: "replace-content",
    ids: ["clip-1", "clip-2"],
    replacement: { from: "clip-1", to: "clip-2" },
    undoToken: "undo-3",
    expiresAt: 9000,
  },
  setSnippetTag: { revision: 2, reason: "update-snippet", ids: ["clip-1"] },
  getItemBySnippetTag: {
    id: "clip-1",
    timestamp: 1,
    type: "text",
    content: "Saluti",
    isPinned: false,
    source: "extension",
    snippetTag: "firma",
  },
  getAppIcon: "data:image/png;base64,iVBORw0KGgo=",
  getFileAvailability: false,
  getQuickSlots: [],
  assignQuickSlot: { success: true, slots: [] },
  removeQuickSlot: { success: true, slots: [] },
  getArmorySession: { mode: "chronological", entries: [], lanes: [], slots: [], selectedId: null },
  getSharedSettings: VALID_SHARED_SETTINGS,
  updateSharedSettings: VALID_SHARED_SETTINGS,
  getDesktopSettings: createDefaultDesktopSettings(),
  updateDesktopSettings: createDefaultDesktopSettings(),
  pickIgnoredAppExecutable: "C:/Apps/editor.exe",
  getIgnoredAppIcon: "data:image/png;base64,aWNvbg==",
  paste: { status: "confirmed", copied: true, injected: true, adapter: "window-keystroke" },
  copyItem: {
    status: "copied-only",
    copied: true,
    injected: false,
    adapter: "window-keystroke",
    diagnosticCode: "copy.requested",
  },
  copyItems: {
    status: "copied-only",
    copied: true,
    injected: false,
    adapter: "window-keystroke",
    diagnosticCode: "copy.requested",
  },
  pasteItems: { status: "confirmed", copied: true, injected: true, adapter: "window-keystroke" },
  openLink: { success: true },
  hideTooltip: undefined,
  setPreviewOpen: undefined,
  hideArmory: undefined,
  getOverlayState: { surface: "tooltip", visible: true, target: null, pasteWarmup: null },
  openSettings: undefined,
  getCryptoStatus: { mode: "plain", locked: false, keyVersion: 0 },
  unlockWithPassphrase: { success: true, mode: "plain", keyVersion: 0 },
  lock: undefined,
  getSyncStatus: "offline",
  unlockWithRecoveryKey: { success: true, mode: "encrypted", keyVersion: 1 },
  rotatePassphrase: { success: true },
  prepareEncryption: "ABCDE-FGHJK",
  enableEncryption: { success: true },
  resetPassphrase: { success: true },
  resetSettings: undefined,
  clearHistory: { revision: 3, reason: "delete", ids: ["clip-1"], undoToken: "undo-2" },
  exportHistory: '{"format":"clipboard-manager-history","version":1,"items":[]}',
  importHistory: { imported: 2, skipped: 1 },
  getDiagnostics: { version: "0.7.21", events: [] },
  exportDiagnostics: '{"version":"0.7.21"}',
  getPairingState: PAIRING_STATE,
  startPairing: PAIRING_STATE.code,
  cancelPairing: undefined,
  approvePairing: PAIRING_STATE,
  rejectPairing: PAIRING_STATE,
  revokePairing: PAIRING_STATE,
  generateRecoveryKey: "ABCDE-FGHJK",
  createProfile: { success: true },
  getOnboardingState: {
    active: true,
    completedAt: null,
    browserPairing: "pending",
    profileMode: "encrypted",
    launchAtLogin: true,
    shortcuts: { toggleTooltip: "Alt+V", toggleArmory: "Alt+K", pauseWatcher: "Alt+P" },
    shortcutConflicts: [],
    directPaste: false,
  },
  completeOnboarding: undefined,
};

/**
 * [method, renderer arguments, bound channel, expected request].
 * `expectedRequest === null` marks the no-argument commands, which send the
 * empty object.
 */
export const METHOD_BINDINGS: Array<[string, unknown[], string, unknown]> = [
  ["queryHistory", [VALID_QUERY], "history:query", VALID_QUERY],
  ["getPayload", ["clip-1"], "history:get-payload", { id: "clip-1" }],
  ["getThumbnail", ["clip-1"], "history:get-thumbnail", { id: "clip-1" }],
  ["startImageDrag", ["clip-1"], "history:start-image-drag", { id: "clip-1" }],
  ["getLinkPreview", ["clip-1"], "history:get-link-preview", { itemId: "clip-1" }],
  ["deleteItems", [["clip-1", "clip-2"]], "history:delete-items", { ids: ["clip-1", "clip-2"] }],
  ["restoreDelete", ["undo-1"], "history:restore-delete", { undoToken: "undo-1" }],
  ["setPinned", ["clip-1", true], "history:set-pinned", { id: "clip-1", isPinned: true }],
  ["updateLanguage", ["clip-1", "en"], "history:update-language", { id: "clip-1", language: "en" }],
  ["setOcrText", ["clip-1", "Fattura"], "history:set-ocr-text", { id: "clip-1", text: "Fattura" }],
  ["replaceItemContent", ["clip-1", "nuovo"], "history:replace-content", { id: "clip-1", content: "nuovo" }],
  ["addDerivedImage", ["data:image/png;base64,YQ=="], "history:add-derived-image", { dataUrl: "data:image/png;base64,YQ==" }],
  ["setSnippetTag", ["clip-1", "Firma"], "history:set-snippet-tag", { id: "clip-1", tag: "firma" }],
  ["getItemBySnippetTag", ["FIRMA"], "history:get-by-snippet-tag", { tag: "firma" }],
  ["getAppIcon", ["C:/Windows/notepad.exe"], "history:get-app-icon", { executable: "C:/Windows/notepad.exe" }],
  ["getFileAvailability", ["clip-1"], "history:get-file-availability", { id: "clip-1" }],
  ["getQuickSlots", [], "history:get-quick-slots", null],
  ["assignQuickSlot", [3, "clip-1", false], "history:assign-quick-slot", { slot: 3, itemId: "clip-1", replace: false }],
  ["removeQuickSlot", [3], "history:remove-quick-slot", { slot: 3 }],
  ["getArmorySession", [], "history:get-armory-session", null],
  ["getSharedSettings", [], "settings:get-shared", null],
  ["updateSharedSettings", [{ themeName: "nord" }], "settings:update-shared", { themeName: "nord" }],
  ["getDesktopSettings", [], "settings:get-desktop", null],
  ["updateDesktopSettings", [{ watcherPaused: true }], "settings:update-desktop", { watcherPaused: true }],
  ["pickIgnoredAppExecutable", [], "settings:pick-ignored-app-executable", null],
  ["getIgnoredAppIcon", ["editor.exe"], "settings:get-ignored-app-icon", { executable: "editor.exe" }],
  ["paste", [VALID_PASTE_REQUEST], "paste:execute", VALID_PASTE_REQUEST],
  ["copyItem", [VALID_PASTE_REQUEST], "clipboard:copy-item", VALID_PASTE_REQUEST],
  [
    "copyItems",
    [{ itemIds: ["clip-1", "clip-2"], source: "tooltip" }],
    "clipboard:copy-items",
    { itemIds: ["clip-1", "clip-2"], source: "tooltip" },
  ],
  [
    "pasteItems",
    [{ itemIds: ["clip-2", "clip-1"], source: "tooltip", separator: "none" }],
    "clipboard:paste-items",
    { itemIds: ["clip-2", "clip-1"], source: "tooltip", separator: "none" },
  ],
  ["openLink", ["clip-1"], "shell:open-link", { itemId: "clip-1" }],
  ["hideTooltip", [], "overlay:hide-tooltip", null],
  ["setPreviewOpen", [true], "tooltip:set-preview-open", { open: true }],
  ["hideArmory", [], "overlay:hide-armory", null],
  ["getOverlayState", ["tooltip"], "overlay:get-state", { surface: "tooltip" }],
  ["openSettings", [], "overlay:open-settings", null],
  ["getCryptoStatus", [], "crypto:get-status", null],
  ["unlockWithPassphrase", ["passphrase"], "crypto:unlock", { passphrase: "passphrase" }],
  ["lock", [], "crypto:lock", null],
  ["getSyncStatus", [], "sync:get-status", null],
  ["unlockWithRecoveryKey", ["RK-1"], "crypto:unlock-recovery", { recoveryKey: "RK-1" }],
  [
    "rotatePassphrase",
    ["old secret", "new secret"],
    "crypto:rotate-passphrase",
    { currentPassphrase: "old secret", nextPassphrase: "new secret" },
  ],
  ["prepareEncryption", [], "crypto:prepare-encryption", null],
  ["enableEncryption", ["new secret", "ABCDE-FGHJK"], "crypto:enable-encryption", { passphrase: "new secret", recoveryConfirmation: "ABCDE-FGHJK" }],
  ["resetPassphrase", ["ABCDE-FGHJK", "new secret"], "crypto:reset-passphrase", { recoveryKey: "ABCDE-FGHJK", nextPassphrase: "new secret" }],
  ["resetSettings", [], "settings:reset", null],
  ["clearHistory", [], "history:clear", null],
  ["exportHistory", [], "history:export", null],
  ["importHistory", ['{"items":[]}'], "history:import", { json: '{"items":[]}' }],
  ["getDiagnostics", [], "diagnostics:get", null],
  ["exportDiagnostics", [], "diagnostics:export", null],
  ["getPairingState", [], "pairing:get-state", null],
  ["startPairing", [], "pairing:start", null],
  ["cancelPairing", [], "pairing:cancel", null],
  ["approvePairing", ["browser_123"], "pairing:approve", { pairingId: "browser_123" }],
  ["rejectPairing", ["browser_123"], "pairing:reject", { pairingId: "browser_123" }],
  ["revokePairing", ["browser_456"], "pairing:revoke", { pairingId: "browser_456" }],
  ["generateRecoveryKey", [], "setup:generate-recovery-key", null],
  [
    "createProfile",
    [{ mode: "encrypted", passphrase: "long passphrase", recoveryConfirmation: "ABCDE-FGHJK" }],
    "setup:create-profile",
    { mode: "encrypted", passphrase: "long passphrase", recoveryConfirmation: "ABCDE-FGHJK" },
  ],
  ["getOnboardingState", [], "onboarding:get-state", null],
  ["completeOnboarding", ["postponed"], "onboarding:complete", { browserPairing: "postponed" }],
];

/** Commands whose reply is the fixed null, normalized to `undefined`. */
export const VOID_METHODS = [
  "startImageDrag",
  "hideTooltip",
  "setPreviewOpen",
  "hideArmory",
  "openSettings",
  "lock",
  "resetSettings",
  "cancelPairing",
  "completeOnboarding",
];

/** Commands whose valid reply may be the JSON `null`. */
export const NULLABLE_METHODS = [
  "getLinkPreview",
  "getItemBySnippetTag",
  "getAppIcon",
  "pickIgnoredAppExecutable",
  "getIgnoredAppIcon",
];

export const COMMAND_METHODS = METHOD_BINDINGS.map(([method]) => method);

/** [method, event name, a valid payload]. */
export const EVENT_BINDINGS: Array<[string, string, unknown]> = [
  ["onHistoryInvalidated", "history:invalidated", { type: "history-invalidated", revision: 3 }],
  ["onQuickArmoryInvalidated", "quick-armory:invalidated", { type: "quick-armory-invalidated" }],
  ["onSettingsInvalidated", "settings:invalidated", { type: "settings-invalidated", namespace: "shared" }],
  ["onLockStateChanged", "lock-state:changed", { type: "lock-state-changed", locked: true }],
  ["onSyncStatusChanged", "sync-status:changed", { type: "sync-status-changed", status: "live" }],
  [
    "onOverlayStateChanged",
    "overlay-state:changed",
    {
      type: "overlay-state-changed",
      state: {
        surface: "tooltip",
        visible: true,
        target: { label: "notepad.exe", adapter: "window-keystroke", capturedAt: 5 },
        pasteWarmup: null,
      },
    },
  ],
  ["onPairingChanged", "pairing:changed", { type: "pairing-changed" }],
];

export const EVENT_METHODS = EVENT_BINDINGS.map(([method]) => method);

/** Rich valid replies: [method, reply]. */
export const RICH_VALID_REPLIES: Array<[string, unknown]> = [
  [
    "queryHistory",
    {
      success: true,
      items: [
        { id: "img", timestamp: 1, type: "image", isPinned: false, source: "desktop", preview: "", hasPayload: true, thumbnailState: "ready", ocrText: "Fattura", sourceApp: { name: "Paint", executable: "C:/Windows/mspaint.exe", windowTitle: "bozza.png" } },
        { id: "files", timestamp: 2, type: "file", isPinned: false, source: "desktop", preview: "C:/a.txt", hasPayload: true, thumbnailState: "missing", files: [{ path: "C:/a.txt", name: "a.txt", size: 3, extension: "txt", preview: { kind: "text", text: "abc" } }] },
        { id: "tag", timestamp: 3, type: "text", isPinned: false, source: "extension", preview: "Saluti", hasPayload: true, thumbnailState: "missing", snippetTag: "firma", positionId: "c-original-id" },
      ],
      revision: 1,
      token: 1,
      hasMore: false,
      reset: true,
      facets: { tabCounts: {}, languages: [], apps: [], formats: [] },
    },
  ],
  [
    "getPayload",
    { success: true, payload: { id: "f", type: "file", content: "C:/a.txt\nC:/b.png", files: [{ path: "C:/a.txt", name: "a.txt", size: 3, extension: "txt" }, { path: "C:/b.png", name: "b.png", size: 9, extension: "png", preview: { kind: "image" } }] } },
  ],
  [
    "getArmorySession",
    {
      mode: "chronological",
      entries: [{
        id: "clip",
        timestamp: 1,
        type: "text",
        preview: "Saluti",
        isPinned: false,
        sourceApp: { name: "Editor", executable: "C:/Apps/editor.exe", windowTitle: "draft.txt" },
      }],
      lanes: [],
      slots: [],
      selectedId: "clip",
    },
  ],
  ["getItemBySnippetTag", null],
  ["getAppIcon", null],
  ["unlockWithRecoveryKey", { success: false, error: "WRONG_RECOVERY_KEY" }],
  ["rotatePassphrase", { success: false, error: "PASSPHRASE_INVALID" }],
  ["getSyncStatus", "live"],
];

/** [channel, unsupported reply]: each must be rejected instead of forwarded. */
export const REJECTED_RESPONSES: Array<[string, unknown]> = [
  [CHANNELS.historyQuery, { success: true, items: [] }],
  [CHANNELS.historyQuery, null],
  [
    CHANNELS.historyGetArmorySession,
    {
      mode: "chronological",
      entries: [{
        id: "clip",
        timestamp: 1,
        type: "text",
        preview: "Saluti",
        isPinned: false,
        sourceApp: { name: "", executable: "C:/Apps/editor.exe" },
      }],
      lanes: [],
      slots: [],
      selectedId: "clip",
    },
  ],
  [CHANNELS.historySetPinned, { revision: 2, reason: "pin" }],
  [CHANNELS.syncGetStatus, "bogus-status"],
  [CHANNELS.cryptoGetStatus, { locked: "yes" }],
  [CHANNELS.cryptoUnlock, { success: true }],
  [CHANNELS.settingsGetShared, { themeName: 42 }],
  [CHANNELS.pairingGetState, { ...PAIRING_STATE, extra: true }],
  [CHANNELS.pairingGetState, { ...PAIRING_STATE, pending: [{ ...PAIRING_STATE.pending[0], fingerprint: "bad" }] }],
  [CHANNELS.pairingApprove, { ...PAIRING_STATE, paired: [{ ...PAIRING_STATE.paired[0], pairedAt: 1.5 }] }],
  [CHANNELS.pairingReject, { ...PAIRING_STATE, code: { code: "bad", expiresAt: 120000 } }],
  [CHANNELS.pairingRevoke, { ...PAIRING_STATE, pending: [{ ...PAIRING_STATE.pending[0], label: "x".repeat(65) }] }],
  [CHANNELS.pairingStart, { code: "ABCDEFGH", expiresAt: -1 }],
  [CHANNELS.historyGetLinkPreview, { url: "" }],
  [
    CHANNELS.historyGetLinkPreview,
    { url: "https://example.com/", icon: "data:image/svg+xml;base64,PHN2Zz4=" },
  ],
  [CHANNELS.historyGetBySnippetTag, { id: "clip-1", timestamp: 1, type: "text", content: "Saluti", isPinned: false, source: "extension" }],
  [CHANNELS.historyGetBySnippetTag, { id: "clip-1", timestamp: 1, type: "text", content: "Saluti", isPinned: false, source: "extension", snippetTag: "Firma" }],
  [CHANNELS.historyGetBySnippetTag, { id: "clip-1", timestamp: 1, type: "text", content: "Saluti", isPinned: false, source: "extension", snippetTag: "firma", ocrText: "only images" }],
  [CHANNELS.historyGetAppIcon, "data:image/svg+xml;base64,PHN2Zz4="],
  [CHANNELS.historyGetAppIcon, `data:image/png;base64,${"A".repeat(70_000)}`],
  [CHANNELS.historySetSnippetTag, { revision: 2, reason: "update-snippet", ids: ["clip-1"], replacement: { from: "clip-1" } }],
  [
    CHANNELS.historyQuery,
    { success: true, items: [{ id: "f", timestamp: 1, type: "text", isPinned: false, source: "desktop", preview: "", hasPayload: true, thumbnailState: "missing", files: [{ path: "C:/a.txt", name: "a.txt", size: 1, extension: "txt" }] }], revision: 1, token: 1, hasMore: false, reset: true, facets: { tabCounts: {}, languages: [], apps: [], formats: [] } },
  ],
  [
    CHANNELS.historyQuery,
    { success: true, items: [{ id: "s", timestamp: 1, type: "text", isPinned: false, source: "desktop", preview: "", hasPayload: true, thumbnailState: "missing", sourceApp: { name: "", executable: "x.exe" } }], revision: 1, token: 1, hasMore: false, reset: true, facets: { tabCounts: {}, languages: [], apps: [], formats: [] } },
  ],
  [
    CHANNELS.historyQuery,
    { success: true, items: [{ id: "i", timestamp: 1, type: "image", isPinned: false, source: "desktop", preview: "", hasPayload: true, thumbnailState: "ready", snippetTag: "logo" }], revision: 1, token: 1, hasMore: false, reset: true, facets: { tabCounts: {}, languages: [], apps: [], formats: [] } },
  ],
  [
    CHANNELS.historyQuery,
    { success: true, items: [{ id: "p", timestamp: 1, type: "text", isPinned: false, source: "desktop", preview: "", hasPayload: true, thumbnailState: "missing", positionId: "" }], revision: 1, token: 1, hasMore: false, reset: true, facets: { tabCounts: {}, languages: [], apps: [], formats: [] } },
  ],
  [
    CHANNELS.historyQuery,
    { success: true, items: [{ id: "f", timestamp: 1, type: "file", isPinned: false, source: "desktop", preview: "C:/a.txt", hasPayload: true, thumbnailState: "missing" }], revision: 1, token: 1, hasMore: false, reset: true, facets: { tabCounts: {}, languages: [], apps: [], formats: [] } },
  ],
  [CHANNELS.historyGetPayload, { success: true, payload: { id: "f", type: "file", content: "C:/a.txt" } }],
  [CHANNELS.historyGetPayload, { success: true, payload: { id: "f", type: "file", content: "C:/other.txt", files: [{ path: "C:/a.txt", name: "a.txt", size: 1, extension: "txt" }] } }],
  [CHANNELS.historyGetPayload, { success: true, payload: { id: "t", type: "text", content: "C:/a.txt", files: [{ path: "C:/a.txt", name: "a.txt", size: 1, extension: "txt" }] } }],
];

/** [method, renderer arguments] that must be refused before anything is sent. */
export const MALFORMED_REQUESTS: Array<[string, unknown[]]> = [
  ["setPinned", [123, true]],
  ["setPinned", ["", true]],
  ["setPinned", ["clip-1", "yes"]],
  ["setPreviewOpen", ["yes"]],
  ["setPreviewOpen", [undefined]],
  ["getPayload", [""]],
  ["getPayload", ["i".repeat(257)]],
  ["restoreDelete", [""]],
  ["deleteItems", ["clip-1"]],
  ["getLinkPreview", [""]],
  ["getLinkPreview", ["x".repeat(513)]],
  ["assignQuickSlot", [99, "clip-1", false]],
  ["assignQuickSlot", [3, "", false]],
  ["queryHistory", [{ ...VALID_QUERY, command: "arbitrary-shell" }]],
  ["queryHistory", [{ ...VALID_QUERY, limit: "all" }]],
  ["updateSharedSettings", [{ themeName: "nord", command: "arbitrary-shell" }]],
  ["updateDesktopSettings", [{ watcherPaused: "yes" }]],
  ["updateDesktopSettings", [{ ignoredApps: [42] }]],
  ["updateLanguage", ["clip-1", 42]],
  ["unlockWithPassphrase", [42]],
  ["unlockWithPassphrase", ["x".repeat(4097)]],
  ["unlockWithRecoveryKey", ["x".repeat(257)]],
  ["enableEncryption", ["x".repeat(4097), "key"]],
  ["enableEncryption", ["secret", "x".repeat(257)]],
  ["resetPassphrase", ["key", "x".repeat(4097)]],
  ["resetPassphrase", ["key", 42]],
  ["resetPassphrase", ["x".repeat(257), "secret"]],
  ["rotatePassphrase", ["old", "x".repeat(4097)]],
  ["rotatePassphrase", ["x".repeat(4097), "secret"]],
  ["paste", [{ ...VALID_PASTE_REQUEST, source: "arbitrary-shell" }]],
  ["paste", [{ ...VALID_PASTE_REQUEST, payload: { id: "clip-1", type: "text", content: "forged" } }]],
  ["paste", [{ ...VALID_PASTE_REQUEST, itemId: "  " }]],
  ["copyItem", [{ ...VALID_PASTE_REQUEST, source: "arbitrary-shell" }]],
  ["approvePairing", ["short"]],
  ["rejectPairing", [42]],
  ["revokePairing", ["browser.456"]],
  ["setOcrText", ["clip-1", "x".repeat(20_001)]],
  ["setOcrText", ["clip-1", 42]],
  ["setOcrText", ["", "ok"]],
  ["replaceItemContent", ["clip-1", ""]],
  ["replaceItemContent", ["clip-1", "   "]],
  ["addDerivedImage", ["data:image/svg+xml;base64,YQ=="]],
  ["setSnippetTag", ["clip-1", "firma mail"]],
  ["setSnippetTag", ["clip-1", " firma"]],
  ["setSnippetTag", ["clip-1", "firma--mail"]],
  ["setSnippetTag", ["clip-1", "a".repeat(33)]],
  ["setSnippetTag", ["clip-1", undefined]],
  ["getItemBySnippetTag", ["-firma"]],
  ["getItemBySnippetTag", ["::firma"]],
  ["getAppIcon", [""]],
  ["getAppIcon", ["a\0.exe"]],
  ["getAppIcon", ["x".repeat(4_097)]],
  ["getFileAvailability", [""]],
  ["getFileAvailability", ["x".repeat(1025)]],
  ["getIgnoredAppIcon", [""]],
  ["getIgnoredAppIcon", ["a\0b"]],
  ["startImageDrag", ["clip\0"]],
  ["getOverlayState", ["settings"]],
  ["createProfile", [{ mode: "encrypted" }]],
  ["completeOnboarding", ["maybe"]],
];
