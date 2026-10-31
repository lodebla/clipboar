import { ipcMain } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import {
  DESKTOP_IPC_CHANNELS,
  DESKTOP_IPC_EVENTS,
} from "../../src/desktop-bridge/channels";
import type { DesktopIpcChannel } from "../../src/desktop-bridge/channels";
import type {
  DesktopSurfaceSettings,
  SharedSettings,
} from "../../src/shared/desktop-settings";
import type { HistoryMutation } from "../../src/shared/history-repository";
import type { ClipboardItem } from "../../src/shared/types";
import type {
  HistoryPage,
  HistoryPayloadResponse,
  HistoryQuery,
  HistoryThumbnailResponse,
} from "../../src/shared/history-query";
import type { LinkPreview } from "../../src/shared/link-preview";
import type {
  CopyItemsRequest,
  PasteResult,
  PasteExecuteRequest,
} from "../../src/shared/paste-contracts";
import type {
  QuickArmorySession,
  QuickSlotView,
} from "../../src/shared/quick-armory";
import type { QuickSlotNumber } from "../../src/shared/quick-slots";
import type {
  QuickSlotMutationResult,
  SurfaceSyncStatus,
} from "../../src/shared/surface-client";
import type { DesktopPairingState } from "../../src/shared/pairing-contracts";
import type {
  OverlayState,
  OverlaySurface,
} from "../../src/shared/desktop-overlay";
import { MAX_DERIVED_IMAGE_CHARS } from "../../src/shared/derived-image";
import type { CryptoActionError } from "../../src/shared/passphrase-policy";
import {
  parseAssignQuickSlotRequest,
  parseClipIdRequest,
  parseImageDragRequest,
  parseClipIdsRequest,
  parseCryptoStatusResponse,
  parseDesktopSettingsPatch,
  parseDesktopSettingsResponse,
  parseIgnoredAppExecutableResponse,
  parseEmptyRequest,
  parseHistoryPageResponse,
  parseHistoryQueryRequest,
  parseMutationResponse,
  parsePassphraseRequest,
  parsePasteResultResponse,
  parsePasteExecuteRequest,
  parsePayloadResponse,
  parseQuickSlotMutationResponse,
  parseQuickSlotViewsResponse,
  parseQuickArmorySessionResponse,
  parseRemoveQuickSlotRequest,
  parseSetPinnedRequest,
  parseSharedSettingsPatch,
  parseSharedSettingsResponse,
  parseSyncStatusResponse,
  parseThumbnailResponse,
  parseLinkPreviewRequest,
  parseLinkPreviewResponse,
  parseUndoTokenRequest,
  parseUnlockResponse,
  parseUpdateLanguageRequest,
  parseSetOcrTextRequest,
  parseAddDerivedImageRequest,
  parseReplaceContentRequest,
  parseSetSnippetTagRequest,
  parseSnippetTagRequest,
  parseSnippetItemResponse,
  parseAppIconRequest,
  parseAppIconResponse,
  parseVoidResponse,
  parseBooleanResponse,
  parseOpenLinkRequest,
  parseRecoveryKeyRequest,
  parseRotatePassphraseRequest,
  parseEnableEncryptionRequest,
  parseResetPassphraseRequest,
  parseCryptoActionResponse,
  parseCommandResponse,
  parseHistoryImportRequest,
  parseHistoryImportResponse,
  parseTextResponse,
  parseDiagnosticsResponse,
  parseCopyItemsRequest,
  parseOpenLinkResponse,
  parseOverlayStateResponse,
  parseOverlaySurfaceRequest,
  parseSetPreviewOpenRequest,
  parsePairingIdRequest,
  parsePairingStartResponse,
  parseDesktopPairingStateResponse,
  requireValid,
  IpcPayloadError,
  requestFits,
  parseOnboardingStateResponse,
  parseOnboardingCompleteRequest,
  type OnboardingStateResponse,
  type DesktopSettingsPatch,
} from "../../src/desktop-bridge/validation";

