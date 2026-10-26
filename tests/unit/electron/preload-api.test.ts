import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";

/**
 * Task 4 acceptance coverage for the `window.clipboardDesktop` preload bridge.
 *
 * The tests treat the preload as the real production module: `electron` is
 * mocked, the preload is imported once (its side effect is registering the
 * bridge through `contextBridge.exposeInMainWorld`), and every assertion is
 * made against the API object a renderer would actually receive.
 *
 * AC2: fixed method surface, no ipcRenderer/filesystem/process/raw-Electron
 * leakage, no generic invoke escape hatch, exact-listener disposal.
 * AC1: malformed requests fail closed before ipcRenderer.invoke and
 * unsupported response shapes fail closed before they reach the renderer.
 */

const electron = vi.hoisted(() => {
  const exposed = new Map<string, unknown>();
  const invoke = vi.fn();
  const on = vi.fn();
  const removeListener = vi.fn();
  return {
    exposed,
    ipcRenderer: { invoke, on, removeListener },
  };
});

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: unknown) => {
      electron.exposed.set(name, api);
    },
  },
  ipcRenderer: electron.ipcRenderer,
}));

// The preload registers the bridge synchronously at import time.
import "../../../src-electron/electron-preload";

const INVALID_IPC_PAYLOAD = { code: "INVALID_IPC_PAYLOAD" };

const VALID_QUERY = {
  clientId: "tooltip",
  token: 1,
  query: "",
  category: "all",
  filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
  offset: 0,
  limit: 30,
};

const VALID_PASTE_REQUEST = {
  itemId: "clip-1",
  source: "quick-armory",
};

