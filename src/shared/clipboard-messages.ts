import type { HistoryMutation } from "./history-repository";

export const CLIPBOARD_MESSAGES = {
  add: "clipboard:add",
  addDerivedImage: "clipboard:add-derived-image",
  delete: "clipboard:delete",
  restore: "clipboard:restore",
  setPinned: "clipboard:set-pinned",
  updateLanguage: "clipboard:update-language",
  /** `{ data: { id, text } }`: OCR text of an image clip; order and timestamp stay. */
  setOcrText: "clipboard:set-ocr-text",
  /** `{ data: { id, content } }`: replaces a clip's content under a new content id (Undo restores). */
  replaceItemContent: "clipboard:replace-item-content",
  /** `{ data: { id, tag } }`: assigns (`tag`) or clears (`null`) a clip's unique snippet tag. */
  setSnippetTag: "clipboard:set-snippet-tag",
  /** `{ data: { tag } }` → `{ success, item: ClipboardItem | null }`. */
  getItemBySnippetTag: "clipboard:get-item-by-snippet-tag",
  replaceHistory: "clipboard:replace-history",
  unsubscribeTooltip: "clipboard:unsubscribe-tooltip",
  tooltipHistoryInvalidated: "clipboard:tooltip-history-invalidated",
  queryHistory: "clipboard:query-history",
  getHistoryPayload: "clipboard:get-history-payload",
  getHistoryThumbnail: "clipboard:get-history-thumbnail",
  historyInvalidated: "clipboard:history-invalidated",
  getQuickArmorySession: "clipboard:get-quick-armory-session",
  getQuickSlots: "clipboard:get-quick-slots",
  assignQuickSlot: "clipboard:assign-quick-slot",
  removeQuickSlot: "clipboard:remove-quick-slot",
  subscribeQuickArmory: "clipboard:subscribe-quick-armory",
  unsubscribeQuickArmory: "clipboard:unsubscribe-quick-armory",
  quickArmoryInvalidated: "clipboard:quick-armory-invalidated",
  /** `{ data: { id } }` → `{ success, preview: LinkPreview | null }` (link clips only). */
  getLinkPreview: "clipboard:get-link-preview",
  /** Native relay status (`NativeBridgeStatus`): sync state and last error code. */
  getNativeStatus: "clipboard:get-native-status",
  /**
   * Desktop pairing (Task 13). Each answers `{ success, state: BrowserPairingState }`.
   * `nativePair` takes `{ code }` (the code shown by the desktop app).
   */
  nativePair: "clipboard:native-pair",
  nativePairConfirm: "clipboard:native-pair-confirm",
  nativePairingState: "clipboard:native-pairing-state",
  nativeUnpair: "clipboard:native-unpair",
} as const;

export interface ClipboardHistoryResponse {
  success: boolean;
  revision?: number;
  mutation?: HistoryMutation;
  error?: string;
}