/**
 * Typed controller contracts served behind the desktop IPC bridge. The IPC
 * layer is the only caller: request payloads arrive already validated and
 * controller responses are validated before they reach the renderer, so a
 * controller never sees unvalidated renderer data and a renderer never sees
 * an unvalidated controller value.
 */
export interface DesktopHistoryController {
  queryHistory(query: HistoryQuery): Promise<HistoryPage>;
  getPayload(id: string): Promise<HistoryPayloadResponse>;
  getThumbnail(id: string): Promise<HistoryThumbnailResponse>;
  getLinkPreview(itemId: string): Promise<LinkPreview | null>;
  deleteItems(ids: string[]): Promise<HistoryMutation>;
  restoreDelete(undoToken: string): Promise<HistoryMutation>;
  setPinned(id: string, isPinned: boolean): Promise<HistoryMutation>;
  updateLanguage(id: string, language: string): Promise<HistoryMutation>;
  setOcrText(id: string, text: string): Promise<HistoryMutation>;
  replaceItemContent(id: string, content: string): Promise<HistoryMutation>;
  addDerivedImage(dataUrl: string): Promise<HistoryMutation>;
  setSnippetTag(id: string, tag: string | null): Promise<HistoryMutation>;
  getItemBySnippetTag(tag: string): Promise<ClipboardItem | null>;
  /** PNG data URL of a history-referenced source app's icon, or `null`. */
  getAppIcon(executable: string): Promise<string | null>;
  getFileAvailability(id: string): Promise<boolean>;
  getQuickSlots(): Promise<QuickSlotView[]>;
  assignQuickSlot(
    slot: QuickSlotNumber,
    itemId: string,
    replace: boolean,
  ): Promise<QuickSlotMutationResult>;
  removeQuickSlot(slot: QuickSlotNumber): Promise<QuickSlotMutationResult>;
  /** Summary-only Quick Armory session (mode, entries, slots, selection). */
  getArmorySession(): Promise<QuickArmorySession>;
  /** Deletes every clip (Undo token returned like any delete). */
  clearHistory(): Promise<HistoryMutation>;
  /** User-initiated plaintext export of the history as JSON text. */
  exportHistory(): Promise<string>;
  /** Imports clips from an exported JSON document. */
  importHistory(json: string): Promise<{ imported: number; skipped: number }>;
}

export interface DesktopSettingsController {
  getSharedSettings(): Promise<SharedSettings>;
  updateSharedSettings(patch: Partial<SharedSettings>): Promise<SharedSettings>;
  getDesktopSettings(): Promise<DesktopSurfaceSettings>;
  updateDesktopSettings(patch: DesktopSettingsPatch): Promise<DesktopSurfaceSettings>;
  pickIgnoredAppExecutable(): Promise<string | null>;
  getIgnoredAppIcon(executable: string): Promise<string | null>;
  /** Restores shared and surface-local settings to their defaults. */
  resetSettings(): Promise<void>;
}

export interface DesktopPasteController {
  paste(request: PasteExecuteRequest): Promise<PasteResult>;
  copy(request: PasteExecuteRequest): Promise<PasteResult>;
  copyItems(request: CopyItemsRequest): Promise<PasteResult>;
  pasteItems?(request: CopyItemsRequest): Promise<PasteResult>;
}

export interface DesktopOverlayController {
  hideTooltip(): Promise<void>;
  setPreviewOpen(open: boolean): Promise<void>;
  hideArmory(): Promise<void>;
  getState(surface: OverlaySurface): Promise<OverlayState>;
  openSettings(): Promise<void>;
}

export interface DesktopShellController {
  /** Opens an http(s) link item in the default browser; main resolves the URL. */
  openLink(itemId: string): Promise<{ success: boolean; error?: string }>;
}