const VALID_SHARED_SETTINGS = {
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
const PAIRING_STATE = {
  available: true,
  desktopFingerprint: "ABCD-EFGH-JKLM-NPQR",
  code: { code: "ABCDEFGH", expiresAt: 120000 },
  pending: [{ pairingId: "browser_123", label: "Firefox", fingerprint: "ABCD-EFGH-JKLM-NPQR", expiresAt: 120000 }],
  paired: [{ pairingId: "browser_456", label: "Chrome", fingerprint: "ABCD-EFGH-JKLM-NPQR", pairedAt: 1000 }],
};


const VALID_RESPONSES: Record<string, unknown> = {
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
 * [method, renderer arguments, bound channel, expected IPC payload].
 * `expectedPayload === null` marks no-payload methods, where only the channel
 * binding is asserted.
 */
const METHOD_BINDINGS: Array<[string, unknown[], string, unknown]> = [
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

const EXPECTED_METHODS = [
  ...METHOD_BINDINGS.map(([method]) => method),
  "imageDragSupported",
  "onHistoryInvalidated",
  "onQuickArmoryInvalidated",
  "onSettingsInvalidated",
  "onLockStateChanged",
  "onSyncStatusChanged",
  "onOverlayStateChanged",
  "onPairingChanged",
];

const EVENT_BINDINGS: Array<[string, string, unknown]> = [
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

let api: Record<string, (...args: unknown[]) => Promise<unknown> | (() => void)>;

beforeAll(() => {
  const names = [...electron.exposed.keys()];
  expect(
    names,
    "preload must expose window.clipboardDesktop via contextBridge.exposeInMainWorld",
  ).toContain("clipboardDesktop");
  api = electron.exposed.get("clipboardDesktop") as typeof api;
});

beforeEach(() => {
  electron.ipcRenderer.invoke.mockReset();
  electron.ipcRenderer.on.mockClear();
  electron.ipcRenderer.removeListener.mockClear();
});

describe("clipboardDesktop surface", () => {
  it("exposes exactly the fixed desktop surface methods", () => {
    expect(Object.keys(api).sort()).toEqual([...EXPECTED_METHODS].sort());
  });

  it("does not expose ipcRenderer, filesystem, process execution, or a generic invoke escape hatch", () => {
    for (const banned of [
      "ipcRenderer",
      "invoke",
      "send",
      "sendSync",
      "sendTo",
      "on",
      "once",
      "require",
      "process",
      "fs",
      "child_process",
      "electron",
      "remote",
      "webFrame",
      "crashReporter",
      "eval",
    ]) {
      expect(api, `must not expose "${banned}"`).not.toHaveProperty(banned);
    }
    for (const [name, value] of Object.entries(api)) {
      expect(value, `${name} must have its fixed bridge type`).toBeTypeOf(name === "imageDragSupported" ? "boolean" : "function");
    }
  });

  it.each(METHOD_BINDINGS)(
    "binds %s to its single constant channel and validates the response",
    async (method, args, channel, expectedPayload) => {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(VALID_RESPONSES[method]);

      await expect(api[method](...args)).resolves.toEqual(VALID_RESPONSES[method]);

      expect(electron.ipcRenderer.invoke).toHaveBeenCalledTimes(1);
      const [sentChannel, sentPayload] = electron.ipcRenderer.invoke.mock.calls[0];
      expect(sentChannel).toBe(channel);
      if (expectedPayload !== null) {
        // Strict: IPC structured clone keeps `undefined` members, which the
        // main-side validator rejects, so none may be sent.
        expect(sentPayload).toStrictEqual(expectedPayload);
      }
    },
  );

  it.each(
    METHOD_BINDINGS.filter(
      ([method]) =>
        ![
          "getLinkPreview",
          "getItemBySnippetTag",
          "getAppIcon",
          "pickIgnoredAppExecutable",
          "getIgnoredAppIcon",
          "hideTooltip",
          "hideArmory",
          "lock",
          "cancelPairing",
          "openSettings",
          "resetSettings",
        ].includes(method),
    ))(
    "fails closed when %s receives an unsupported response shape",
    async (method, args) => {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(null);

      await expect(
        Promise.resolve().then(() => api[method](...args)),
      ).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    },
  );

  it("accepts picker cancellation but rejects malformed executable responses", async () => {
    electron.ipcRenderer.invoke.mockResolvedValueOnce(null);
    await expect(api.pickIgnoredAppExecutable()).resolves.toBeNull();
    for (const response of ["", "a\0b", "x".repeat(4097), { path: "/private" }]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(response);
      await expect(api.pickIgnoredAppExecutable()).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    }
  });
  it("accepts unavailable ignored icons but rejects unsafe media responses", async () => {
    electron.ipcRenderer.invoke.mockResolvedValueOnce(null);
    await expect(api.getIgnoredAppIcon("editor.exe")).resolves.toBeNull();
    for (const response of ["file:///private/icon.png", "data:image/svg+xml;base64,eA==", "data:image/png;base64," + "x".repeat(65536)]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce(response);
      await expect(api.getIgnoredAppIcon("editor.exe")).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    }
  });
  it.each(["rotatePassphrase", "enableEncryption", "resetPassphrase"])("returns typed action errors from %s without trimming secrets", async (method) => {
    const args = method === "resetPassphrase" ? [" raw key ", "   "] : ["   ", " raw key "];
    for (const error of ["PASSPHRASE_INVALID", "BUSY", "WRONG_RECOVERY_KEY"]) {
      electron.ipcRenderer.invoke.mockResolvedValueOnce({ success: false, error });
      await expect(api[method](...args)).resolves.toEqual({ success: false, error });
    }
    electron.ipcRenderer.invoke.mockResolvedValueOnce({ success: false, error: "ROTATION_FAILED" });
    await expect(api[method](...args)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
  });
});

describe("clipboardDesktop request validation", () => {
  it.each([
    ["setPinned", [123, true]],
    ["setPreviewOpen", ["yes"]],
    ["setPreviewOpen", [undefined]],
    ["setPinned", ["clip-1", "yes"]],
    ["getPayload", [""]],
    ["deleteItems", ["clip-1"]],
    ["getLinkPreview", [""]],
    ["getLinkPreview", ["x".repeat(513)]],
    ["assignQuickSlot", [99, "clip-1", false]],
    ["assignQuickSlot", [3, "", false]],
    ["queryHistory", [{ ...VALID_QUERY, command: "arbitrary-shell" }]],
    ["updateSharedSettings", [{ themeName: "nord", command: "arbitrary-shell" }]],
    ["updateDesktopSettings", [{ watcherPaused: "yes" }]],
    ["unlockWithPassphrase", [42]],
    ["unlockWithPassphrase", ["x".repeat(4097)]],
    ["unlockWithRecoveryKey", ["x".repeat(257)]],
    ["enableEncryption", ["x".repeat(4097), "key"]],
    ["enableEncryption", ["secret", "x".repeat(257)]],
    ["resetPassphrase", ["key", "x".repeat(4097)]],
    ["rotatePassphrase", ["old", "x".repeat(4097)]],
    ["paste", [{ ...VALID_PASTE_REQUEST, source: "arbitrary-shell" }]],
    ["approvePairing", ["short"]],
    ["rejectPairing", [42]],
    ["revokePairing", ["browser.456"]],
    ["setOcrText", ["clip-1", "x".repeat(20_001)]],
    ["replaceItemContent", ["clip-1", ""]],
    ["addDerivedImage", ["data:image/svg+xml;base64,YQ=="]],
    ["setSnippetTag", ["clip-1", "firma mail"]],
    ["setSnippetTag", ["clip-1", undefined]],
    ["getItemBySnippetTag", ["-firma"]],
    ["getAppIcon", [""]],
    ["getFileAvailability", [""]],
    ["getFileAvailability", ["x".repeat(1025)]],
    ["getIgnoredAppIcon", [""]],
    ["getIgnoredAppIcon", ["a\0b"]],
    ["updateDesktopSettings", [{ ignoredApps: [42] }]],
  ])("rejects a malformed %s request without invoking IPC", async (method, args) => {
    await expect(
      Promise.resolve().then(() =>
        (api[method] as (...a: unknown[]) => Promise<unknown>)(...(args as unknown[])),
      ),
    ).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled();
  });
});

describe("clipboardDesktop subscriptions", () => {
  it.each(EVENT_BINDINGS)(
    "subscribes %s on its event channel and delivers only valid invalidations",
    (method, channel, event) => {
      const listener = vi.fn();
      const dispose = api[method] as (l: unknown) => () => void;

      const remove = dispose(listener);
      expect(remove).toBeTypeOf("function");
      expect(electron.ipcRenderer.invoke).not.toHaveBeenCalled();
      expect(electron.ipcRenderer.on).toHaveBeenCalledTimes(1);
      expect(electron.ipcRenderer.on).toHaveBeenCalledWith(channel, expect.any(Function));

      const wrapper = electron.ipcRenderer.on.mock.calls[0][1] as (
        event: unknown,
        payload: unknown,
      ) => void;

      wrapper({}, event);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(event);

      for (const malformed of [
        undefined,
        null,
        42,
        "history-invalidated",
        {},
        { type: "unknown-invalidation" },
        { ...event as Record<string, unknown>, extra: true },
      ]) {
        listener.mockClear();
        wrapper({}, malformed);
        expect(listener).not.toHaveBeenCalled();
      }
    },
  );

  it("removes exactly the subscribed listener wrapper on dispose", () => {
    const listener = vi.fn();
    const dispose = api.onHistoryInvalidated as (l: unknown) => () => void;

    const remove = dispose(listener);
    expect(electron.ipcRenderer.on).toHaveBeenCalledTimes(1);
    const wrapper = electron.ipcRenderer.on.mock.calls[0][1];

    remove();
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledTimes(1);
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith(
      "history:invalidated",
      wrapper,
    );
  });

  it("disposing one subscription leaves the other listener subscribed", () => {
    const first = vi.fn();
    const second = vi.fn();
    const disposeFirst = api.onHistoryInvalidated as (l: unknown) => () => void;
    const disposeSecond = api.onSyncStatusChanged as (l: unknown) => () => void;

    disposeFirst(first);
    const removeSecond = disposeSecond(second);
    const historyWrapper = electron.ipcRenderer.on.mock.calls[0][1];
    const syncWrapper = electron.ipcRenderer.on.mock.calls[1][1];

    removeSecond();
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledTimes(1);
    expect(electron.ipcRenderer.removeListener).toHaveBeenCalledWith(
      "sync-status:changed",
      syncWrapper,
    );
    expect(electron.ipcRenderer.removeListener).not.toHaveBeenCalledWith(
      "history:invalidated",
      historyWrapper,
    );

    historyWrapper({}, { type: "history-invalidated", revision: 5 });
    expect(first).toHaveBeenCalledWith({ type: "history-invalidated", revision: 5 });
  });
});
