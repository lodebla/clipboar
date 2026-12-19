import type { ClipboardItem, ClipboardType } from "./types";

export const HISTORY_CATALOG_SCHEMA_VERSION = 2;
export const HISTORY_CATALOG_PREVIEW_LENGTH = 512;
export const HISTORY_UNDO_WINDOW_MS = 6_000;

export type HistoryThumbnailState = "missing" | "pending" | "ready" | "failed";

export interface HistoryCatalogEntry {
  id: string;
  positionId?: ClipboardItem["positionId"];
  timestamp: number;
  type: ClipboardType;
  language?: string;
  isPinned: boolean;
  source: ClipboardItem["source"];
  customCategory?: string;
  exclusiveCategory?: string;
  sourceContext?: ClipboardItem["sourceContext"];
  ocrText?: ClipboardItem["ocrText"];
  files?: ClipboardItem["files"];
  sourceApp?: ClipboardItem["sourceApp"];
  snippetTag?: ClipboardItem["snippetTag"];
  preview: string;
  hasPayload: boolean;
  thumbnailState: HistoryThumbnailState;
  thumbnailRetryAt?: number;
  /** Optional per-item media generation on summary adapters. */
  mediaRevision?: number;
}

export interface HistoryCatalogSnapshot {
  schemaVersion: typeof HISTORY_CATALOG_SCHEMA_VERSION;
  revision: number;
  mediaRevision: number;
  entries: HistoryCatalogEntry[];
}

export interface HistoryPayload {
  id: string;
  type: ClipboardType;
  content: string;
  files?: ClipboardItem["files"];
}

export interface HistoryThumbnail {
  id: string;
  dataUrl: string;
  width: number;
  height: number;
  format: "image/webp" | "image/png";
  byteLength: number;
  mediaRevision: number;
}

export interface HistoryMutation {
  revision: number;
  reason:
    | "add"
    | "delete"
    | "restore"
    | "pin"
    | "update-language"
    | "update-ocr"
    | "update-snippet"
    | "replace-content"
    | "replace"
    | "native-sync"
    | "startup-prune"
    | "settings-change";
  ids: string[];
  undoToken?: string;
  expiresAt?: number;
  /**
   * Clips this replica dropped under its local retention (history limit,
   * retention days). Not user deletions: sync never propagates them.
   */
  retentionDroppedIds?: string[];
  /** Atomic replacement identity, also present on replacement Undo. */
  replacement?: { from: string; to: string };
}

export interface HistoryUndo {
  token: string;
  expiresAt: number;
}

/** Transport and refresh time have already spent part of the store's undo window. */
export function historyUndo({ undoToken, expiresAt }: HistoryMutation): HistoryUndo | null {
  return undoToken && expiresAt !== undefined && expiresAt > Date.now()
    ? { token: undoToken, expiresAt }
    : null;
}

export interface HistorySearchPayload {
  id: string;
  text: string;
}

export interface BrowserHistoryRepository {
  getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  getPayload(id: string): Promise<HistoryPayload | null>;
  getThumbnail(id: string): Promise<HistoryThumbnail | null>;
  put(item: ClipboardItem): Promise<HistoryMutation>;
  delete(ids: string[]): Promise<HistoryMutation>;
  restore(token: string): Promise<HistoryMutation>;
  setPinned(id: string, pinned: boolean): Promise<HistoryMutation>;
  updateLanguage(id: string, language: string): Promise<HistoryMutation>;
  setOcrText(id: string, text: string): Promise<HistoryMutation>;
  replaceItemContent(id: string, newContent: string): Promise<HistoryMutation>;
  setSnippetTag(id: string, tag: string | null): Promise<HistoryMutation>;
  getItemBySnippetTag(tag: string): Promise<ClipboardItem | null>;
}

export function createHistoryCatalogEntry(
  item: ClipboardItem,
  options: { thumbnailState?: HistoryThumbnailState } = {},
): HistoryCatalogEntry {
  return {
    id: item.id,
    positionId: item.positionId,
    timestamp: item.timestamp,
    type: item.type,
    language: item.language,
    isPinned: item.isPinned,
    source: item.source,
    customCategory: item.customCategory,
    exclusiveCategory: item.exclusiveCategory,
    sourceContext: item.sourceContext ? { ...item.sourceContext } : undefined,
    ocrText: item.ocrText,
    files: item.files ? structuredClone(item.files) : undefined,
    sourceApp: item.sourceApp ? { ...item.sourceApp } : undefined,
    snippetTag: item.snippetTag,
    preview:
      item.type === "image"
        ? ""
        : item.content.slice(0, HISTORY_CATALOG_PREVIEW_LENGTH),
    hasPayload: item.content.length > 0,
    thumbnailState:
      item.type === "image" ? (options.thumbnailState ?? "pending")
        : item.type === "file" ? (options.thumbnailState ?? "missing") : "missing",
  };
}
