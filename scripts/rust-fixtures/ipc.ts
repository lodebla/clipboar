import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import * as validators from "../../src/desktop-bridge/validation";
import {
  DESKTOP_IPC_CHANNELS,
  SETUP_IPC_CHANNELS,
} from "../../src/desktop-bridge/channels";
import {
  createDefaultDesktopSettings,
  splitUserSettings,
} from "../../src/shared/desktop-settings";
import { createDefaultUserSettings } from "../../src/shared/data-contracts";
import { createHistoryCatalogEntry } from "../../src/shared/history-repository";

const query = {
  clientId: "client",
  token: 2.8,
  query: " HELLO ",
  category: "all",
  filters: {
    date: "all",
    pin: "all",
    source: "all",
    language: "",
    app: "",
    format: "",
  },
  offset: -0.5,
  limit: 50.5,
  expectedRevision: 0.5,
};
const mutation = { revision: 3, reason: "add", ids: ["clip-1"] };
const catalog = createHistoryCatalogEntry({
  id: "clip-1",
  timestamp: 1000,
  type: "text",
  content: "hello",
  isPinned: false,
  source: "desktop",
});
const page = {
  success: true,
  items: [catalog],
  revision: 3,
  token: 2,
  hasMore: false,
  reset: false,
  facets: {
    tabCounts: { all: 1, text: 1 },
    languages: [],
    apps: [],
    formats: [],
  },
};
const shared = splitUserSettings(createDefaultUserSettings()).shared;
const desktop = createDefaultDesktopSettings();
const pairing = {
  available: false,
  desktopFingerprint: null,
  code: null,
  pending: [],
  paired: [],
};
const paste = {
  status: "copied-only",
  copied: true,
  injected: false,
  adapter: "window-keystroke",
};
const state = {
  surface: "tooltip",
  visible: false,
  target: null,
  pasteWarmup: null,
};
const onboard = {
  active: true,
  completedAt: null,
  browserPairing: "pending",
  profileMode: "plain",
  launchAtLogin: true,
  shortcuts: {
    toggleTooltip: "Ctrl+V",
    toggleArmory: "Ctrl+K",
    pauseWatcher: "Ctrl+P",
  },
  shortcutConflicts: [],
  directPaste: true,
};
// Channel -> actual parser names, valid request and valid response. No reimplementation of expected values.
const bindings: Array<[string, string, string, unknown, unknown]> = [
  [
    "history:query",
    "parseHistoryQueryRequest",
    "parseHistoryPageResponse",
    query,
    page,
  ],
  [
    "history:get-payload",
    "parseClipIdRequest",
    "parsePayloadResponse",
    { id: "clip-1" },
    {
      success: true,
      payload: { id: "clip-1", type: "text", content: "hello" },
    },
  ],
  [
    "history:get-link-preview",
    "parseLinkPreviewRequest",
    "parseLinkPreviewResponse",
    { itemId: "clip-1" },
    { url: "https://example.com/", title: "Fixture" },
  ],
  [
    "history:get-thumbnail",
    "parseClipIdRequest",
    "parseThumbnailResponse",
    { id: "clip-1" },
    { success: true, id: "clip-1", state: "missing" },
  ],
  [
    "history:start-image-drag",
    "parseImageDragRequest",
    "parseVoidResponse",
    { id: "clip-1" },
    undefined,
  ],
  [
    "history:delete-items",
    "parseClipIdsRequest",
    "parseMutationResponse",
    { ids: ["clip-1"] },
    mutation,
  ],
  [
    "history:restore-delete",
    "parseUndoTokenRequest",
    "parseMutationResponse",
    { undoToken: "undo-1" },
    mutation,
  ],
  [
    "history:set-pinned",
    "parseSetPinnedRequest",
    "parseMutationResponse",
    { id: "clip-1", isPinned: true },
    mutation,
  ],
  [
    "history:update-language",
    "parseUpdateLanguageRequest",
    "parseMutationResponse",
    { id: "clip-1", language: "rust" },
    mutation,
  ],
  [
    "history:set-ocr-text",
    "parseSetOcrTextRequest",
    "parseMutationResponse",
    { id: "clip-1", text: "" },
    mutation,
  ],
  [
    "history:replace-content",
    "parseReplaceContentRequest",
    "parseMutationResponse",
    { id: "clip-1", content: "new" },
    mutation,
  ],
  [
    "history:add-derived-image",
    "parseAddDerivedImageRequest",
    "parseMutationResponse",
    { dataUrl: "data:image/png;base64,AAAA" },
    mutation,
  ],
  [
    "history:set-snippet-tag",
    "parseSetSnippetTagRequest",
    "parseMutationResponse",
    { id: "clip-1", tag: "Hello-1" },
    mutation,
  ],
  [
    "history:get-by-snippet-tag",
    "parseSnippetTagRequest",
    "parseSnippetItemResponse",
    { tag: "Hello-1" },
    null,
  ],
  [
    "history:get-app-icon",
    "parseAppIconRequest",
    "parseAppIconResponse",
    { executable: "C:\\App.EXE" },
    null,
  ],
  [
    "history:get-file-availability",
    "parseClipIdRequest",
    "parseBooleanResponse",
    { id: "clip-1" },
    true,
  ],
  [
    "history:get-quick-slots",
    "parseEmptyRequest",
    "parseQuickSlotViewsResponse",
    {},
    [],
  ],
  [
    "history:assign-quick-slot",
    "parseAssignQuickSlotRequest",
    "parseQuickSlotMutationResponse",
    { slot: 1, itemId: "clip-1", replace: false },
    { success: true, slots: [] },
  ],
  [
    "history:remove-quick-slot",
    "parseRemoveQuickSlotRequest",
    "parseQuickSlotMutationResponse",
    { slot: 1 },
    { success: true, slots: [] },
  ],
  [
    "history:get-armory-session",
    "parseEmptyRequest",
    "parseQuickArmorySessionResponse",
    {},
    {
      mode: "chronological",
      entries: [],
      lanes: [],
      slots: [],
      selectedId: null,
    },
  ],
  [
    "settings:get-shared",
    "parseEmptyRequest",
    "parseSharedSettingsResponse",
    {},
    shared,
  ],
  [
    "settings:update-shared",
    "parseSharedSettingsPatch",
    "parseSharedSettingsResponse",
    { historyLimit: 3.9, armoryHistoryLimit: 200 },
    shared,
  ],
  [
    "settings:get-desktop",
    "parseEmptyRequest",
    "parseDesktopSettingsResponse",
    {},
    desktop,
  ],
  [
    "settings:update-desktop",
    "parseDesktopSettingsPatch",
    "parseDesktopSettingsResponse",
    {
      pasteDelayMs: 3.9,
      ignoredApps: [" C:\\APP.EXE ", "c:/app.exe"],
      shortcuts: { pasteItem1: "Alt+1" },
    },
    desktop,
  ],
  [
    "settings:pick-ignored-app-executable",
    "parseEmptyRequest",
    "parseIgnoredAppExecutableResponse",
    {},
    null,
  ],
  [
    "settings:get-ignored-app-icon",
    "parseAppIconRequest",
    "parseAppIconResponse",
    { executable: "C:\\App.EXE" },
    null,
  ],
  [
    "paste:execute",
    "parsePasteExecuteRequest",
    "parsePasteResultResponse",
    { itemId: "clip-1", source: "tooltip" },
    paste,
  ],
  [
    "clipboard:copy-item",
    "parsePasteExecuteRequest",
    "parsePasteResultResponse",
    { itemId: "clip-1", source: "tooltip" },
    paste,
  ],
  [
    "clipboard:copy-items",
    "parseCopyItemsRequest",
    "parsePasteResultResponse",
    { itemIds: ["clip-1", "clip-2"], source: "tooltip", separator: "space" },
    paste,
  ],
  [
    "clipboard:paste-items",
    "parseCopyItemsRequest",
    "parsePasteResultResponse",
    { itemIds: ["clip-1"], source: "tooltip" },
    paste,
  ],
  [
    "shell:open-link",
    "parseOpenLinkRequest",
    "parseOpenLinkResponse",
    { itemId: "clip-1" },
    { success: true },
  ],
  [
    "overlay:hide-tooltip",
    "parseEmptyRequest",
    "parseVoidResponse",
    {},
    undefined,
  ],
  [
    "tooltip:set-preview-open",
    "parseSetPreviewOpenRequest",
    "parseVoidResponse",
    { open: true },
    undefined,
  ],
  [
    "overlay:hide-armory",
    "parseEmptyRequest",
    "parseVoidResponse",
    {},
    undefined,
  ],
  [
    "overlay:get-state",
    "parseOverlaySurfaceRequest",
    "parseOverlayStateResponse",
    { surface: "tooltip" },
    state,
  ],
  [
    "overlay:open-settings",
    "parseEmptyRequest",
    "parseVoidResponse",
    {},
    undefined,
  ],
  [
    "crypto:get-status",
    "parseEmptyRequest",
    "parseCryptoStatusResponse",
    {},
    { mode: "plain", locked: false, keyVersion: 0 },
  ],
  [
    "crypto:unlock",
    "parsePassphraseRequest",
    "parseUnlockResponse",
    { passphrase: " synthetic secret " },
    { success: true, mode: "encrypted", keyVersion: 1 },
  ],
  ["crypto:lock", "parseEmptyRequest", "parseVoidResponse", {}, undefined],
  [
    "crypto:unlock-recovery",
    "parseRecoveryKeyRequest",
    "parseUnlockResponse",
    { recoveryKey: "SYNTHETIC" },
    { success: false, error: "WRONG_RECOVERY_KEY" },
  ],
  [
    "crypto:rotate-passphrase",
    "parseRotatePassphraseRequest",
    "parseCryptoActionResponse",
    { currentPassphrase: "old-secret", nextPassphrase: "new-secret" },
    { success: true },
  ],
  [
    "crypto:prepare-encryption",
    "parseEmptyRequest",
    "parseTextResponse",
    {},
    "SYNTHETIC-RECOVERY",
  ],
  [
    "crypto:enable-encryption",
    "parseEnableEncryptionRequest",
    "parseCryptoActionResponse",
    { passphrase: "new-secret", recoveryConfirmation: "SYNTHETIC" },
    { success: true },
  ],
  [
    "crypto:reset-passphrase",
    "parseResetPassphraseRequest",
    "parseCryptoActionResponse",
    { recoveryKey: "SYNTHETIC", nextPassphrase: "new-secret" },
    { success: true },
  ],
  ["settings:reset", "parseEmptyRequest", "parseVoidResponse", {}, undefined],
  ["history:clear", "parseEmptyRequest", "parseMutationResponse", {}, mutation],
  [
    "history:export",
    "parseEmptyRequest",
    "parseTextResponse",
    {},
    '{"version":"1"}',
  ],
  [
    "history:import",
    "parseHistoryImportRequest",
    "parseHistoryImportResponse",
    { json: '{"items":[]}' },
    { imported: 0, skipped: 0 },
  ],
  [
    "diagnostics:get",
    "parseEmptyRequest",
    "parseDiagnosticsResponse",
    {},
    { version: "fixture" },
  ],
  [
    "diagnostics:export",
    "parseEmptyRequest",
    "parseTextResponse",
    {},
    "fixture diagnostics",
  ],
  [
    "sync:get-status",
    "parseEmptyRequest",
    "parseSyncStatusResponse",
    {},
    "offline",
  ],
  [
    "pairing:get-state",
    "parseEmptyRequest",
    "parseDesktopPairingStateResponse",
    {},
    pairing,
  ],
  [
    "pairing:start",
    "parseEmptyRequest",
    "parsePairingStartResponse",
    {},
    { code: "A1B2C3D4", expiresAt: 1000 },
  ],
  ["pairing:cancel", "parseEmptyRequest", "parseVoidResponse", {}, undefined],
  [
    "pairing:approve",
    "parsePairingIdRequest",
    "parseDesktopPairingStateResponse",
    { pairingId: "pairing_1" },
    pairing,
  ],
  [
    "pairing:reject",
    "parsePairingIdRequest",
    "parseDesktopPairingStateResponse",
    { pairingId: "pairing_1" },
    pairing,
  ],
  [
    "pairing:revoke",
    "parsePairingIdRequest",
    "parseDesktopPairingStateResponse",
    { pairingId: "pairing_1" },
    pairing,
  ],
  [
    "onboarding:get-state",
    "parseEmptyRequest",
    "parseOnboardingStateResponse",
    {},
    onboard,
  ],
  [
    "onboarding:complete",
    "parseOnboardingCompleteRequest",
    "parseVoidResponse",
    { browserPairing: "postponed" },
    undefined,
  ],
  [
    "setup:generate-recovery-key",
    "parseEmptyRequest",
    "parseTextResponse",
    {},
    "SYNTHETIC-RECOVERY",
  ],
  [
    "setup:create-profile",
    "parseProfileChoiceRequest",
    "parseCommandResponse",
    {
      mode: "encrypted",
      passphrase: "synthetic-secret",
      recoveryConfirmation: "SYNTHETIC",
    },
    { success: true },
  ],
];
const nullable: Record<string, true> = {
  parseLinkPreviewResponse: true,
  parseAppIconResponse: true,
  parseIgnoredAppExecutableResponse: true,
  parseSnippetItemResponse: true,
};
function evaluate(parserName: string, input: unknown) {
  const fn = (
    validators as unknown as Record<string, (input: unknown) => unknown>
  )[parserName]!;
  const result = fn(input);
  const accept =
    parserName === "parseVoidResponse"
      ? result === undefined
      : nullable[parserName]
        ? result !== undefined
        : result !== null;
  return {
    inputUndefined: input === undefined,
    ...(input === undefined ? {} : { input }),
    accept,
    ...(accept && result !== undefined ? { expected: result } : {}),
    expectedUndefined: accept && result === undefined,
  };
}
export async function generateIpc(outputRoot: string): Promise<void> {
  const channels = [
    ...Object.values(DESKTOP_IPC_CHANNELS),
    ...Object.values(SETUP_IPC_CHANNELS),
  ];
  if (
    channels.length !== 61 ||
    new Set(bindings.map((b) => b[0])).size !== channels.length ||
    channels.some((c) => !bindings.some((b) => b[0] === c))
  )
    throw new Error("Frozen channel registry differs from fixture mapping");
  const cases = bindings.map(
    ([channel, requestParser, responseParser, request, response]) => {
      const requestInputs = [
        request,
        null,
        [],
        {},
        "invalid",
        { ...(request as object), unexpected: true },
      ];
      if (request && typeof request === "object") {
        for (const key of Object.keys(request)) {
          requestInputs.push({ ...(request as object), [key]: null });
          const omitted = { ...(request as Record<string, unknown>) };
          delete omitted[key];
          requestInputs.push(omitted);
        }
      }
      const responseInputs = [
        response,
        null,
        undefined,
        [],
        {},
        "invalid",
        ...(response && typeof response === "object" && !Array.isArray(response)
          ? [{ ...response, unexpected: true }]
          : []),
      ];
      return {
        channel,
        requestParser,
        responseParser,
        requests: requestInputs.map((v) => evaluate(requestParser, v)),
        responses: responseInputs.map((v) => evaluate(responseParser, v)),
      };
    },
  );
  const events = [
    [
      "history:invalidated",
      "parseHistoryInvalidatedEvent",
      { type: "history-invalidated", revision: 1 },
    ],
    [
      "quick-armory:invalidated",
      "parseQuickArmoryInvalidatedEvent",
      { type: "quick-armory-invalidated" },
    ],
    [
      "settings:invalidated",
      "parseSettingsInvalidatedEvent",
      { type: "settings-invalidated", namespace: "shared" },
    ],
    [
      "lock-state:changed",
      "parseLockStateChangedEvent",
      { type: "lock-state-changed", locked: false },
    ],
    [
      "sync-status:changed",
      "parseSyncStatusChangedEvent",
      { type: "sync-status-changed", status: "live" },
    ],
    [
      "overlay-state:changed",
      "parseOverlayStateChangedEvent",
      { type: "overlay-state-changed", state },
    ],
    [
      "pairing:changed",
      "parsePairingChangedEvent",
      { type: "pairing-changed" },
    ],
  ].map(([channel, parser, input]) => ({
    channel,
    cases: [input, null, {}, { ...(input as object), unexpected: true }].map(
      (v) => evaluate(parser as string, v),
    ),
  }));
  await mkdir(path.join(outputRoot, "ipc-settings-category"), {
    recursive: true,
  });
  await writeFile(
    path.join(outputRoot, "ipc-settings-category/ipc.json"),
    JSON.stringify({ channels, cases, events }, null, 2) + "\n",
  );
}
