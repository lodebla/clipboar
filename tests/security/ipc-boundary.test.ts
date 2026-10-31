// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import { DESKTOP_IPC_CHANNELS } from "../../src/desktop-bridge/channels";
import { registerDesktopIpcHandlers } from "../../src-electron/ipc/register-handlers";
import {
  MAX_HISTORY_TRANSFER_CHARS,
  MAX_IPC_REQUEST_CHARS,
  MAX_OPAQUE_ID_CHARS,
  parseDesktopSettingsPatch,
} from "../../src/desktop-bridge/validation";
import { surfaceMayInvoke } from "../../src-electron/runtime/app-runtime";
import { MAX_DERIVED_IMAGE_CHARS } from "../../src/shared/derived-image";

type FixtureIpcHandler = (event: unknown, payload: unknown) => Promise<unknown>;

const electron = vi.hoisted(() => ({
  ipcMain: {
    handle: vi.fn<(channel: string, handler: FixtureIpcHandler) => void>(),
    removeHandler: vi.fn(),
  },
}));
vi.mock("electron", () => electron);

const channels = Object.values(DESKTOP_IPC_CHANNELS);
describe("quick paste shortcut boundary", () => {
  it("accepts all nine bounded shortcut fields and rejects unknown fields", () => {
    for (let index = 1; index <= 9; index++) {
      const patch = { shortcuts: { [`pasteItem${index}`]: `Control+Alt+${index}` } };
      expect(parseDesktopSettingsPatch(patch)).toEqual(patch);
    }
    expect(parseDesktopSettingsPatch({ shortcuts: { pasteItem10: "Control+Alt+0" } })).toBeNull();
    expect(parseDesktopSettingsPatch({ shortcuts: { pasteItem1: 1 } })).toBeNull();
  });
});
/**
 * The accepted request with its first string (or string-array) field made too
 * large — same shape, only the size is wrong. Requests without such a field
 * are replaced by a payload above the serialized request bound.
 */
function oversizedRequest(
  channel: string,
  valid: Record<string, unknown>,
): unknown {
  if (channel === DESKTOP_IPC_CHANNELS.historyImport)
    return { json: "x".repeat(MAX_HISTORY_TRANSFER_CHARS + 1) };
  if (channel === DESKTOP_IPC_CHANNELS.historyAddDerivedImage)
    return { dataUrl: "x".repeat(MAX_DERIVED_IMAGE_CHARS + 1) };
  const huge = "x".repeat(MAX_IPC_REQUEST_CHARS + 1);
  for (const [key, value] of Object.entries(valid)) {
    if (typeof value === "string") return { ...valid, [key]: huge };
    if (Array.isArray(value) && typeof value[0] === "string")
      return { ...valid, [key]: [huge] };
  }
  return huge;
}
const query = {
  clientId: "tooltip",
  token: 1,
  query: "",
  category: "all",
  filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
  offset: 0,
  limit: 30,
};
const owningSender = { id: 99 };

