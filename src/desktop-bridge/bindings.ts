import { MAX_DERIVED_IMAGE_CHARS } from "../shared/derived-image";
import type { ClipboardDesktopApi } from "../types/desktop-bridge";
import {
  DESKTOP_IPC_CHANNELS as CHANNELS,
  DESKTOP_IPC_EVENTS as EVENTS,
  SETUP_IPC_CHANNELS as SETUP,
  type DesktopIpcChannel,
  type DesktopIpcEvent,
  type SetupIpcChannel,
} from "./channels";
import {
  IpcPayloadError,
  parseAddDerivedImageRequest,
  parseAppIconRequest,
  parseAppIconResponse,
  parseAssignQuickSlotRequest,
  parseBooleanResponse,
  parseClipIdRequest,
  parseClipIdsRequest,
  parseCommandResponse,
  parseCopyItemsRequest,
  parseCryptoActionResponse,
  parseCryptoStatusResponse,
  parseDesktopPairingStateResponse,
  parseDesktopSettingsPatch,
  parseDesktopSettingsResponse,
  parseDiagnosticsResponse,
  parseEnableEncryptionRequest,
  parseHistoryImportRequest,
  parseHistoryImportResponse,
  parseHistoryInvalidatedEvent,
  parseHistoryPageResponse,
  parseHistoryQueryRequest,
  parseIgnoredAppExecutableResponse,
  parseImageDragRequest,
  parseLinkPreviewRequest,
  parseLinkPreviewResponse,
  parseLockStateChangedEvent,
  parseMutationResponse,
  parseOnboardingCompleteRequest,
  parseOnboardingStateResponse,
  parseOpenLinkRequest,
  parseOpenLinkResponse,
  parseOverlayStateChangedEvent,
  parseOverlayStateResponse,
  parseOverlaySurfaceRequest,
  parsePairingChangedEvent,
  parsePairingIdRequest,
  parsePairingStartResponse,
  parsePassphraseRequest,
  parsePasteExecuteRequest,
  parsePasteResultResponse,
  parsePayloadResponse,
  parseProfileChoiceRequest,
  parseQuickArmoryInvalidatedEvent,
  parseQuickArmorySessionResponse,
  parseQuickSlotMutationResponse,
  parseQuickSlotViewsResponse,
  parseRecoveryKeyRequest,
  parseRemoveQuickSlotRequest,
  parseReplaceContentRequest,
  parseResetPassphraseRequest,
  parseRotatePassphraseRequest,
  parseSetOcrTextRequest,
  parseSetPinnedRequest,
  parseSetPreviewOpenRequest,
  parseSetSnippetTagRequest,
  parseSettingsInvalidatedEvent,
  parseSharedSettingsPatch,
  parseSharedSettingsResponse,
  parseSnippetItemResponse,
  parseSnippetTagRequest,
  parseSyncStatusChangedEvent,
  parseSyncStatusResponse,
  parseTextResponse,
  parseThumbnailResponse,
  parseUndoTokenRequest,
  parseUnlockResponse,
  parseUpdateLanguageRequest,
  requireValid,
} from "./validation";

/**
 * The literal wire table of the desktop bridge: for every method of
 * `window.clipboardDesktop`, its frozen channel, the fixed Tauri command that
 * carries it, the request validator and the reply validator; and for every
 * event, its fixed name and payload validator. Nothing else can be reached
 * through the bridge.
 */

/** The `on*` subscriptions; every other method is a command. */
export type EventMethod =
  | "onHistoryInvalidated"
  | "onQuickArmoryInvalidated"
  | "onSettingsInvalidated"
  | "onLockStateChanged"
  | "onSyncStatusChanged"
  | "onOverlayStateChanged"
  | "onPairingChanged";

export type CommandMethod = Exclude<
  keyof ClipboardDesktopApi,
  EventMethod | "imageDragSupported"
>;

type EventPayload<M extends EventMethod> =
  Parameters<ClipboardDesktopApi[M]>[0] extends (event: infer E) => void ? E : never;

