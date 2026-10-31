import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";
import type { HistoryQuery } from "../../../src/shared/history-query";
import type { PasteExecuteRequest } from "../../../src/shared/paste-contracts";
import {
  DESKTOP_IPC_CHANNELS as CHANNELS,
  DESKTOP_IPC_EVENTS as EVENTS,
} from "../../../src/desktop-bridge/channels";
import { registerDesktopIpcHandlers } from "../../../src-electron/ipc/register-handlers";
import {
  parseDesktopSettingsPatch,
  parseHistoryQueryRequest,
  parseSharedSettingsPatch,
  parseEnableEncryptionRequest,
  parseResetPassphraseRequest,
  parseRotatePassphraseRequest,
  parseProfileChoiceRequest,
  parseCryptoActionResponse,
  parseOverlayStateResponse,
  parseOverlayStateChangedEvent,
} from "../../../src/desktop-bridge/validation";

/**
 * Task 4 acceptance coverage for the main-process side of the typed IPC
 * bridge (AC1): every renderer request that arrives over a request channel
 * is validated before a controller is touched, and every controller response
 * is validated before it is handed back to the renderer. Unknown fields,
 * malformed identifiers, invalid commands, and unsupported response shapes
 * fail closed with a typed INVALID_IPC_PAYLOAD error and never reach a
 * service.
 */


describe("overlay warmup state parser", () => {
  it.each([null, "starting", "ready-next-open"] as const)("accepts the exact four-key state with warmup %s", (pasteWarmup) => {
    const state = { surface: "tooltip", visible: true, target: null, pasteWarmup };
    expect(parseOverlayStateResponse(state)).toEqual(state);
    expect(parseOverlayStateChangedEvent({ type: "overlay-state-changed", state })).toEqual({ type: "overlay-state-changed", state });
  });
  it("rejects missing, extra, and unsupported warmup fields", () => {
    const state = { surface: "tooltip", visible: true, target: null };
    expect(parseOverlayStateResponse(state)).toBeNull();
    expect(parseOverlayStateResponse({ ...state, pasteWarmup: "ready" })).toBeNull();
    expect(parseOverlayStateResponse({ ...state, pasteWarmup: null, extra: true })).toBeNull();
  });
});
const electron = vi.hoisted(() => ({
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn(),
  },
  BrowserWindow: vi.fn(),
}));

vi.mock("electron", () => electron);

const INVALID_IPC_PAYLOAD = { code: "INVALID_IPC_PAYLOAD" };

const VALID_QUERY: HistoryQuery = {
  clientId: "tooltip",
  token: 1,
  query: "",
  category: "all",
  filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
  offset: 0,
  limit: 30,
};

describe("history app and format query validation", () => {
  it("preserves bounded selectors and rejects hostile selectors", () => {
    const filters = { ...VALID_QUERY.filters, app: "/apps/editor", format: "png" };
    expect(parseHistoryQueryRequest({ ...VALID_QUERY, filters })?.filters).toEqual(filters);
    for (const invalid of [
      { app: 42 }, { app: "a\0exe" }, { app: "x".repeat(4097) },
      { format: false }, { format: "a\0" }, { format: "x".repeat(33) },
    ]) expect(parseHistoryQueryRequest({ ...VALID_QUERY, filters: { ...filters, ...invalid } })).toBeNull();
  });
});

const VALID_PASTE_REQUEST: PasteExecuteRequest = {
  itemId: "clip-1",
  source: "quick-armory",
};

const SHARED_SETTINGS = {
  historyLimit: 200,
  retentionDays: 30,
  tooltipDensity: "compact" as const,
  themeName: "midnight" as const,
  categoryRules: [],
  armoryMode: "chronological" as const,
  armoryHistoryLimit: 9,
  armorySize: "standard" as const,
  dateFormat: "relative" as const,
  showAbsoluteDateInDetail: true,
  linkPreviews: false,
  ocrEnabled: true,
  colorCategory: false,
  multiPasteSeparator: "newline" as const,
};