function validRequest(channel: string): Record<string, unknown> {
  if (channel === DESKTOP_IPC_CHANNELS.historyQuery) return query;
  if (channel === DESKTOP_IPC_CHANNELS.tooltipSetPreviewOpen) return { open: true };
  if (channel === DESKTOP_IPC_CHANNELS.historyDeleteItems)
    return { ids: ["clip-1"] };
  if (channel === DESKTOP_IPC_CHANNELS.historyRestoreDelete)
    return { undoToken: "undo-1" };
  if (channel === DESKTOP_IPC_CHANNELS.historySetPinned)
    return { id: "clip-1", isPinned: true };
  if (channel === DESKTOP_IPC_CHANNELS.historyUpdateLanguage)
    return { id: "clip-1", language: "text" };
  if (channel === DESKTOP_IPC_CHANNELS.historySetOcrText)
    return { id: "clip-1", text: "Fattura 42" };
  if (channel === DESKTOP_IPC_CHANNELS.historyReplaceContent)
    return { id: "clip-1", content: "testo modificato" };
  if (channel === DESKTOP_IPC_CHANNELS.historyAddDerivedImage)
    return { dataUrl: "data:image/png;base64,YQ==" };
  if (channel === DESKTOP_IPC_CHANNELS.historySetSnippetTag)
    return { id: "clip-1", tag: "firma" };
  if (channel === DESKTOP_IPC_CHANNELS.historyGetBySnippetTag)
    return { tag: "firma" };
  if (channel === DESKTOP_IPC_CHANNELS.historyGetAppIcon)
    return { executable: "C:/Windows/notepad.exe" };
  if (channel === DESKTOP_IPC_CHANNELS.settingsGetIgnoredAppIcon)
    return { executable: "C:/Windows/notepad.exe" };
  if (channel === DESKTOP_IPC_CHANNELS.historyAssignQuickSlot)
    return { slot: 1, itemId: "clip-1", replace: false };
  if (channel === DESKTOP_IPC_CHANNELS.historyRemoveQuickSlot)
    return { slot: 1 };
  if (channel === DESKTOP_IPC_CHANNELS.settingsUpdateShared)
    return { themeName: "nord" };
  if (channel === DESKTOP_IPC_CHANNELS.settingsUpdateDesktop)
    return { watcherPaused: true };
  if (
    channel === DESKTOP_IPC_CHANNELS.pasteExecute ||
    channel === DESKTOP_IPC_CHANNELS.clipboardCopyItem
  )
    return { itemId: "clip-1", source: "tooltip" };
  if (channel === DESKTOP_IPC_CHANNELS.clipboardCopyItems || channel === DESKTOP_IPC_CHANNELS.clipboardPasteItems)
    return { itemIds: ["clip-1"], source: "tooltip" };
  if (channel === DESKTOP_IPC_CHANNELS.overlayGetState)
    return { surface: "tooltip" };
  if (channel === DESKTOP_IPC_CHANNELS.cryptoUnlock)
    return { passphrase: "correct horse battery staple" };
  if (channel === DESKTOP_IPC_CHANNELS.cryptoUnlockRecovery)
    return { recoveryKey: "recovery-key" };
  if (channel === DESKTOP_IPC_CHANNELS.cryptoRotatePassphrase)
    return {
      currentPassphrase: "old password",
      nextPassphrase: "new password",
    };
  if (channel === DESKTOP_IPC_CHANNELS.cryptoEnableEncryption)
    return { passphrase: "new password", recoveryConfirmation: "ABCDE-FGHJK" };
  if (channel === DESKTOP_IPC_CHANNELS.cryptoResetPassphrase)
    return { recoveryKey: "ABCDE-FGHJK", nextPassphrase: "new password" };
  if (channel === DESKTOP_IPC_CHANNELS.historyImport) return { json: "[]" };
  if (
    channel === DESKTOP_IPC_CHANNELS.pairingApprove ||
    channel === DESKTOP_IPC_CHANNELS.pairingReject ||
    channel === DESKTOP_IPC_CHANNELS.pairingRevoke
  )
    return { pairingId: "browser_123" };
  if (channel === DESKTOP_IPC_CHANNELS.onboardingComplete)
    return { browserPairing: "postponed" };
  if (channel === DESKTOP_IPC_CHANNELS.shellOpenLink)
    return { itemId: "clip-1" };
  if (
    channel === DESKTOP_IPC_CHANNELS.historyGetPayload ||
    channel === DESKTOP_IPC_CHANNELS.historyStartImageDrag ||
    channel === DESKTOP_IPC_CHANNELS.historyGetFileAvailability ||
    channel === DESKTOP_IPC_CHANNELS.historyGetThumbnail
  )
    return { id: "clip-1" };
  if (channel === DESKTOP_IPC_CHANNELS.historyGetLinkPreview)
    return { itemId: "clip-1" };
  return {};
}

let handlers: Map<string, FixtureIpcHandler>;
let calls: Mock;
beforeEach(() => {
  electron.ipcMain.handle.mockReset();
  calls = vi.fn();
  const controller = new Proxy({}, { get: () => calls });
  const controllers = new Proxy({}, { get: () => controller });
  registerDesktopIpcHandlers(
    controllers as never,
    ((event: { sender?: unknown }) => event.sender === owningSender) as never,
  );
  handlers = new Map(electron.ipcMain.handle.mock.calls);
});

