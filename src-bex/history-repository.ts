import type {
  BrowserHistoryRepository as BrowserHistoryRepositoryContract,
  HistoryCatalogSnapshot,
  HistoryMutation,
  HistorySearchPayload,
  HistoryThumbnail,
  HistoryThumbnailState,
} from "../src/shared/history-repository";
import type { LinkPreview } from "../src/shared/link-preview";
import type { ClipboardItem } from "../src/shared/types";

export interface HistoryStorageArea {
  get(keys: string | string[] | null): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface ExtendedBrowserHistoryRepository
  extends BrowserHistoryRepositoryContract {
  initialize(): Promise<void>;
  replace(
    items: ClipboardItem[],
    reason?: "replace" | "native-sync" | "startup-prune" | "settings-change",
  ): Promise<HistoryMutation>;
  prune(
    reason: "startup-prune" | "settings-change",
  ): Promise<HistoryMutation | null>;
  materializeAll(): Promise<ClipboardItem[]>;
  streamTextPayloads(): AsyncIterable<HistorySearchPayload>;
  getLinkPreview(id: string): Promise<LinkPreview | null>;
  saveLinkPreview(id: string, preview: LinkPreview): Promise<void>;
  getDerivedIndex(engineVersion: string): Promise<unknown | null>;
  putDerivedIndex(engineVersion: string, value: unknown): Promise<void>;
  saveThumbnail(
    thumbnail: Omit<HistoryThumbnail, "mediaRevision">,
  ): Promise<HistoryThumbnail>;
  setThumbnailState(
    id: string,
    state: HistoryThumbnailState,
    retryAt?: number,
  ): Promise<HistoryCatalogSnapshot>;
}
