import type { HistoryMutation } from "./history-repository";
import type { ClipboardItem } from "./types";
import type {
  HistoryPage,
  HistoryPayloadResponse,
  HistoryQuery,
  HistoryThumbnailResponse,
} from "./history-query";
import type { QuickSlotView } from "./quick-armory";
import type { QuickSlotNumber } from "./quick-slots";
import type { LinkPreview } from "./link-preview";

/**
 * The platform-neutral port every history surface (browser popup, browser
 * tooltip, desktop tooltip, desktop Quick Armory) consumes. Browser surfaces
 * are backed by the extension background; desktop surfaces are backed by
 * typed Tauri commands and events into the Rust desktop runtime.
 */
export interface SurfaceClient {
  queryHistory(query: HistoryQuery): Promise<HistoryPage>;
  getPayload(id: string): Promise<HistoryPayloadResponse>;
  getThumbnail(id: string): Promise<HistoryThumbnailResponse>;
  deleteItems(ids: string[]): Promise<HistoryMutation>;
  restoreDelete(undoToken: string): Promise<HistoryMutation>;
  setPinned(id: string, isPinned: boolean): Promise<HistoryMutation>;
  updateLanguage(id: string, language: string): Promise<HistoryMutation>;
  /** Stores the OCR text of an image clip; timestamp and position stay unchanged. */
  setOcrText(id: string, text: string): Promise<HistoryMutation>;
  /**
   * Replaces a clip's content: the clip gets its content-derived id and keeps
   * pin, Quick Slot, snippet tag, source, timestamp and position. The mutation
   * carries `replacement` and an Undo token that restores the original.
   */
  replaceItemContent(id: string, content: string): Promise<HistoryMutation>;
  /** Adds a derived PNG/JPEG/WebP capture. The source image is never replaced. */
  addDerivedImage(dataUrl: string): Promise<HistoryMutation>;
  /**
   * Assigns (lowercased) or clears (`null`) the clip's unique snippet tag.
   * A tag held by another clip rejects with `SNIPPET_TAG_CONFLICT_ERROR`.
   */
  setSnippetTag(id: string, tag: string | null): Promise<HistoryMutation>;
  /** The clip holding `tag` (case-insensitive), or `null`. */
  getItemBySnippetTag(tag: string): Promise<ClipboardItem | null>;
  getQuickSlots(): Promise<QuickSlotView[]>;
  assignQuickSlot(
    slot: QuickSlotNumber,
    itemId: string,
    replace: boolean,
  ): Promise<QuickSlotMutationResult>;
  removeQuickSlot(slot: QuickSlotNumber): Promise<QuickSlotMutationResult>;
  subscribe(listener: (event: SurfaceInvalidation) => void): () => void;
  /**
   * Preview of a link clip by id. Saved data is available offline and while
   * network previews are disabled; otherwise `null` means no preview is available.
   */
  getLinkPreview?(itemId: string): Promise<LinkPreview | null>;
  /**
   * Desktop only: PNG data URL of the icon of a source app executable that
   * history references; `null` when unavailable. Icons are never stored on items.
   */
  getAppIcon?(executable: string): Promise<string | null>;
  /** Desktop only: all referenced files exist now; never persisted or synced. */
  getFileAvailability?(id: string): Promise<boolean>;
  /** Desktop Tooltip only: temporarily expands its window for the preview. */
  setPreviewOpen?(open: boolean): Promise<void>;
  /** Desktop Windows/Linux only: exports the original during a native drag. */
  startImageDrag?(id: string): Promise<void>;
}

export type SurfaceInvalidation =
  | { type: "history-invalidated"; revision: number }
  | { type: "quick-armory-invalidated" }
  | { type: "settings-invalidated"; namespace: "shared" | "surface" }
  | { type: "lock-state-changed"; locked: boolean }
  | {
      type: "sync-status-changed";
      status: SurfaceSyncStatus;
    };

export type SurfaceSyncStatus = "offline" | "connecting" | "live" | "error";

export interface QuickSlotMutationResult {
  success: boolean;
  slots: QuickSlotView[];
  conflict?: QuickSlotView;
  error?: string;
}

/** Error message every surface client rejects with when a snippet tag is taken. */
export const SNIPPET_TAG_CONFLICT_ERROR = "SNIPPET_TAG_CONFLICT";