export interface DesktopCryptoController {
  getStatus(): Promise<{
    mode: "plain" | "encrypted";
    locked: boolean;
    keyVersion: number;
  }>;
  unlockWithPassphrase(passphrase: string): Promise<
    | { success: true; mode: "plain" | "encrypted"; keyVersion: number }
    | { success: false; error: string }
  >;
  unlockWithRecoveryKey(recoveryKey: string): Promise<
    | { success: true; mode: "plain" | "encrypted"; keyVersion: number }
    | { success: false; error: string }
  >;
  rotatePassphrase(
    currentPassphrase: string,
    nextPassphrase: string,
  ): Promise<{ success: boolean; error?: CryptoActionError }>;
  prepareEncryption(): Promise<string>;
  enableEncryption(passphrase: string, recoveryConfirmation: string): Promise<{ success: boolean; error?: CryptoActionError }>;
  resetPassphrase(recoveryKey: string, nextPassphrase: string): Promise<{ success: boolean; error?: CryptoActionError }>;
  lock(): Promise<void>;
}

export interface DesktopDiagnosticsController {
  snapshot(): Promise<Record<string, unknown>>;
  export(): Promise<string>;
}

export interface DesktopSyncController {
  getStatus(): Promise<SurfaceSyncStatus>;
}
export interface DesktopPairingController {
  getState(): Promise<DesktopPairingState>;
  start(): Promise<{ code: string; expiresAt: number }>;
  cancel(): Promise<void>;
  approve(pairingId: string): Promise<DesktopPairingState>;
  reject(pairingId: string): Promise<DesktopPairingState>;
  revoke(pairingId: string): Promise<DesktopPairingState>;
}


export interface DesktopOnboardingController {
  getState(): Promise<OnboardingStateResponse>;
  complete(browserPairing: "paired" | "postponed"): Promise<void>;
}

export interface DesktopIpcControllers {
  history: DesktopHistoryController;
  imageDrag?: { startImageDrag(id: string): Promise<void> };
  settings: DesktopSettingsController;
  paste: DesktopPasteController;
  overlays: DesktopOverlayController;
  crypto: DesktopCryptoController;
  sync: DesktopSyncController;
  pairing: DesktopPairingController;
  shell: DesktopShellController;
  diagnostics: DesktopDiagnosticsController;
  onboarding: DesktopOnboardingController;
}

interface ChannelBinding {
  /** Validates the renderer payload and returns the controller arguments. */
  request(payload: unknown): unknown[];
  /** Calls the controller with the validated arguments. */
  call(controllers: DesktopIpcControllers, args: unknown[]): Promise<unknown>;
  /** Validates the controller response before it is returned to the renderer. */
  response(value: unknown): unknown;
}

function emptyRequest(payload: unknown): unknown[] {
  requireValid(parseEmptyRequest(payload));
  return [];
}