export interface CommandBinding<M extends CommandMethod> {
  /** The frozen IPC channel this command carries. */
  readonly channel: DesktopIpcChannel | SetupIpcChannel;
  /** The fixed Tauri command: the channel with `:` and `-` replaced by `_`. */
  readonly command: string;
  /** Validates the renderer's arguments; returns the exact request object to send. */
  readonly request: (...args: Parameters<ClipboardDesktopApi[M]>) => unknown;
  /** Decodes and validates what `invoke` resolved with. */
  readonly reply: (result: unknown) => Awaited<ReturnType<ClipboardDesktopApi[M]>>;
  /** Largest `requestJson` (in characters) the command accepts; `MAX_IPC_REQUEST_CHARS` by default. */
  readonly maxRequestChars?: number;
}

export interface EventBinding<M extends EventMethod> {
  /** The fixed Tauri event name. */
  readonly event: DesktopIpcEvent;
  /** Validates a decoded payload; `null` drops the event. */
  readonly parse: (payload: unknown) => EventPayload<M> | null;
}

/** Decodes the JSON text the backend sends as a command reply or an event payload. */
export function decodeJsonText(text: unknown): unknown {
  if (typeof text !== "string") throw new IpcPayloadError();
  try {
    return JSON.parse(text);
  } catch {
    throw new IpcPayloadError();
  }
}

/** A reply that must validate; the JSON `null` is as invalid as any malformed value. */
function required<T>(parse: (payload: unknown) => T | null): (result: unknown) => T {
  return (result) => requireValid(parse(decodeJsonText(result)));
}

/** A reply that may be the JSON `null`; the parser returns `undefined` for malformed values. */
function nullable<T>(
  parse: (payload: unknown) => T | null | undefined,
): (result: unknown) => T | null {
  return (result) => {
    const parsed = parse(decodeJsonText(result));
    if (parsed === undefined) throw new IpcPayloadError();
    return parsed;
  };
}

/** Void commands: the fixed null the backend returns is discarded. */
function discarded(): void {}

/** Request body of commands that take no arguments. */
function empty(): Record<string, never> {
  return {};
}

function clipIdRequest(id: string): { id: string } {
  return { id: requireValid(parseClipIdRequest({ id })) };
}

/** Up to the data URL itself plus the JSON envelope around it. */
const DERIVED_IMAGE_REQUEST_CHARS = MAX_DERIVED_IMAGE_CHARS + 64;