const MUTATION = { revision: 2, reason: "pin" as const, ids: ["clip-1"] };
const PAIRING_STATE = {
  available: true,
  desktopFingerprint: "ABCD-EFGH-JKLM-NPQR",
  code: { code: "ABCDEFGH", expiresAt: 120000 },
  pending: [{ pairingId: "browser_123", label: "Firefox", fingerprint: "ABCD-EFGH-JKLM-NPQR", expiresAt: 120000 }],
  paired: [{ pairingId: "browser_456", label: "Chrome", fingerprint: "ABCD-EFGH-JKLM-NPQR", pairedAt: 1000 }],
};


function createControllers() {
  return {
    history: {
      queryHistory: vi.fn(),
      getPayload: vi.fn(),
      getThumbnail: vi.fn(),
      getLinkPreview: vi.fn(),
      deleteItems: vi.fn(),
      restoreDelete: vi.fn(),
      setPinned: vi.fn(),
      updateLanguage: vi.fn(),
      setOcrText: vi.fn(),
      replaceItemContent: vi.fn(),
      setSnippetTag: vi.fn(),
      getArmorySession: vi.fn(),
      getItemBySnippetTag: vi.fn(),
      getAppIcon: vi.fn(),
      getQuickSlots: vi.fn(),
      assignQuickSlot: vi.fn(),
      removeQuickSlot: vi.fn(),
    },
    settings: {
      getSharedSettings: vi.fn(),
      updateSharedSettings: vi.fn(),
      getDesktopSettings: vi.fn(),
      updateDesktopSettings: vi.fn(),
    },
    paste: { paste: vi.fn() },
    overlays: { hideTooltip: vi.fn(), hideArmory: vi.fn(), setPreviewOpen: vi.fn() },
    crypto: {
      getStatus: vi.fn(),
      unlockWithPassphrase: vi.fn(),
      lock: vi.fn(),
      unlockWithRecoveryKey: vi.fn(),
      rotatePassphrase: vi.fn(),
      prepareEncryption: vi.fn(),
      enableEncryption: vi.fn(),
      resetPassphrase: vi.fn(),
    },
    sync: { getStatus: vi.fn() },
    pairing: {
      getState: vi.fn(),
      start: vi.fn(),
      cancel: vi.fn(),
      approve: vi.fn(),
      reject: vi.fn(),
      revoke: vi.fn(),
    },
  };
}

type Controllers = ReturnType<typeof createControllers>;