const BINDINGS: Record<string, ChannelBinding> = {
  [DESKTOP_IPC_CHANNELS.historyQuery]: {
    request: (payload) => [requireValid(parseHistoryQueryRequest(payload))],
    call: (controllers, [query]) =>
      controllers.history.queryHistory(query as HistoryQuery),
    response: (value) => requireValid(parseHistoryPageResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyGetPayload]: {
    request: (payload) => [requireValid(parseClipIdRequest(payload))],
    call: (controllers, [id]) => controllers.history.getPayload(id as string),
    response: (value) => requireValid(parsePayloadResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyGetThumbnail]: {
    request: (payload) => [requireValid(parseClipIdRequest(payload))],
    call: (controllers, [id]) => controllers.history.getThumbnail(id as string),
    response: (value) => requireValid(parseThumbnailResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyStartImageDrag]: {
    request: (payload) => [requireValid(parseImageDragRequest(payload))],
    call: (controllers, [id]) => {
      if (!controllers.imageDrag) throw new Error("IMAGE_DRAG_UNAVAILABLE");
      return controllers.imageDrag.startImageDrag(id as string);
    },
    response: (value) => {
      if (parseVoidResponse(value) === null) throw new IpcPayloadError();
      return undefined;
    },
  },
  [DESKTOP_IPC_CHANNELS.historyGetLinkPreview]: {
    request: (payload) => [
      requireValid(parseLinkPreviewRequest(payload)).itemId,
    ],
    call: (controllers, [itemId]) =>
      controllers.history.getLinkPreview(itemId as string),
    response: (value) => {
      const preview = parseLinkPreviewResponse(value);
      if (preview === undefined) throw new IpcPayloadError();
      return preview;
    },
  },
  [DESKTOP_IPC_CHANNELS.historyDeleteItems]: {
    request: (payload) => [requireValid(parseClipIdsRequest(payload))],
    call: (controllers, [ids]) => controllers.history.deleteItems(ids as string[]),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyRestoreDelete]: {
    request: (payload) => [requireValid(parseUndoTokenRequest(payload))],
    call: (controllers, [undoToken]) =>
      controllers.history.restoreDelete(undoToken as string),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historySetPinned]: {
    request: (payload) => {
      const parsed = requireValid(parseSetPinnedRequest(payload));
      return [parsed.id, parsed.isPinned];
    },
    call: (controllers, [id, isPinned]) =>
      controllers.history.setPinned(id as string, isPinned as boolean),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyUpdateLanguage]: {
    request: (payload) => {
      const parsed = requireValid(parseUpdateLanguageRequest(payload));
      return [parsed.id, parsed.language];
    },
    call: (controllers, [id, language]) =>
      controllers.history.updateLanguage(id as string, language as string),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historySetOcrText]: {
    request: (payload) => {
      const parsed = requireValid(parseSetOcrTextRequest(payload));
      return [parsed.id, parsed.text];
    },
    call: (controllers, [id, text]) =>
      controllers.history.setOcrText(id as string, text as string),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyAddDerivedImage]: {
    request: (payload) => [requireValid(parseAddDerivedImageRequest(payload)).dataUrl],
    call: (controllers, [dataUrl]) => controllers.history.addDerivedImage(dataUrl as string),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyReplaceContent]: {
    request: (payload) => {
      const parsed = requireValid(parseReplaceContentRequest(payload));
      return [parsed.id, parsed.content];
    },
    call: (controllers, [id, content]) =>
      controllers.history.replaceItemContent(id as string, content as string),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historySetSnippetTag]: {
    request: (payload) => {
      const parsed = requireValid(parseSetSnippetTagRequest(payload));
      return [parsed.id, parsed.tag];
    },
    call: (controllers, [id, tag]) =>
      controllers.history.setSnippetTag(id as string, tag as string | null),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyGetBySnippetTag]: {
    request: (payload) => [requireValid(parseSnippetTagRequest(payload)).tag],
    call: (controllers, [tag]) =>
      controllers.history.getItemBySnippetTag(tag as string),
    response: (value) => {
      const item = parseSnippetItemResponse(value);
      if (item === undefined) throw new IpcPayloadError();
      return item;
    },
  },
  [DESKTOP_IPC_CHANNELS.historyGetAppIcon]: {
    request: (payload) => [requireValid(parseAppIconRequest(payload)).executable],
    call: (controllers, [executable]) =>
      controllers.history.getAppIcon(executable as string),
    response: (value) => {
      const icon = parseAppIconResponse(value);
      if (icon === undefined) throw new IpcPayloadError();
      return icon;
    },
  },
  [DESKTOP_IPC_CHANNELS.historyGetFileAvailability]: {
    request: (payload) => [requireValid(parseClipIdRequest(payload))],
    call: (controllers, [id]) => controllers.history.getFileAvailability(id as string),
    response: (value) => requireValid(parseBooleanResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyGetQuickSlots]: {
    request: emptyRequest,
    call: (controllers) => controllers.history.getQuickSlots(),
    response: (value) => requireValid(parseQuickSlotViewsResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyAssignQuickSlot]: {
    request: (payload) => {
      const parsed = requireValid(parseAssignQuickSlotRequest(payload));
      return [parsed.slot, parsed.itemId, parsed.replace];
    },
    call: (controllers, [slot, itemId, replace]) =>
      controllers.history.assignQuickSlot(
        slot as QuickSlotNumber,
        itemId as string,
        replace as boolean,
      ),
    response: (value) => requireValid(parseQuickSlotMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyRemoveQuickSlot]: {
    request: (payload) => {
      const parsed = requireValid(parseRemoveQuickSlotRequest(payload));
      return [parsed.slot];
    },
    call: (controllers, [slot]) =>
      controllers.history.removeQuickSlot(slot as QuickSlotNumber),
    response: (value) => requireValid(parseQuickSlotMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyGetArmorySession]: {
    request: emptyRequest,
    call: (controllers) => controllers.history.getArmorySession(),
    response: (value) => requireValid(parseQuickArmorySessionResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.settingsGetShared]: {
    request: emptyRequest,
    call: (controllers) => controllers.settings.getSharedSettings(),
    response: (value) => requireValid(parseSharedSettingsResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.settingsUpdateShared]: {
    request: (payload) => [requireValid(parseSharedSettingsPatch(payload))],
    call: (controllers, [patch]) =>
      controllers.settings.updateSharedSettings(patch as Partial<SharedSettings>),
    response: (value) => requireValid(parseSharedSettingsResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.settingsGetDesktop]: {
    request: emptyRequest,
    call: (controllers) => controllers.settings.getDesktopSettings(),
    response: (value) => requireValid(parseDesktopSettingsResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.settingsUpdateDesktop]: {
    request: (payload) => [requireValid(parseDesktopSettingsPatch(payload))],
    call: (controllers, [patch]) =>
      controllers.settings.updateDesktopSettings(patch as DesktopSettingsPatch),
    response: (value) => requireValid(parseDesktopSettingsResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.settingsPickIgnoredAppExecutable]: {
    request: emptyRequest,
    call: (controllers) => controllers.settings.pickIgnoredAppExecutable(),
    response: (value) => {
      const parsed = parseIgnoredAppExecutableResponse(value);
      if (parsed === undefined) throw new IpcPayloadError();
      return parsed;
    },
  },
  [DESKTOP_IPC_CHANNELS.settingsGetIgnoredAppIcon]: {
    request: (payload) => [requireValid(parseAppIconRequest(payload)).executable],
    call: (controllers, [executable]) => controllers.settings.getIgnoredAppIcon(executable as string),
    response: (value) => {
      const parsed = parseAppIconResponse(value);
      if (parsed === undefined) throw new IpcPayloadError();
      return parsed;
    },
  },
  [DESKTOP_IPC_CHANNELS.pasteExecute]: {
    request: (payload) => [requireValid(parsePasteExecuteRequest(payload))],
    call: (controllers, [request]) =>
      controllers.paste.paste(request as PasteExecuteRequest),
    response: (value) => requireValid(parsePasteResultResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.clipboardCopyItem]: {
    request: (payload) => [requireValid(parsePasteExecuteRequest(payload))],
    call: (controllers, [request]) =>
      controllers.paste.copy(request as PasteExecuteRequest),
    response: (value) => requireValid(parsePasteResultResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.clipboardCopyItems]: {
    request: (payload) => [requireValid(parseCopyItemsRequest(payload))],
    call: (controllers, [request]) =>
      controllers.paste.copyItems(request as CopyItemsRequest),
    response: (value) => requireValid(parsePasteResultResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.clipboardPasteItems]: {
    request: (payload) => [requireValid(parseCopyItemsRequest(payload))],
    call: (controllers, [request]) => {
      if (!controllers.paste.pasteItems) throw new Error("PASTE_UNAVAILABLE");
      return controllers.paste.pasteItems(request as CopyItemsRequest);
    },
    response: (value) => requireValid(parsePasteResultResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.shellOpenLink]: {
    request: (payload) => [requireValid(parseOpenLinkRequest(payload))],
    call: (controllers, [itemId]) => controllers.shell.openLink(itemId as string),
    response: (value) => requireValid(parseOpenLinkResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.overlayGetState]: {
    request: (payload) => [requireValid(parseOverlaySurfaceRequest(payload))],
    call: (controllers, [surface]) =>
      controllers.overlays.getState(surface as OverlaySurface),
    response: (value) => requireValid(parseOverlayStateResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.overlayOpenSettings]: {
    request: emptyRequest,
    call: (controllers) => controllers.overlays.openSettings(),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.tooltipSetPreviewOpen]: {
    request: (payload) => [requireValid(parseSetPreviewOpenRequest(payload)).open],
    call: (controllers, [open]) => controllers.overlays.setPreviewOpen(open as boolean),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.overlayHideTooltip]: {
    request: emptyRequest,
    call: (controllers) => controllers.overlays.hideTooltip(),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.overlayHideArmory]: {
    request: emptyRequest,
    call: (controllers) => controllers.overlays.hideArmory(),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoGetStatus]: {
    request: emptyRequest,
    call: (controllers) => controllers.crypto.getStatus(),
    response: (value) => requireValid(parseCryptoStatusResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoUnlock]: {
    request: (payload) => {
      const parsed = requireValid(parsePassphraseRequest(payload));
      return [parsed.passphrase];
    },
    call: (controllers, [passphrase]) =>
      controllers.crypto.unlockWithPassphrase(passphrase as string),
    response: (value) => requireValid(parseUnlockResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoLock]: {
    request: emptyRequest,
    call: (controllers) => controllers.crypto.lock(),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoUnlockRecovery]: {
    request: (payload) => [requireValid(parseRecoveryKeyRequest(payload)).recoveryKey],
    call: (controllers, [recoveryKey]) =>
      controllers.crypto.unlockWithRecoveryKey(recoveryKey as string),
    response: (value) => requireValid(parseUnlockResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoRotatePassphrase]: {
    request: (payload) => {
      const parsed = requireValid(parseRotatePassphraseRequest(payload));
      return [parsed.currentPassphrase, parsed.nextPassphrase];
    },
    call: (controllers, [current, next]) =>
      controllers.crypto.rotatePassphrase(current as string, next as string),
    response: (value) => requireValid(parseCryptoActionResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoPrepareEncryption]: {
    request: emptyRequest,
    call: (controllers) => controllers.crypto.prepareEncryption(),
    response: (value) => requireValid(parseTextResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoEnableEncryption]: {
    request: (payload) => {
      const parsed = requireValid(parseEnableEncryptionRequest(payload));
      return [parsed.passphrase, parsed.recoveryConfirmation];
    },
    call: (controllers, [passphrase, confirmation]) =>
      controllers.crypto.enableEncryption(passphrase as string, confirmation as string),
    response: (value) => requireValid(parseCryptoActionResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.cryptoResetPassphrase]: {
    request: (payload) => {
      const parsed = requireValid(parseResetPassphraseRequest(payload));
      return [parsed.recoveryKey, parsed.nextPassphrase];
    },
    call: (controllers, [recoveryKey, next]) =>
      controllers.crypto.resetPassphrase(recoveryKey as string, next as string),
    response: (value) => requireValid(parseCryptoActionResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.settingsReset]: {
    request: emptyRequest,
    call: (controllers) => controllers.settings.resetSettings(),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyClear]: {
    request: emptyRequest,
    call: (controllers) => controllers.history.clearHistory(),
    response: (value) => requireValid(parseMutationResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyExport]: {
    request: emptyRequest,
    call: (controllers) => controllers.history.exportHistory(),
    response: (value) => requireValid(parseTextResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.historyImport]: {
    request: (payload) => [requireValid(parseHistoryImportRequest(payload)).json],
    call: (controllers, [json]) => controllers.history.importHistory(json as string),
    response: (value) => requireValid(parseHistoryImportResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.onboardingGetState]: {
    request: emptyRequest,
    call: (controllers) => controllers.onboarding.getState(),
    response: (value) => requireValid(parseOnboardingStateResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.onboardingComplete]: {
    request: (payload) => [requireValid(parseOnboardingCompleteRequest(payload)).browserPairing],
    call: (controllers, [status]) => controllers.onboarding.complete(status as "paired" | "postponed"),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.diagnosticsGet]: {
    request: emptyRequest,
    call: (controllers) => controllers.diagnostics.snapshot(),
    response: (value) => requireValid(parseDiagnosticsResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.diagnosticsExport]: {
    request: emptyRequest,
    call: (controllers) => controllers.diagnostics.export(),
    response: (value) => requireValid(parseTextResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.syncGetStatus]: {
    request: emptyRequest,
    call: (controllers) => controllers.sync.getStatus(),
    response: (value) => requireValid(parseSyncStatusResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.pairingGetState]: {
    request: emptyRequest,
    call: (controllers) => controllers.pairing.getState(),
    response: (value) => requireValid(parseDesktopPairingStateResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.pairingStart]: {
    request: emptyRequest,
    call: (controllers) => controllers.pairing.start(),
    response: (value) => requireValid(parsePairingStartResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.pairingCancel]: {
    request: emptyRequest,
    call: (controllers) => controllers.pairing.cancel(),
    response: (value) => requireValid(parseVoidResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.pairingApprove]: {
    request: (payload) => [requireValid(parsePairingIdRequest(payload)).pairingId],
    call: (controllers, [pairingId]) => controllers.pairing.approve(pairingId as string),
    response: (value) => requireValid(parseDesktopPairingStateResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.pairingReject]: {
    request: (payload) => [requireValid(parsePairingIdRequest(payload)).pairingId],
    call: (controllers, [pairingId]) => controllers.pairing.reject(pairingId as string),
    response: (value) => requireValid(parseDesktopPairingStateResponse(value)),
  },
  [DESKTOP_IPC_CHANNELS.pairingRevoke]: {
    request: (payload) => [requireValid(parsePairingIdRequest(payload)).pairingId],
    call: (controllers, [pairingId]) => controllers.pairing.revoke(pairingId as string),
    response: (value) => requireValid(parseDesktopPairingStateResponse(value)),
  },
};

export interface DesktopIpcRegistration {
  /** Removes every registered request handler. */
  dispose(): void;
}

/**
 * Registers exactly one validated handler per request channel. Event channels
 * are never registered as request handlers; renderers receive them only
 * through the fixed preload subscriptions.
 */
export function registerDesktopIpcHandlers(
  controllers: DesktopIpcControllers,
  authorizeSender: (event: IpcMainInvokeEvent, channel: DesktopIpcChannel, payload: unknown) => boolean,
): DesktopIpcRegistration {
  const registered: Array<
    [string, (event: IpcMainInvokeEvent, payload: unknown) => Promise<unknown>]
  > = [];

  for (const channel of Object.values(DESKTOP_IPC_CHANNELS)) {
    const binding = BINDINGS[channel];
    if (!binding) {
      throw new Error(`No IPC binding registered for channel "${channel}"`);
    }
    const handler = async (event: IpcMainInvokeEvent, payload: unknown) => {
      if (!authorizeSender(event, channel, payload)) throw new IpcPayloadError();
      const requestLimit = channel === DESKTOP_IPC_CHANNELS.historyAddDerivedImage ? MAX_DERIVED_IMAGE_CHARS + 64 : undefined;
      if (channel !== DESKTOP_IPC_CHANNELS.historyImport && !requestFits(payload, requestLimit)) throw new IpcPayloadError();
      const args = binding.request(payload);
      const response = await binding.call(controllers, args);
      return binding.response(response);
    };
    ipcMain.handle(channel, handler);
    registered.push([channel, handler]);
  }

  for (const event of Object.values(DESKTOP_IPC_EVENTS)) {
    if (event in BINDINGS) {
      throw new Error(`Event channel "${event}" must not be a request channel`);
    }
  }

  return {
    dispose() {
      for (const [channel] of registered) {
        ipcMain.removeHandler(channel);
      }
      registered.length = 0;
    },
  };
}
