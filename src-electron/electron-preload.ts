import { contextBridge, ipcRenderer } from 'electron';
import type {
  ClipboardDesktopApi,
  DesktopHistoryInvalidation,
  DesktopLockStateInvalidation,
  DesktopQuickArmoryInvalidation,
  DesktopSettingsInvalidation,
  DesktopOverlayStateEvent,
  DesktopSyncStatusInvalidation,
  DesktopPairingInvalidation,
} from '../src/types/desktop-bridge';
import {
  parseAssignQuickSlotRequest,
  parseClipIdRequest,
  parseImageDragRequest,
  parseClipIdsRequest,
  parseCryptoStatusResponse,
  parseDesktopSettingsPatch,
  parseDesktopSettingsResponse,
  parseIgnoredAppExecutableResponse,
  parseHistoryInvalidatedEvent,
  parseHistoryPageResponse,
  parseHistoryQueryRequest,
  parseLockStateChangedEvent,
  parseMutationResponse,
  parsePassphraseRequest,
  parsePasteResultResponse,
  parsePasteExecuteRequest,
  parsePayloadResponse,
  parseQuickArmoryInvalidatedEvent,
  parseQuickSlotMutationResponse,
  parseQuickSlotViewsResponse,
  parseQuickArmorySessionResponse,
  parseRemoveQuickSlotRequest,
  parseSetPinnedRequest,
  parseSettingsInvalidatedEvent,
  parseSharedSettingsPatch,
  parseSharedSettingsResponse,
  parseSyncStatusChangedEvent,
  parseSyncStatusResponse,
  parseThumbnailResponse,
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
  parseLinkPreviewRequest,
  parseLinkPreviewResponse,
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
  parseOverlayStateChangedEvent,
  parseOverlayStateResponse,
  parseOverlaySurfaceRequest,
  parseSetPreviewOpenRequest,
  parsePairingIdRequest,
  parsePairingStartResponse,
  parseDesktopPairingStateResponse,
  parsePairingChangedEvent,
  parseProfileChoiceRequest,
  parseOnboardingStateResponse,
  parseOnboardingCompleteRequest,
  requireValid,
  IpcPayloadError,
} from '../src/desktop-bridge/validation';
import {
  DESKTOP_IPC_CHANNELS as CHANNELS,
  DESKTOP_IPC_EVENTS as EVENTS,
  SETUP_IPC_CHANNELS as SETUP,
} from '../src/desktop-bridge/channels';

/**
 * Narrow preload bridge.
 *
 * `window.clipboardDesktop` is the only renderer surface: every method binds
 * to exactly one constant channel, validates its request before invoking and
 * its response before resolving, and exposes no ipcRenderer, filesystem,
 * process, raw Electron object, or generic invoke escape hatch. Subscription
 * methods deliver only contract-valid invalidations and their disposer removes
 * exactly the subscribed listener wrapper.
 */

function invokeValidated<T>(
  channel: string,
  payload: unknown,
  parseResponse: (value: unknown) => T | null,
): Promise<T> {
  return ipcRenderer.invoke(channel, payload).then((response) => {
    const validated = parseResponse(response);
    if (validated === null) throw new IpcPayloadError();
    return validated;
  });
}

function invokeNullableValidated<T>(
  channel: string,
  payload: unknown,
  parseResponse: (value: unknown) => T | null | undefined,
): Promise<T | null> {
  return ipcRenderer.invoke(channel, payload).then((response) => {
    const validated = parseResponse(response);
    if (validated === undefined) throw new IpcPayloadError();
    return validated;
  });
}

function subscribe<T>(
  channel: string,
  parseEvent: (payload: unknown) => T | null,
  listener: (payload: T) => void,
): () => void {
  if (typeof listener !== 'function') throw new IpcPayloadError();
  const wrapper = (_event: unknown, payload: unknown): void => {
    const parsed = parseEvent(payload);
    if (parsed === null) return;
    listener(parsed);
  };
  ipcRenderer.on(channel, wrapper);
  return () => {
    ipcRenderer.removeListener(channel, wrapper);
  };
}

