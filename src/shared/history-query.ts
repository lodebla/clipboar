import {
  normalizeHistoryFilters,
  type HistoryCategory,
  type HistoryFilters,
} from "./history-view";
import type {
  HistoryCatalogEntry,
  HistoryPayload,
  HistoryThumbnail,
} from "./history-repository";

export const HISTORY_QUERY_DEFAULT_LIMIT = 30;
export const HISTORY_QUERY_MAX_LIMIT = 100;
export const HISTORY_QUERY_FUZZY_MIN_LENGTH = 4;
export const HISTORY_QUERY_DEBOUNCE_MS = 120;

export type HistorySummary = HistoryCatalogEntry;

export interface HistoryQuery {
  clientId: string;
  token: number;
  query: string;
  category: HistoryCategory;
  filters: HistoryFilters;
  offset: number;
  limit: number;
  expectedRevision?: number;
}

export interface HistoryFacets {
  tabCounts: Record<string, number>;
  languages: string[];
  apps: { name: string; executable: string }[];
  formats: string[];
}

export interface HistoryPage {
  success: boolean;
  items: HistorySummary[];
  revision: number;
  token: number;
  hasMore: boolean;
  reset: boolean;
  facets: HistoryFacets;
  stale?: boolean;
  error?: string;
}

export interface HistoryPayloadResponse {
  success: boolean;
  payload?: HistoryPayload;
  error?: string;
}

export interface HistoryThumbnailResponse {
  success: boolean;
  id: string;
  thumbnail?: HistoryThumbnail;
  state: HistoryCatalogEntry["thumbnailState"];
  error?: string;
}

export function normalizeHistoryQuery(
  request: Partial<HistoryQuery> = {},
): HistoryQuery {
  const requestedLimit = Number.isFinite(request.limit)
    ? Math.trunc(request.limit as number)
    : HISTORY_QUERY_DEFAULT_LIMIT;
  return {
    clientId: request.clientId?.trim() || "anonymous",
    token: Number.isFinite(request.token)
      ? Math.max(0, Math.trunc(request.token as number))
      : 0,
    query: request.query?.trim() || "",
    category: request.category || "all",
    filters: normalizeHistoryFilters(request.filters || {}),
    offset: Number.isFinite(request.offset)
      ? Math.max(0, Math.trunc(request.offset as number))
      : 0,
    limit: Math.min(HISTORY_QUERY_MAX_LIMIT, Math.max(1, requestedLimit)),
    expectedRevision:
      typeof request.expectedRevision === "number"
        ? request.expectedRevision
        : undefined,
  };
}

export function projectHistorySummary(
  entry: HistoryCatalogEntry,
): HistorySummary {
  return {
    ...entry,
    sourceContext: entry.sourceContext ? { ...entry.sourceContext } : undefined,
  };
}
