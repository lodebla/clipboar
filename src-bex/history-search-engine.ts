import type {
  HistoryCatalogEntry,
  HistoryCatalogSnapshot,
  HistorySearchPayload,
} from "../src/shared/history-repository";

export interface HistorySearchCorpusSource {
  getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  streamTextPayloads(): AsyncIterable<HistorySearchPayload>;
  getDerivedIndex(engineVersion: string): Promise<unknown | null>;
  putDerivedIndex(engineVersion: string, value: unknown): Promise<void>;
}

export type HistorySearchMutation =
  | { type: "delete"; ids: string[] }
  | {
      type: "upsert";
      entry: HistoryCatalogEntry;
      payload?: HistorySearchPayload;
    };

export interface RankedHistorySearch {
  query: string;
  offset: number;
  limit: number;
  exactOnly?: boolean;
  eligibleIds?: ReadonlySet<string>;
}

export interface RankedHistoryResult {
  ids: string[];
  hasMore: boolean;
}

export interface HistorySearchEngine {
  build(source: HistorySearchCorpusSource): Promise<void>;
  apply(event: HistorySearchMutation): Promise<void>;
  search(request: RankedHistorySearch): Promise<RankedHistoryResult>;
  dispose(): void;
}

export interface HistorySearchDocument {
  id: string;
  fullText: string;
  metadataText: string;
  preview: string;
  isPinned: boolean;
  timestamp: number;
  order: number;
}

export async function loadSearchDocuments(
  source: HistorySearchCorpusSource,
): Promise<{ snapshot: HistoryCatalogSnapshot; documents: HistorySearchDocument[] }> {
  const snapshot = await source.getCatalogSnapshot();
  const textById = new Map<string, string>();
  for await (const payload of source.streamTextPayloads())
    textById.set(payload.id, payload.text);
  return {
    snapshot,
    documents: snapshot.entries.map((entry, order) => ({
      id: entry.id,
      fullText: entry.type === "image" ? entry.ocrText || "" : textById.get(entry.id) || "",
      metadataText: metadataText(entry),
      preview: entry.preview,
      isPinned: entry.isPinned,
      timestamp: entry.timestamp,
      order,
    })),
  };
}

export function metadataText(entry: HistoryCatalogEntry): string {
  return [
    entry.sourceContext?.pageTitle,
    entry.sourceContext?.domain,
    entry.language,
    entry.type,
    entry.source,
    entry.customCategory,
    entry.exclusiveCategory,
    entry.sourceApp?.name,
    entry.sourceApp?.executable,
    entry.sourceApp?.windowTitle,
    entry.snippetTag,
    ...(entry.files?.flatMap((file) => [file.name, file.extension, file.preview?.text]) || []),
  ].filter(Boolean).join(" ");
}

export function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase();
}

export function paginateRanked(
  ids: string[],
  request: RankedHistorySearch,
): RankedHistoryResult {
  const eligible = request.eligibleIds
    ? ids.filter((id) => request.eligibleIds!.has(id))
    : ids;
  const retained = eligible.slice(request.offset, request.offset + request.limit + 1);
  return {
    ids: retained.slice(0, request.limit),
    hasMore: retained.length > request.limit,
  };
}

export function stableDocumentOrder(
  left: HistorySearchDocument,
  right: HistorySearchDocument,
): number {
  return Number(right.isPinned) - Number(left.isPinned) ||
    right.timestamp - left.timestamp ||
    left.order - right.order;
}