describe("main-process IPC boundary", () => {
  it("registers one handler per request in the channel registry", () => {
    expect(new Set(channels).size).toBe(channels.length);
    expect(handlers.size).toBe(channels.length);
    expect([...handlers.keys()].sort()).toEqual([...channels].sort());
    console.info(`IPC security gate: ${channels.length} channels`);
  });

  it.each(channels)(
    "rejects four hostile inputs to %s before reaching a controller",
    async (channel) => {
      const handler = handlers.get(channel)!;
      const valid = validRequest(channel);
      // Prove this channel's unauthorized case carries an otherwise accepted request.
      await handler({ sender: owningSender }, valid).catch(() => undefined);
      expect(
        calls,
        `${channel}: valid fixture must reach controller`,
      ).toHaveBeenCalledOnce();
      calls.mockClear();
      const cases: Array<[string, unknown, unknown]> = [
        ["malformed", null, { sender: owningSender }],
        [
          "oversized",
          oversizedRequest(channel, valid),
          { sender: owningSender },
        ],
        [
          "unknown field",
          { ...valid, __unexpected: true },
          { sender: owningSender },
        ],
        ["unauthorized window", valid, { sender: { id: 12345 } }],
      ];
      for (const [kind, payload, event] of cases) {
        await expect(
          handler(event, payload),
          `${channel}: ${kind}`,
        ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
        expect(
          calls,
          `${channel}: ${kind} reached controller`,
        ).not.toHaveBeenCalled();
      }
    },
  );

  it("authorizes each surface for exactly the channels its renderer calls", () => {
    const C = DESKTOP_IPC_CHANNELS;
    const allowed = (surface: "tooltip" | "armory" | "settings") =>
      channels
        .filter((channel) =>
          surfaceMayInvoke(surface, channel, {
            surface: surface === "armory" ? "quick-armory" : "tooltip",
          }),
        )
        .sort();
    // Mirrors the renderer clients (preload method → channel).
    expect(allowed("armory")).toEqual(
      [
        C.historyGetArmorySession,
        C.historyGetThumbnail,
        C.historyGetFileAvailability,
        C.historyGetLinkPreview,
        C.historyGetAppIcon,
        C.pasteExecute,
        C.overlayHideArmory,
        C.overlayGetState,
        C.settingsGetShared,
        C.syncGetStatus,
      ].sort(),
    );
    const tooltip = allowed("tooltip");
    const settings = allowed("settings");
    for (const channel of [
      C.historyGetArmorySession,
      C.overlayHideArmory,
      C.cryptoLock,
      C.cryptoRotatePassphrase,
      C.cryptoUnlockRecovery,
      C.cryptoPrepareEncryption,
      C.cryptoEnableEncryption,
      C.cryptoResetPassphrase,
      C.historyClear,
      C.historyExport,
      C.historyImport,
      C.diagnosticsExport,
      C.pairingApprove,
      C.pairingRevoke,
      C.settingsReset,
    ]) {
      expect(tooltip, channel).not.toContain(channel);
    }
    for (const channel of [
      C.pasteExecute,
      C.clipboardCopyItem,
      C.clipboardCopyItems,
      C.clipboardPasteItems,
      C.overlayHideTooltip,
      C.overlayGetState,
      C.historyGetPayload,
      C.historyGetLinkPreview,
      C.shellOpenLink,
      C.historyDeleteItems,
    ]) {
      expect(settings, channel).not.toContain(channel);
    }
    for (const channel of [C.cryptoPrepareEncryption, C.cryptoEnableEncryption, C.cryptoResetPassphrase]) {
      expect(settings).toContain(channel);
      expect(allowed("armory")).not.toContain(channel);
    }
    expect(tooltip).toContain(C.historyQuery);
    expect(tooltip).toContain(C.historyStartImageDrag);
    expect(settings).not.toContain(C.historyStartImageDrag);
    expect(allowed("armory")).not.toContain(C.historyStartImageDrag);
    expect(tooltip).toContain(C.historyGetLinkPreview);
    expect(tooltip).toContain(C.tooltipSetPreviewOpen);
    expect(settings).not.toContain(C.tooltipSetPreviewOpen);
    expect(allowed("armory")).not.toContain(C.tooltipSetPreviewOpen);
    // Preview editing, snippet tags and OCR are Tooltip-only; source-app icons serve both overlays.
    for (const channel of [
      C.historySetOcrText,
      C.historyReplaceContent,
      C.historyAddDerivedImage,
      C.historySetSnippetTag,
      C.historyGetBySnippetTag,
    ]) {
      expect(tooltip, channel).toContain(channel);
      expect(settings, channel).not.toContain(channel);
      if (channel === C.historyAddDerivedImage) expect(allowed("armory")).not.toContain(channel);
    }
    expect(allowed("armory")).toContain(C.historyGetAppIcon);
    expect(settings).toContain(C.pairingApprove);
    expect(settings).toContain(C.settingsPickIgnoredAppExecutable);
    expect(tooltip).not.toContain(C.settingsPickIgnoredAppExecutable);
    expect(allowed("armory")).not.toContain(C.settingsPickIgnoredAppExecutable);
    expect(settings).toContain(C.settingsGetIgnoredAppIcon);
    expect(tooltip).not.toContain(C.settingsGetIgnoredAppIcon);
    expect(allowed("armory")).not.toContain(C.settingsGetIgnoredAppIcon);
    // Every channel is reachable from some surface (none is dead).
    expect(new Set([...tooltip, ...settings, ...allowed("armory")])).toEqual(
      new Set(channels),
    );
    // Overlay state only for the caller's own overlay.
    expect(
      surfaceMayInvoke("armory", C.overlayGetState, { surface: "tooltip" }),
    ).toBe(false);
    expect(
      surfaceMayInvoke("tooltip", C.overlayGetState, {
        surface: "quick-armory",
      }),
    ).toBe(false);
  });

  it("rejects paths, bytes and NUL IDs at the native drag boundary", async () => {
    const drag = handlers.get(DESKTOP_IPC_CHANNELS.historyStartImageDrag)!;
    for (const payload of [{ id: "clip-1", file: "/tmp/file.png" }, { id: "clip-1", icon: "data:image/png;base64,YQ==" }, { id: "clip\0" }]) {
      await expect(drag({ sender: owningSender }, payload)).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it("allows more than 1 MiB only for bounded derived raster captures", async () => {
    const dataUrl = `data:image/png;base64,${"A".repeat(2 * 1024 * 1024)}`;
    await handlers.get(DESKTOP_IPC_CHANNELS.historyAddDerivedImage)!({ sender: owningSender }, { dataUrl }).catch(() => undefined);
    expect(calls).toHaveBeenCalledWith(dataUrl);
    calls.mockClear();
    await expect(handlers.get(DESKTOP_IPC_CHANNELS.historyReplaceContent)!({ sender: owningSender }, { id: "clip-1", content: dataUrl })).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    expect(calls).not.toHaveBeenCalled();
  });
  it("bounds opaque ids and the serialized request size", async () => {
    const getPayload = handlers.get(DESKTOP_IPC_CHANNELS.historyGetPayload)!;
    await getPayload(
      { sender: owningSender },
      { id: "i".repeat(MAX_OPAQUE_ID_CHARS) },
    ).catch(() => undefined);
    expect(calls).toHaveBeenCalledOnce();
    calls.mockClear();
    await expect(
      getPayload(
        { sender: owningSender },
        { id: "i".repeat(MAX_OPAQUE_ID_CHARS + 1) },
      ),
    ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    // A shape-valid query whose search text alone exceeds the request bound.
    const queryHandler = handlers.get(DESKTOP_IPC_CHANNELS.historyQuery)!;
    await expect(
      queryHandler(
        { sender: owningSender },
        { ...query, query: "q".repeat(MAX_IPC_REQUEST_CHARS) },
      ),
    ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    expect(calls).not.toHaveBeenCalled();
  });
});

describe("bounded crypto secrets", () => {
  it.each([
    [DESKTOP_IPC_CHANNELS.cryptoUnlock, { passphrase: "x".repeat(4097) }],
    [DESKTOP_IPC_CHANNELS.cryptoUnlockRecovery, { recoveryKey: "x".repeat(257) }],
    [DESKTOP_IPC_CHANNELS.cryptoRotatePassphrase, { currentPassphrase: "old", nextPassphrase: "x".repeat(4097) }],
    [DESKTOP_IPC_CHANNELS.cryptoEnableEncryption, { passphrase: "x".repeat(4097), recoveryConfirmation: "key" }],
    [DESKTOP_IPC_CHANNELS.cryptoEnableEncryption, { passphrase: "secret", recoveryConfirmation: "x".repeat(257) }],
    [DESKTOP_IPC_CHANNELS.cryptoResetPassphrase, { recoveryKey: "x".repeat(257), nextPassphrase: "secret" }],
    [DESKTOP_IPC_CHANNELS.cryptoResetPassphrase, { recoveryKey: "key", nextPassphrase: "x".repeat(4097) }],
  ])("rejects raw over-limit input on %s", async (channel, payload) => {
    await expect(handlers.get(channel)!({ sender: owningSender }, payload)).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    expect(calls).not.toHaveBeenCalled();
  });
});