/** [channel, valid payload, controller member, expected controller args, valid response] */
const FORWARDING: Array<[string, unknown, unknown[], unknown[], unknown]> = [
  [
    CHANNELS.historyQuery,
    VALID_QUERY,
    ["history", "queryHistory"],
    [VALID_QUERY],
    {
      success: true,
      items: [],
      revision: 1,
      token: 1,
      hasMore: false,
      reset: true,
      facets: { tabCounts: {}, languages: [], apps: [], formats: [] },
    },
  ],
  [CHANNELS.historyGetPayload, { id: "clip-1" }, ["history", "getPayload"], ["clip-1"], { success: true, payload: { id: "clip-1", type: "text", content: "hello" } }],
  [CHANNELS.historyGetPayload, { id: "f" }, ["history", "getPayload"], ["f"], { success: true, payload: { id: "f", type: "file", content: "C:/a.txt\nC:/b.png", files: [{ path: "C:/a.txt", name: "a.txt", size: 3, extension: "txt" }, { path: "C:/b.png", name: "b.png", size: 9, extension: "png", preview: { kind: "image" } }] } }],
  [CHANNELS.historyGetThumbnail, { id: "clip-1" }, ["history", "getThumbnail"], ["clip-1"], { success: true, id: "clip-1", state: "missing" }],
  [CHANNELS.historyGetLinkPreview, { itemId: "clip-1" }, ["history", "getLinkPreview"], ["clip-1"], null],
  [CHANNELS.historyDeleteItems, { ids: ["clip-1", "clip-2"] }, ["history", "deleteItems"], [["clip-1", "clip-2"]], { revision: 2, reason: "delete", ids: ["clip-1", "clip-2"], undoToken: "undo-1" }],
  [CHANNELS.historyRestoreDelete, { undoToken: "undo-1" }, ["history", "restoreDelete"], ["undo-1"], { revision: 3, reason: "restore", ids: ["clip-1"] }],
  [CHANNELS.historySetPinned, { id: "clip-1", isPinned: true }, ["history", "setPinned"], ["clip-1", true], MUTATION],
  [CHANNELS.historyUpdateLanguage, { id: "clip-1", language: "en" }, ["history", "updateLanguage"], ["clip-1", "en"], { revision: 2, reason: "update-language", ids: ["clip-1"] }],
  [CHANNELS.historySetOcrText, { id: "clip-1", text: "Fattura 42" }, ["history", "setOcrText"], ["clip-1", "Fattura 42"], { revision: 2, reason: "update-ocr", ids: ["clip-1"] }],
  [CHANNELS.historyReplaceContent, { id: "clip-1", content: "nuovo testo" }, ["history", "replaceItemContent"], ["clip-1", "nuovo testo"], { revision: 3, reason: "replace-content", ids: ["clip-1", "clip-2"], replacement: { from: "clip-1", to: "clip-2" }, undoToken: "undo-2", expiresAt: 9000 }],
  [CHANNELS.historySetSnippetTag, { id: "clip-1", tag: "firma-mail" }, ["history", "setSnippetTag"], ["clip-1", "firma-mail"], { revision: 2, reason: "update-snippet", ids: ["clip-1"] }],
  [CHANNELS.historySetSnippetTag, { id: "clip-1", tag: null }, ["history", "setSnippetTag"], ["clip-1", null], { revision: 2, reason: "update-snippet", ids: ["clip-1"] }],
  [CHANNELS.historyGetBySnippetTag, { tag: "firma" }, ["history", "getItemBySnippetTag"], ["firma"], { id: "clip-1", timestamp: 1, type: "text", content: "Saluti", isPinned: false, source: "extension", snippetTag: "firma" }],
  [CHANNELS.historyGetBySnippetTag, { tag: "firma" }, ["history", "getItemBySnippetTag"], ["firma"], null],
  [CHANNELS.historyGetAppIcon, { executable: "C:/Windows/notepad.exe" }, ["history", "getAppIcon"], ["C:/Windows/notepad.exe"], "data:image/png;base64,iVBORw0KGgo="],
  [CHANNELS.historyGetAppIcon, { executable: "C:/Windows/notepad.exe" }, ["history", "getAppIcon"], ["C:/Windows/notepad.exe"], null],
  [
    CHANNELS.historyQuery,
    VALID_QUERY,
    ["history", "queryHistory"],
    [VALID_QUERY],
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
    CHANNELS.historyGetArmorySession,
    {},
    ["history", "getArmorySession"],
    [],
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
  [CHANNELS.historyGetQuickSlots, {}, ["history", "getQuickSlots"], [], []],
  [CHANNELS.historyAssignQuickSlot, { slot: 3, itemId: "clip-1", replace: false }, ["history", "assignQuickSlot"], [3, "clip-1", false], { success: true, slots: [] }],
  [CHANNELS.historyRemoveQuickSlot, { slot: 3 }, ["history", "removeQuickSlot"], [3], { success: true, slots: [] }],
  [CHANNELS.settingsGetShared, {}, ["settings", "getSharedSettings"], [], SHARED_SETTINGS],
  [CHANNELS.settingsUpdateShared, { themeName: "nord" }, ["settings", "updateSharedSettings"], [{ themeName: "nord" }], SHARED_SETTINGS],
  [CHANNELS.settingsGetDesktop, {}, ["settings", "getDesktopSettings"], [], createDefaultDesktopSettings()],
  [CHANNELS.settingsUpdateDesktop, { watcherPaused: true }, ["settings", "updateDesktopSettings"], [{ watcherPaused: true }], createDefaultDesktopSettings()],
  [CHANNELS.pasteExecute, VALID_PASTE_REQUEST, ["paste", "paste"], [VALID_PASTE_REQUEST], { status: "confirmed", copied: true, injected: true, adapter: "window-keystroke" }],
  [CHANNELS.overlayHideTooltip, {}, ["overlays", "hideTooltip"], [], undefined],
  [CHANNELS.tooltipSetPreviewOpen, { open: true }, ["overlays", "setPreviewOpen"], [true], undefined],
  [CHANNELS.tooltipSetPreviewOpen, { open: false }, ["overlays", "setPreviewOpen"], [false], undefined],
  [CHANNELS.overlayHideArmory, {}, ["overlays", "hideArmory"], [], undefined],
  [CHANNELS.cryptoGetStatus, {}, ["crypto", "getStatus"], [], { mode: "plain", locked: false, keyVersion: 0 }],
  [CHANNELS.cryptoUnlock, { passphrase: "correct horse battery staple" }, ["crypto", "unlockWithPassphrase"], ["correct horse battery staple"], { success: true, mode: "plain", keyVersion: 0 }],
  [CHANNELS.cryptoLock, {}, ["crypto", "lock"], [], undefined],
  [CHANNELS.cryptoUnlockRecovery, { recoveryKey: "raw recovery" }, ["crypto", "unlockWithRecoveryKey"], ["raw recovery"], { success: false, error: "WRONG_RECOVERY_KEY" }],
  [CHANNELS.cryptoRotatePassphrase, { currentPassphrase: "old", nextPassphrase: "" }, ["crypto", "rotatePassphrase"], ["old", ""], { success: false, error: "PASSPHRASE_INVALID" }],
  [CHANNELS.cryptoPrepareEncryption, {}, ["crypto", "prepareEncryption"], [], "ABCDE-FGHJK"],
  [CHANNELS.cryptoEnableEncryption, { passphrase: " new secret ", recoveryConfirmation: "abcde fghjk" }, ["crypto", "enableEncryption"], [" new secret ", "abcde fghjk"], { success: true }],
  [CHANNELS.cryptoResetPassphrase, { recoveryKey: "raw recovery", nextPassphrase: "next secret" }, ["crypto", "resetPassphrase"], ["raw recovery", "next secret"], { success: true }],
  [CHANNELS.syncGetStatus, {}, ["sync", "getStatus"], [], "live"],
  [CHANNELS.pairingGetState, {}, ["pairing", "getState"], [], PAIRING_STATE],
  [CHANNELS.pairingStart, {}, ["pairing", "start"], [], PAIRING_STATE.code],
  [CHANNELS.pairingCancel, {}, ["pairing", "cancel"], [], undefined],
  [CHANNELS.pairingApprove, { pairingId: "browser_123" }, ["pairing", "approve"], ["browser_123"], PAIRING_STATE],
  [CHANNELS.pairingReject, { pairingId: "browser_123" }, ["pairing", "reject"], ["browser_123"], PAIRING_STATE],
  [CHANNELS.pairingRevoke, { pairingId: "browser_456" }, ["pairing", "revoke"], ["browser_456"], PAIRING_STATE],
];

describe("shared settings IPC contract", () => {
  it("accepts synchronized Tooltip density but rejects browser-local Popup density", () => {
    expect(parseSharedSettingsPatch({ tooltipDensity: "compact" })).toEqual({
      tooltipDensity: "compact",
    });
    expect(parseSharedSettingsPatch({ popupDensity: "compact" })).toBeNull();
  });

  it.each([
    ["armorySize", "large", "huge"],
    ["dateFormat", "absolute", "yesterday"],
    ["showAbsoluteDateInDetail", false, "yes"],
    ["linkPreviews", true, 1],
    ["tooltipDensity", "cards", "kanban"],
    ["ocrEnabled", false, "no"],
    ["colorCategory", true, null],
    ["multiPasteSeparator", "space", "tab"],
  ] as const)("validates the %s setting", (field, valid, invalid) => {
    expect(parseSharedSettingsPatch({ [field]: valid })).toEqual({
      [field]: valid,
    });
    expect(parseSharedSettingsPatch({ [field]: invalid })).toBeNull();
  });

  it("normalizes ignored executables and rejects hostile lists", () => {
    expect(
      parseDesktopSettingsPatch({ ignoredApps: [" C:\\Apps\\KeePass.EXE ", "c:/apps/keepass.exe"] }),
    ).toEqual({ ignoredApps: ["c:/apps/keepass.exe"] });
    expect(parseDesktopSettingsPatch({ ignoredApps: "keepass.exe" })).toBeNull();
    expect(parseDesktopSettingsPatch({ ignoredApps: ["  "] })).toBeNull();
    expect(parseDesktopSettingsPatch({ ignoredApps: ["a\0b.exe"] })).toBeNull();
    expect(parseDesktopSettingsPatch({ ignoredApps: Array.from({ length: 101 }, (_, i) => `${i}.exe`) })).toBeNull();
  });
});

/** [channel, invalid payload] — each must fail closed before any controller call. */
const REJECTED_REQUESTS: Array<[string, unknown]> = [
  // Unknown fields must not ride along on valid commands.
  [CHANNELS.historySetPinned, { id: "clip-1", isPinned: true, command: "arbitrary-shell" }],
  [CHANNELS.historyQuery, { ...VALID_QUERY, command: "arbitrary-shell" }],
  [CHANNELS.settingsUpdateShared, { themeName: "nord", command: "arbitrary-shell" }],
  [CHANNELS.overlayHideTooltip, { command: "arbitrary-shell" }],
  [CHANNELS.tooltipSetPreviewOpen, { open: true, command: "arbitrary-shell" }],
  [CHANNELS.tooltipSetPreviewOpen, { open: "yes" }],
  [CHANNELS.tooltipSetPreviewOpen, {}],
  // Malformed identifiers.
  [CHANNELS.historySetPinned, { id: "", isPinned: true }],
  [CHANNELS.historySetPinned, { id: 42, isPinned: true }],
  [CHANNELS.historyGetPayload, { id: "" }],
  [CHANNELS.historyRestoreDelete, { undoToken: "" }],
  [CHANNELS.historyGetLinkPreview, { itemId: "x".repeat(513) }],
  [CHANNELS.historyGetLinkPreview, { itemId: "clip-1", url: "https://example.com/" }],
  [CHANNELS.historyAssignQuickSlot, { slot: 99, itemId: "clip-1", replace: false }],
  [CHANNELS.historyAssignQuickSlot, { slot: 3, itemId: "", replace: false }],
  // Malformed argument shapes.
  [CHANNELS.historyDeleteItems, { ids: "clip-1" }],
  [CHANNELS.historyUpdateLanguage, { id: "clip-1", language: 42 }],
  [CHANNELS.settingsUpdateDesktop, { watcherPaused: "yes" }],
  [CHANNELS.cryptoUnlock, { passphrase: 42 }],
  [CHANNELS.cryptoPrepareEncryption, { unexpected: true }],
  [CHANNELS.cryptoEnableEncryption, { passphrase: "secret", recoveryConfirmation: "key", extra: true }],
  [CHANNELS.cryptoEnableEncryption, { passphrase: "x".repeat(4097), recoveryConfirmation: "key" }],
  [CHANNELS.cryptoEnableEncryption, { passphrase: "secret", recoveryConfirmation: "x".repeat(257) }],
  [CHANNELS.cryptoResetPassphrase, { recoveryKey: "key", nextPassphrase: 42 }],
  [CHANNELS.cryptoResetPassphrase, { recoveryKey: "x".repeat(257), nextPassphrase: "secret" }],
  [CHANNELS.cryptoResetPassphrase, { recoveryKey: "key", nextPassphrase: "x".repeat(4097) }],
  [CHANNELS.cryptoRotatePassphrase, { currentPassphrase: "x".repeat(4097), nextPassphrase: "secret" }],
  [CHANNELS.cryptoUnlock, { passphrase: "x".repeat(4097) }],
  [CHANNELS.cryptoUnlockRecovery, { recoveryKey: "x".repeat(257) }],
  [CHANNELS.pasteExecute, { ...VALID_PASTE_REQUEST, source: "arbitrary-shell" }],
  [CHANNELS.pasteExecute, { ...VALID_PASTE_REQUEST, payload: { id: "clip-1", type: "text", content: "forged" } }],
  [CHANNELS.pasteExecute, { ...VALID_PASTE_REQUEST, itemId: "  " }],
  [CHANNELS.historyQuery, { ...VALID_QUERY, limit: "all" }],
  [CHANNELS.pairingGetState, { unknown: true }],
  [CHANNELS.pairingStart, null],
  [CHANNELS.pairingCancel, { unknown: true }],
  [CHANNELS.pairingApprove, { pairingId: "short" }],
  [CHANNELS.pairingReject, { pairingId: "browser_123", command: "arbitrary-shell" }],
  [CHANNELS.pairingRevoke, { pairingId: "browser.456" }],
  // OCR text, content replacement and snippet tags.
  [CHANNELS.historySetOcrText, { id: "clip-1", text: "x".repeat(20_001) }],
  [CHANNELS.historySetOcrText, { id: "clip-1", text: 42 }],
  [CHANNELS.historySetOcrText, { id: "", text: "ok" }],
  [CHANNELS.historyReplaceContent, { id: "clip-1", content: "   " }],
  [CHANNELS.historyReplaceContent, { id: "clip-1", content: "ok", type: "image" }],
  [CHANNELS.historySetSnippetTag, { id: "clip-1", tag: " firma" }],
  [CHANNELS.historySetSnippetTag, { id: "clip-1", tag: "firma--mail" }],
  [CHANNELS.historySetSnippetTag, { id: "clip-1", tag: "a".repeat(33) }],
  [CHANNELS.historySetSnippetTag, { id: "clip-1" }],
  [CHANNELS.historyGetBySnippetTag, { tag: "::firma" }],
  [CHANNELS.historyGetAppIcon, { executable: "" }],
  [CHANNELS.historyGetAppIcon, { executable: "a\0.exe" }],
  [CHANNELS.historyGetAppIcon, { executable: "x".repeat(4_097) }],
];

/** [channel, unsupported controller response] — must fail closed, not forward. */
const REJECTED_RESPONSES: Array<[string, unknown]> = [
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
  [CHANNELS.pairingCancel, false],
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

let controllers: Controllers;
let handlers: Map<string, (event: unknown, payload: unknown) => Promise<unknown>>;

beforeEach(() => {
  electron.ipcMain.handle.mockReset();
  controllers = createControllers();
  registerDesktopIpcHandlers(controllers as never, () => true);
  handlers = new Map(
    electron.ipcMain.handle.mock.calls.map(([channel, handler]) => [channel, handler]),
  );
});

describe("desktop IPC handler registration", () => {
  it("registers exactly one handler for every request channel", () => {
    for (const channel of Object.values(CHANNELS) as string[]) {
      expect(handlers.get(channel), `missing handler for "${channel}"`).toBeTypeOf("function");
    }
    expect(electron.ipcMain.handle).toHaveBeenCalledTimes(
      (Object.values(CHANNELS) as string[]).length,
    );
  });

  it("never registers an event channel as a request handler", () => {
    for (const channel of Object.values(EVENTS) as string[]) {
      expect(handlers.has(channel), `"${channel}" is an event channel`).toBe(false);
    }
  });
});

describe("valid renderer requests", () => {
  it.each(FORWARDING)(
    "forwards %j to its controller and returns the validated response",
    async (channel, payload, [group, method], controllerArgs, response) => {
      (controllers[group as keyof Controllers] as Record<string, ReturnType<typeof vi.fn>>)[
        method as string
      ].mockResolvedValueOnce(response);

      const handler = handlers.get(channel)!;
      await expect(handler({}, payload)).resolves.toEqual(response);

      const controller = controllers[group as keyof Controllers] as Record<
        string,
        ReturnType<typeof vi.fn>
      >;
      expect(controller[method as string]).toHaveBeenCalledTimes(1);
      expect(controller[method as string]).toHaveBeenCalledWith(...controllerArgs);
    },
  );
});

describe("hostile renderer requests", () => {
  it.each(REJECTED_REQUESTS)(
    "fails closed for %j without reaching a service",
    async (channel, payload) => {
      const handler = handlers.get(channel)!;

      await expect(
        Promise.resolve().then(() => handler({}, payload)),
      ).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
      for (const group of Object.values(controllers)) {
        for (const member of Object.values(group)) {
          expect(member).not.toHaveBeenCalled();
        }
      }
    },
  );
});

describe("unsupported controller responses", () => {
  it.each(REJECTED_RESPONSES)(
    "fails closed when %j responds with an unsupported shape",
    async (channel, response) => {
      const channelMembers: Record<string, Array<[keyof Controllers, string]>> = {
        [CHANNELS.historyQuery]: [["history", "queryHistory"]],
        [CHANNELS.historyGetArmorySession]: [["history", "getArmorySession"]],
        [CHANNELS.historyGetLinkPreview]: [["history", "getLinkPreview"]],
        [CHANNELS.historySetPinned]: [["history", "setPinned"]],
        [CHANNELS.syncGetStatus]: [["sync", "getStatus"]],
        [CHANNELS.cryptoGetStatus]: [["crypto", "getStatus"]],
        [CHANNELS.cryptoUnlock]: [["crypto", "unlockWithPassphrase"]],
        [CHANNELS.settingsGetShared]: [["settings", "getSharedSettings"]],
        [CHANNELS.pairingGetState]: [["pairing", "getState"]],
        [CHANNELS.pairingApprove]: [["pairing", "approve"]],
        [CHANNELS.pairingReject]: [["pairing", "reject"]],
        [CHANNELS.pairingRevoke]: [["pairing", "revoke"]],
        [CHANNELS.pairingStart]: [["pairing", "start"]],
        [CHANNELS.pairingCancel]: [["pairing", "cancel"]],
        [CHANNELS.historyGetBySnippetTag]: [["history", "getItemBySnippetTag"]],
        [CHANNELS.historyGetPayload]: [["history", "getPayload"]],
        [CHANNELS.historyGetAppIcon]: [["history", "getAppIcon"]],
        [CHANNELS.historySetSnippetTag]: [["history", "setSnippetTag"]],
      };
      for (const [group, method] of channelMembers[channel]) {
        (controllers[group] as Record<string, ReturnType<typeof vi.fn>>)[method].mockResolvedValueOnce(
          response,
        );
      }

      const handler = handlers.get(channel)!;
      await expect(
        Promise.resolve().then(() => handler({}, SAMPLE_REQUEST[channel])),
      ).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    },
  );
});

const SAMPLE_REQUEST: Record<string, unknown> = {
  [CHANNELS.historyGetArmorySession]: {},
  [CHANNELS.historyQuery]: VALID_QUERY,
  [CHANNELS.historyGetLinkPreview]: { itemId: "clip-1" },
  [CHANNELS.historySetPinned]: { id: "clip-1", isPinned: true },
  [CHANNELS.syncGetStatus]: {},
  [CHANNELS.cryptoGetStatus]: {},
  [CHANNELS.cryptoUnlock]: { passphrase: "correct horse battery staple" },
  [CHANNELS.settingsGetShared]: {},
  [CHANNELS.pairingGetState]: {},
  [CHANNELS.pairingApprove]: { pairingId: "browser_123" },
  [CHANNELS.pairingReject]: { pairingId: "browser_123" },
  [CHANNELS.pairingRevoke]: { pairingId: "browser_456" },
  [CHANNELS.pairingStart]: {},
  [CHANNELS.pairingCancel]: {},
  [CHANNELS.historyGetBySnippetTag]: { tag: "firma" },
  [CHANNELS.historyGetPayload]: { id: "f" },
  [CHANNELS.historyGetAppIcon]: { executable: "C:/Windows/notepad.exe" },
  [CHANNELS.historySetSnippetTag]: { id: "clip-1", tag: "firma" },
};

describe("crypto policy boundary", () => {
  it.each(["", "   ", "short", "😀".repeat(1025), "x".repeat(4096)])("preserves new secrets for main policy validation", (passphrase) => {
    expect(parseEnableEncryptionRequest({ passphrase, recoveryConfirmation: " key " })?.passphrase).toBe(passphrase);
    expect(parseResetPassphraseRequest({ recoveryKey: " key ", nextPassphrase: passphrase })?.nextPassphrase).toBe(passphrase);
    expect(parseRotatePassphraseRequest({ currentPassphrase: "old", nextPassphrase: passphrase })?.nextPassphrase).toBe(passphrase);
    expect(parseProfileChoiceRequest({ mode: "encrypted", passphrase, recoveryConfirmation: "key" })?.passphrase).toBe(passphrase);
  });
  it.each(["WRONG_PASSPHRASE", "WRONG_RECOVERY_KEY", "PASSPHRASE_INVALID", "RECOVERY_MISMATCH", "NO_PENDING_RECOVERY_KEY", "ALREADY_ENCRYPTED", "UNSUPPORTED_CRYPTO_MODE", "BUSY", "FAILED"])("accepts typed action error %s", (error) => {
    expect(parseCryptoActionResponse({ success: false, error })).toEqual({ success: false, error });
  });
  it("rejects internal errors and unknown action response fields", () => {
    expect(parseCryptoActionResponse({ success: false, error: "AUTHENTICATION_FAILED" })).toBeNull();
    expect(parseCryptoActionResponse({ success: true, secret: "private" })).toBeNull();
  });
});