export const COMMAND_BINDINGS: { readonly [M in CommandMethod]: CommandBinding<M> } = {
  queryHistory: {
    channel: CHANNELS.historyQuery,
    command: "history_query",
    request: (query) => requireValid(parseHistoryQueryRequest(query)),
    reply: required(parseHistoryPageResponse),
  },
  getPayload: {
    channel: CHANNELS.historyGetPayload,
    command: "history_get_payload",
    request: clipIdRequest,
    reply: required(parsePayloadResponse),
  },
  getThumbnail: {
    channel: CHANNELS.historyGetThumbnail,
    command: "history_get_thumbnail",
    request: clipIdRequest,
    reply: required(parseThumbnailResponse),
  },
  startImageDrag: {
    channel: CHANNELS.historyStartImageDrag,
    command: "history_start_image_drag",
    request: (id) => ({ id: requireValid(parseImageDragRequest({ id })) }),
    reply: discarded,
  },
  deleteItems: {
    channel: CHANNELS.historyDeleteItems,
    command: "history_delete_items",
    request: (ids) => ({ ids: requireValid(parseClipIdsRequest({ ids })) }),
    reply: required(parseMutationResponse),
  },
  restoreDelete: {
    channel: CHANNELS.historyRestoreDelete,
    command: "history_restore_delete",
    request: (undoToken) => ({ undoToken: requireValid(parseUndoTokenRequest({ undoToken })) }),
    reply: required(parseMutationResponse),
  },
  setPinned: {
    channel: CHANNELS.historySetPinned,
    command: "history_set_pinned",
    request: (id, isPinned) => requireValid(parseSetPinnedRequest({ id, isPinned })),
    reply: required(parseMutationResponse),
  },
  updateLanguage: {
    channel: CHANNELS.historyUpdateLanguage,
    command: "history_update_language",
    request: (id, language) => requireValid(parseUpdateLanguageRequest({ id, language })),
    reply: required(parseMutationResponse),
  },
  setOcrText: {
    channel: CHANNELS.historySetOcrText,
    command: "history_set_ocr_text",
    request: (id, text) => requireValid(parseSetOcrTextRequest({ id, text })),
    reply: required(parseMutationResponse),
  },
  replaceItemContent: {
    channel: CHANNELS.historyReplaceContent,
    command: "history_replace_content",
    request: (id, content) => requireValid(parseReplaceContentRequest({ id, content })),
    reply: required(parseMutationResponse),
  },
  addDerivedImage: {
    channel: CHANNELS.historyAddDerivedImage,
    command: "history_add_derived_image",
    request: (dataUrl) => requireValid(parseAddDerivedImageRequest({ dataUrl })),
    reply: required(parseMutationResponse),
    maxRequestChars: DERIVED_IMAGE_REQUEST_CHARS,
  },
  setSnippetTag: {
    channel: CHANNELS.historySetSnippetTag,
    command: "history_set_snippet_tag",
    request: (id, tag) => requireValid(parseSetSnippetTagRequest({ id, tag })),
    reply: required(parseMutationResponse),
  },
  getItemBySnippetTag: {
    channel: CHANNELS.historyGetBySnippetTag,
    command: "history_get_by_snippet_tag",
    request: (tag) => requireValid(parseSnippetTagRequest({ tag })),
    reply: nullable(parseSnippetItemResponse),
  },
  getAppIcon: {
    channel: CHANNELS.historyGetAppIcon,
    command: "history_get_app_icon",
    request: (executable) => requireValid(parseAppIconRequest({ executable })),
    reply: nullable(parseAppIconResponse),
  },
  getFileAvailability: {
    channel: CHANNELS.historyGetFileAvailability,
    command: "history_get_file_availability",
    request: clipIdRequest,
    reply: required(parseBooleanResponse),
  },
  getQuickSlots: {
    channel: CHANNELS.historyGetQuickSlots,
    command: "history_get_quick_slots",
    request: empty,
    reply: required(parseQuickSlotViewsResponse),
  },
  assignQuickSlot: {
    channel: CHANNELS.historyAssignQuickSlot,
    command: "history_assign_quick_slot",
    request: (slot, itemId, replace) =>
      requireValid(parseAssignQuickSlotRequest({ slot, itemId, replace })),
    reply: required(parseQuickSlotMutationResponse),
  },
  removeQuickSlot: {
    channel: CHANNELS.historyRemoveQuickSlot,
    command: "history_remove_quick_slot",
    request: (slot) => requireValid(parseRemoveQuickSlotRequest({ slot })),
    reply: required(parseQuickSlotMutationResponse),
  },
  getArmorySession: {
    channel: CHANNELS.historyGetArmorySession,
    command: "history_get_armory_session",
    request: empty,
    reply: required(parseQuickArmorySessionResponse),
  },
  getLinkPreview: {
    channel: CHANNELS.historyGetLinkPreview,
    command: "history_get_link_preview",
    request: (itemId) => requireValid(parseLinkPreviewRequest({ itemId })),
    reply: nullable(parseLinkPreviewResponse),
  },
  getSharedSettings: {
    channel: CHANNELS.settingsGetShared,
    command: "settings_get_shared",
    request: empty,
    reply: required(parseSharedSettingsResponse),
  },
  updateSharedSettings: {
    channel: CHANNELS.settingsUpdateShared,
    command: "settings_update_shared",
    request: (patch) => requireValid(parseSharedSettingsPatch(patch)),
    reply: required(parseSharedSettingsResponse),
  },
  getDesktopSettings: {
    channel: CHANNELS.settingsGetDesktop,
    command: "settings_get_desktop",
    request: empty,
    reply: required(parseDesktopSettingsResponse),
  },
  updateDesktopSettings: {
    channel: CHANNELS.settingsUpdateDesktop,
    command: "settings_update_desktop",
    request: (patch) => requireValid(parseDesktopSettingsPatch(patch)),
    reply: required(parseDesktopSettingsResponse),
  },
  pickIgnoredAppExecutable: {
    channel: CHANNELS.settingsPickIgnoredAppExecutable,
    command: "settings_pick_ignored_app_executable",
    request: empty,
    reply: nullable(parseIgnoredAppExecutableResponse),
  },
  getIgnoredAppIcon: {
    channel: CHANNELS.settingsGetIgnoredAppIcon,
    command: "settings_get_ignored_app_icon",
    request: (executable) => requireValid(parseAppIconRequest({ executable })),
    reply: nullable(parseAppIconResponse),
  },
  paste: {
    channel: CHANNELS.pasteExecute,
    command: "paste_execute",
    request: (request) => requireValid(parsePasteExecuteRequest(request)),
    reply: required(parsePasteResultResponse),
  },
  copyItem: {
    channel: CHANNELS.clipboardCopyItem,
    command: "clipboard_copy_item",
    request: (request) => requireValid(parsePasteExecuteRequest(request)),
    reply: required(parsePasteResultResponse),
  },
  copyItems: {
    channel: CHANNELS.clipboardCopyItems,
    command: "clipboard_copy_items",
    request: (request) => requireValid(parseCopyItemsRequest(request)),
    reply: required(parsePasteResultResponse),
  },
  pasteItems: {
    channel: CHANNELS.clipboardPasteItems,
    command: "clipboard_paste_items",
    request: (request) => requireValid(parseCopyItemsRequest(request)),
    reply: required(parsePasteResultResponse),
  },
  openLink: {
    channel: CHANNELS.shellOpenLink,
    command: "shell_open_link",
    request: (itemId) => ({ itemId: requireValid(parseOpenLinkRequest({ itemId })) }),
    reply: required(parseOpenLinkResponse),
  },
  hideTooltip: {
    channel: CHANNELS.overlayHideTooltip,
    command: "overlay_hide_tooltip",
    request: empty,
    reply: discarded,
  },
  setPreviewOpen: {
    channel: CHANNELS.tooltipSetPreviewOpen,
    command: "tooltip_set_preview_open",
    request: (open) => requireValid(parseSetPreviewOpenRequest({ open })),
    reply: discarded,
  },
  hideArmory: {
    channel: CHANNELS.overlayHideArmory,
    command: "overlay_hide_armory",
    request: empty,
    reply: discarded,
  },
  getOverlayState: {
    channel: CHANNELS.overlayGetState,
    command: "overlay_get_state",
    request: (surface) => ({ surface: requireValid(parseOverlaySurfaceRequest({ surface })) }),
    reply: required(parseOverlayStateResponse),
  },
  openSettings: {
    channel: CHANNELS.overlayOpenSettings,
    command: "overlay_open_settings",
    request: empty,
    reply: discarded,
  },
  getCryptoStatus: {
    channel: CHANNELS.cryptoGetStatus,
    command: "crypto_get_status",
    request: empty,
    reply: required(parseCryptoStatusResponse),
  },
  unlockWithPassphrase: {
    channel: CHANNELS.cryptoUnlock,
    command: "crypto_unlock",
    request: (passphrase) => ({
      passphrase: requireValid(parsePassphraseRequest({ passphrase })).passphrase,
    }),
    reply: required(parseUnlockResponse),
  },
  lock: {
    channel: CHANNELS.cryptoLock,
    command: "crypto_lock",
    request: empty,
    reply: discarded,
  },
  unlockWithRecoveryKey: {
    channel: CHANNELS.cryptoUnlockRecovery,
    command: "crypto_unlock_recovery",
    request: (recoveryKey) => requireValid(parseRecoveryKeyRequest({ recoveryKey })),
    reply: required(parseUnlockResponse),
  },
  rotatePassphrase: {
    channel: CHANNELS.cryptoRotatePassphrase,
    command: "crypto_rotate_passphrase",
    request: (currentPassphrase, nextPassphrase) =>
      requireValid(parseRotatePassphraseRequest({ currentPassphrase, nextPassphrase })),
    reply: required(parseCryptoActionResponse),
  },
  prepareEncryption: {
    channel: CHANNELS.cryptoPrepareEncryption,
    command: "crypto_prepare_encryption",
    request: empty,
    reply: required(parseTextResponse),
  },
  enableEncryption: {
    channel: CHANNELS.cryptoEnableEncryption,
    command: "crypto_enable_encryption",
    request: (passphrase, recoveryConfirmation) =>
      requireValid(parseEnableEncryptionRequest({ passphrase, recoveryConfirmation })),
    reply: required(parseCryptoActionResponse),
  },
  resetPassphrase: {
    channel: CHANNELS.cryptoResetPassphrase,
    command: "crypto_reset_passphrase",
    request: (recoveryKey, nextPassphrase) =>
      requireValid(parseResetPassphraseRequest({ recoveryKey, nextPassphrase })),
    reply: required(parseCryptoActionResponse),
  },
  resetSettings: {
    channel: CHANNELS.settingsReset,
    command: "settings_reset",
    request: empty,
    reply: discarded,
  },
  clearHistory: {
    channel: CHANNELS.historyClear,
    command: "history_clear",
    request: empty,
    reply: required(parseMutationResponse),
  },
  exportHistory: {
    channel: CHANNELS.historyExport,
    command: "history_export",
    request: empty,
    reply: required(parseTextResponse),
  },
  importHistory: {
    channel: CHANNELS.historyImport,
    command: "history_import",
    request: (json) => requireValid(parseHistoryImportRequest({ json })),
    reply: required(parseHistoryImportResponse),
    // Bounded by its own parser (MAX_HISTORY_TRANSFER_CHARS), not by the common request cap.
    maxRequestChars: Number.POSITIVE_INFINITY,
  },
  getDiagnostics: {
    channel: CHANNELS.diagnosticsGet,
    command: "diagnostics_get",
    request: empty,
    reply: required(parseDiagnosticsResponse),
  },
  exportDiagnostics: {
    channel: CHANNELS.diagnosticsExport,
    command: "diagnostics_export",
    request: empty,
    reply: required(parseTextResponse),
  },
  getSyncStatus: {
    channel: CHANNELS.syncGetStatus,
    command: "sync_get_status",
    request: empty,
    reply: required(parseSyncStatusResponse),
  },
  getPairingState: {
    channel: CHANNELS.pairingGetState,
    command: "pairing_get_state",
    request: empty,
    reply: required(parseDesktopPairingStateResponse),
  },
  startPairing: {
    channel: CHANNELS.pairingStart,
    command: "pairing_start",
    request: empty,
    reply: required(parsePairingStartResponse),
  },
  cancelPairing: {
    channel: CHANNELS.pairingCancel,
    command: "pairing_cancel",
    request: empty,
    reply: discarded,
  },
  approvePairing: {
    channel: CHANNELS.pairingApprove,
    command: "pairing_approve",
    request: (pairingId) => requireValid(parsePairingIdRequest({ pairingId })),
    reply: required(parseDesktopPairingStateResponse),
  },
  rejectPairing: {
    channel: CHANNELS.pairingReject,
    command: "pairing_reject",
    request: (pairingId) => requireValid(parsePairingIdRequest({ pairingId })),
    reply: required(parseDesktopPairingStateResponse),
  },
  revokePairing: {
    channel: CHANNELS.pairingRevoke,
    command: "pairing_revoke",
    request: (pairingId) => requireValid(parsePairingIdRequest({ pairingId })),
    reply: required(parseDesktopPairingStateResponse),
  },
  // First run, Phase A: only the backend's setup gate authorizes these two.
  generateRecoveryKey: {
    channel: SETUP.generateRecoveryKey,
    command: "setup_generate_recovery_key",
    request: empty,
    reply: required(parseTextResponse),
  },
  createProfile: {
    channel: SETUP.createProfile,
    command: "setup_create_profile",
    request: (choice) => requireValid(parseProfileChoiceRequest(choice)),
    reply: required(parseCommandResponse),
  },
  // First run, Phase B (Settings).
  getOnboardingState: {
    channel: CHANNELS.onboardingGetState,
    command: "onboarding_get_state",
    request: empty,
    reply: required(parseOnboardingStateResponse),
  },
  completeOnboarding: {
    channel: CHANNELS.onboardingComplete,
    command: "onboarding_complete",
    request: (browserPairing) =>
      requireValid(parseOnboardingCompleteRequest({ browserPairing })),
    reply: discarded,
  },
};

export const EVENT_BINDINGS: { readonly [M in EventMethod]: EventBinding<M> } = {
  onHistoryInvalidated: {
    event: EVENTS.historyInvalidated,
    parse: parseHistoryInvalidatedEvent,
  },
  onQuickArmoryInvalidated: {
    event: EVENTS.quickArmoryInvalidated,
    parse: parseQuickArmoryInvalidatedEvent,
  },
  onSettingsInvalidated: {
    event: EVENTS.settingsInvalidated,
    parse: parseSettingsInvalidatedEvent,
  },
  onLockStateChanged: {
    event: EVENTS.lockStateChanged,
    parse: parseLockStateChangedEvent,
  },
  onSyncStatusChanged: {
    event: EVENTS.syncStatusChanged,
    parse: parseSyncStatusChangedEvent,
  },
  onOverlayStateChanged: {
    event: EVENTS.overlayStateChanged,
    parse: parseOverlayStateChangedEvent,
  },
  onPairingChanged: {
    event: EVENTS.pairingChanged,
    parse: parsePairingChangedEvent,
  },
};