const api: ClipboardDesktopApi = {
  imageDragSupported: process.platform === 'win32' || process.platform === 'linux',
  queryHistory: (query: unknown) =>
    invokeValidated(
      CHANNELS.historyQuery,
      requireValid(parseHistoryQueryRequest(query)),
      parseHistoryPageResponse,
    ),

  getPayload: (id: unknown) => {
    const parsed = requireValid(parseClipIdRequest({ id }));
    return invokeValidated(CHANNELS.historyGetPayload, { id: parsed }, parsePayloadResponse);
  },

  getThumbnail: (id: unknown) => {
    const parsed = requireValid(parseClipIdRequest({ id }));
    return invokeValidated(CHANNELS.historyGetThumbnail, { id: parsed }, parseThumbnailResponse);
  },

  startImageDrag: (id: unknown) => {
    const parsed = requireValid(parseImageDragRequest({ id }));
    return invokeValidated(CHANNELS.historyStartImageDrag, { id: parsed }, parseVoidResponse);
  },

  getLinkPreview: (itemId: unknown) => {
    const request = requireValid(parseLinkPreviewRequest({ itemId }));
    return invokeNullableValidated(
      CHANNELS.historyGetLinkPreview,
      request,
      parseLinkPreviewResponse,
    );
  },

  deleteItems: (ids: unknown) => {
    const parsed = requireValid(parseClipIdsRequest({ ids }));
    return invokeValidated(CHANNELS.historyDeleteItems, { ids: parsed }, parseMutationResponse);
  },

  restoreDelete: (undoToken: unknown) => {
    const parsed = requireValid(parseUndoTokenRequest({ undoToken }));
    return invokeValidated(
      CHANNELS.historyRestoreDelete,
      { undoToken: parsed },
      parseMutationResponse,
    );
  },

  setPinned: (id: unknown, isPinned: unknown) => {
    const parsed = requireValid(parseSetPinnedRequest({ id, isPinned }));
    return invokeValidated(CHANNELS.historySetPinned, parsed, parseMutationResponse);
  },

  updateLanguage: (id: unknown, language: unknown) => {
    const parsed = requireValid(parseUpdateLanguageRequest({ id, language }));
    return invokeValidated(CHANNELS.historyUpdateLanguage, parsed, parseMutationResponse);
  },

  setOcrText: (id: unknown, text: unknown) => {
    const parsed = requireValid(parseSetOcrTextRequest({ id, text }));
    return invokeValidated(CHANNELS.historySetOcrText, parsed, parseMutationResponse);
  },

  replaceItemContent: (id: unknown, content: unknown) => {
    const parsed = requireValid(parseReplaceContentRequest({ id, content }));
    return invokeValidated(CHANNELS.historyReplaceContent, parsed, parseMutationResponse);
  },

  addDerivedImage: (dataUrl: unknown) => {
    const parsed = requireValid(parseAddDerivedImageRequest({ dataUrl }));
    return invokeValidated(CHANNELS.historyAddDerivedImage, parsed, parseMutationResponse);
  },

  setSnippetTag: (id: unknown, tag: unknown) => {
    const parsed = requireValid(parseSetSnippetTagRequest({ id, tag }));
    return invokeValidated(CHANNELS.historySetSnippetTag, parsed, parseMutationResponse);
  },

  getItemBySnippetTag: (tag: unknown) => {
    const parsed = requireValid(parseSnippetTagRequest({ tag }));
    return invokeNullableValidated(
      CHANNELS.historyGetBySnippetTag,
      parsed,
      parseSnippetItemResponse,
    );
  },

  getAppIcon: (executable: unknown) => {
    const parsed = requireValid(parseAppIconRequest({ executable }));
    return invokeNullableValidated(CHANNELS.historyGetAppIcon, parsed, parseAppIconResponse);
  },

  getFileAvailability: async (id: unknown) => {
    const parsed = requireValid(parseClipIdRequest({ id }));
    const value: unknown = await ipcRenderer.invoke(CHANNELS.historyGetFileAvailability, { id: parsed });
    return requireValid(parseBooleanResponse(value));
  },

  getQuickSlots: () =>
    invokeValidated(CHANNELS.historyGetQuickSlots, {}, parseQuickSlotViewsResponse),

  assignQuickSlot: (slot: unknown, itemId: unknown, replace: unknown) => {
    const parsed = requireValid(parseAssignQuickSlotRequest({ slot, itemId, replace }));
    return invokeValidated(
      CHANNELS.historyAssignQuickSlot,
      parsed,
      parseQuickSlotMutationResponse,
    );
  },

  removeQuickSlot: (slot: unknown) => {
    const parsed = requireValid(parseRemoveQuickSlotRequest({ slot }));
    return invokeValidated(CHANNELS.historyRemoveQuickSlot, parsed, parseQuickSlotMutationResponse);
  },

  getArmorySession: () =>
    invokeValidated(CHANNELS.historyGetArmorySession, {}, parseQuickArmorySessionResponse),

  getSharedSettings: () =>
    invokeValidated(CHANNELS.settingsGetShared, {}, parseSharedSettingsResponse),

  updateSharedSettings: (patch: unknown) => {
    const parsed = requireValid(parseSharedSettingsPatch(patch));
    return invokeValidated(CHANNELS.settingsUpdateShared, parsed, parseSharedSettingsResponse);
  },

  getDesktopSettings: () =>
    invokeValidated(CHANNELS.settingsGetDesktop, {}, parseDesktopSettingsResponse),

  updateDesktopSettings: (patch: unknown) => {
    const parsed = requireValid(parseDesktopSettingsPatch(patch));
    return invokeValidated(CHANNELS.settingsUpdateDesktop, parsed, parseDesktopSettingsResponse);
  },

  pickIgnoredAppExecutable: () =>
    invokeNullableValidated(CHANNELS.settingsPickIgnoredAppExecutable, {}, parseIgnoredAppExecutableResponse),

  getIgnoredAppIcon: (executable: unknown) => {
    const parsed = requireValid(parseAppIconRequest({ executable }));
    return invokeNullableValidated(CHANNELS.settingsGetIgnoredAppIcon, parsed, parseAppIconResponse);
  },

  paste: (request: unknown) => {
    const parsed = requireValid(parsePasteExecuteRequest(request));
    return invokeValidated(CHANNELS.pasteExecute, parsed, parsePasteResultResponse);
  },

  copyItem: (request: unknown) => {
    const parsed = requireValid(parsePasteExecuteRequest(request));
    return invokeValidated(CHANNELS.clipboardCopyItem, parsed, parsePasteResultResponse);
  },

  copyItems: (request: unknown) => {
    const parsed = requireValid(parseCopyItemsRequest(request));
    return invokeValidated(CHANNELS.clipboardCopyItems, parsed, parsePasteResultResponse);
  },
  pasteItems: (request: unknown) => {
    const parsed = requireValid(parseCopyItemsRequest(request));
    return invokeValidated(CHANNELS.clipboardPasteItems, parsed, parsePasteResultResponse);
  },

  openLink: (itemId: unknown) => {
    const parsed = requireValid(parseOpenLinkRequest({ itemId }));
    return invokeValidated(CHANNELS.shellOpenLink, { itemId: parsed }, parseOpenLinkResponse);
  },

  hideTooltip: () => invokeValidated(CHANNELS.overlayHideTooltip, {}, parseVoidResponse),

  setPreviewOpen: (open: unknown) => invokeValidated(
    CHANNELS.tooltipSetPreviewOpen,
    requireValid(parseSetPreviewOpenRequest({ open })),
    parseVoidResponse,
  ),

  hideArmory: () => invokeValidated(CHANNELS.overlayHideArmory, {}, parseVoidResponse),

  getOverlayState: (surface: unknown) => {
    const parsed = requireValid(parseOverlaySurfaceRequest({ surface }));
    return invokeValidated(
      CHANNELS.overlayGetState,
      { surface: parsed },
      parseOverlayStateResponse,
    );
  },

  openSettings: () => invokeValidated(CHANNELS.overlayOpenSettings, {}, parseVoidResponse),

  getCryptoStatus: () => invokeValidated(CHANNELS.cryptoGetStatus, {}, parseCryptoStatusResponse),

  unlockWithPassphrase: (passphrase: unknown) => {
    const parsed = requireValid(parsePassphraseRequest({ passphrase }));
    return invokeValidated(
      CHANNELS.cryptoUnlock,
      { passphrase: parsed.passphrase },
      parseUnlockResponse,
    );
  },

  lock: () => invokeValidated(CHANNELS.cryptoLock, {}, parseVoidResponse),

  unlockWithRecoveryKey: (recoveryKey: unknown) => {
    const parsed = requireValid(parseRecoveryKeyRequest({ recoveryKey }));
    return invokeValidated(CHANNELS.cryptoUnlockRecovery, parsed, parseUnlockResponse);
  },

  rotatePassphrase: (currentPassphrase: unknown, nextPassphrase: unknown) => {
    const parsed = requireValid(
      parseRotatePassphraseRequest({ currentPassphrase, nextPassphrase }),
    );
    return invokeValidated(CHANNELS.cryptoRotatePassphrase, parsed, parseCryptoActionResponse);
  },

  prepareEncryption: () => invokeValidated(CHANNELS.cryptoPrepareEncryption, {}, parseTextResponse),
  enableEncryption: (passphrase: unknown, recoveryConfirmation: unknown) => {
    const parsed = requireValid(parseEnableEncryptionRequest({ passphrase, recoveryConfirmation }));
    return invokeValidated(CHANNELS.cryptoEnableEncryption, parsed, parseCryptoActionResponse);
  },
  resetPassphrase: (recoveryKey: unknown, nextPassphrase: unknown) => {
    const parsed = requireValid(parseResetPassphraseRequest({ recoveryKey, nextPassphrase }));
    return invokeValidated(CHANNELS.cryptoResetPassphrase, parsed, parseCryptoActionResponse);
  },

  resetSettings: () => invokeValidated(CHANNELS.settingsReset, {}, parseVoidResponse),

  clearHistory: () => invokeValidated(CHANNELS.historyClear, {}, parseMutationResponse),

  exportHistory: () => invokeValidated(CHANNELS.historyExport, {}, parseTextResponse),

  importHistory: (json: unknown) => {
    const parsed = requireValid(parseHistoryImportRequest({ json }));
    return invokeValidated(CHANNELS.historyImport, parsed, parseHistoryImportResponse);
  },

  getDiagnostics: () =>
    invokeValidated(CHANNELS.diagnosticsGet, {}, parseDiagnosticsResponse),

  exportDiagnostics: () =>
    invokeValidated(CHANNELS.diagnosticsExport, {}, parseTextResponse),

  getSyncStatus: () => invokeValidated(CHANNELS.syncGetStatus, {}, parseSyncStatusResponse),
  getPairingState: () =>
    invokeValidated(CHANNELS.pairingGetState, {}, parseDesktopPairingStateResponse),

  startPairing: () => invokeValidated(CHANNELS.pairingStart, {}, parsePairingStartResponse),

  cancelPairing: () => invokeValidated(CHANNELS.pairingCancel, {}, parseVoidResponse),

  approvePairing: (pairingId: unknown) => {
    const parsed = requireValid(parsePairingIdRequest({ pairingId }));
    return invokeValidated(CHANNELS.pairingApprove, parsed, parseDesktopPairingStateResponse);
  },

  rejectPairing: (pairingId: unknown) => {
    const parsed = requireValid(parsePairingIdRequest({ pairingId }));
    return invokeValidated(CHANNELS.pairingReject, parsed, parseDesktopPairingStateResponse);
  },

  revokePairing: (pairingId: unknown) => {
    const parsed = requireValid(parsePairingIdRequest({ pairingId }));
    return invokeValidated(CHANNELS.pairingRevoke, parsed, parseDesktopPairingStateResponse);
  },

  // First run, Phase A (answered only while the setup window is open).
  generateRecoveryKey: () => invokeValidated(SETUP.generateRecoveryKey, {}, parseTextResponse),

  createProfile: (choice: unknown) =>
    invokeValidated(SETUP.createProfile, requireValid(parseProfileChoiceRequest(choice)), parseCommandResponse),

  // First run, Phase B (Settings).
  getOnboardingState: () =>
    invokeValidated(CHANNELS.onboardingGetState, {}, parseOnboardingStateResponse),

  completeOnboarding: (browserPairing: unknown) =>
    invokeValidated(
      CHANNELS.onboardingComplete,
      requireValid(parseOnboardingCompleteRequest({ browserPairing })),
      parseVoidResponse,
    ),

  onHistoryInvalidated: (listener: (event: DesktopHistoryInvalidation) => void) =>
    subscribe(EVENTS.historyInvalidated, parseHistoryInvalidatedEvent, listener),

  onQuickArmoryInvalidated: (listener: (event: DesktopQuickArmoryInvalidation) => void) =>
    subscribe(EVENTS.quickArmoryInvalidated, parseQuickArmoryInvalidatedEvent, listener),

  onSettingsInvalidated: (listener: (event: DesktopSettingsInvalidation) => void) =>
    subscribe(EVENTS.settingsInvalidated, parseSettingsInvalidatedEvent, listener),

  onLockStateChanged: (listener: (event: DesktopLockStateInvalidation) => void) =>
    subscribe(EVENTS.lockStateChanged, parseLockStateChangedEvent, listener),

  onSyncStatusChanged: (listener: (event: DesktopSyncStatusInvalidation) => void) =>
    subscribe(EVENTS.syncStatusChanged, parseSyncStatusChangedEvent, listener),

  onOverlayStateChanged: (listener: (event: DesktopOverlayStateEvent) => void) =>
    subscribe(EVENTS.overlayStateChanged, parseOverlayStateChangedEvent, listener),
  onPairingChanged: (listener: (event: DesktopPairingInvalidation) => void) =>
    subscribe(EVENTS.pairingChanged, parsePairingChangedEvent, listener),
};

contextBridge.exposeInMainWorld('clipboardDesktop', api);
