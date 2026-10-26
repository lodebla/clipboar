import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  HISTORY_QUERY_DEBOUNCE_MS,
  type HistoryFacets,
  type HistorySummary,
} from "../../../src/shared/history-query";
import type { TooltipHistoryRequester } from "../loadItems";
import type {
  HistoryCategory,
  HistoryFilters,
} from "../../../src/shared/history-view";

export interface TooltipHistoryQueryState {
  items: HistorySummary[];
  facets: HistoryFacets;
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
  refresh: () => void;
}

interface TooltipHistoryQueryOptions {
  query: string;
  category: HistoryCategory;
  filters: HistoryFilters;
  requester: TooltipHistoryRequester;
}

const EMPTY_FACETS: HistoryFacets = {
  tabCounts: {},
  languages: [],
  apps: [],
  formats: [],
};

export function useTooltipHistoryQuery(
  options: TooltipHistoryQueryOptions,
): TooltipHistoryQueryState {
  const requester = options.requester;
  const [items, setItems] = useState<HistorySummary[]>([]);
  const [facets, setFacets] = useState<HistoryFacets>(EMPTY_FACETS);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nextOffset, setNextOffset] = useState<number | undefined>(undefined);
  const revisionRef = useRef<number | undefined>(undefined);
  const [refreshKey, setRefreshKey] = useState(0);
  const requestToken = useRef(0);

  const runRequest = useCallback(
    async (offset: number, append: boolean, token: number) => {
      try {
        const page = await requester({
          query: options.query,
          category: options.category,
          filters: options.filters,
          offset,
          limit: 30,
          // Omitted (not `undefined`) for a fresh page: the desktop bridge
          // rejects explicit `undefined` request members.
          ...(append && revisionRef.current !== undefined
            ? { expectedRevision: revisionRef.current }
            : {}),
        });
        if (token !== requestToken.current) return;
        // A superseded request is not a failure: a newer page is on its way.
        if (page.stale) return;
        if (!page.success)
          throw new Error(page.error || "History query failed");
        setItems((current) =>
          append && !page.reset ? [...current, ...page.items] : page.items,
        );
        setFacets(page.facets);
        setNextOffset(page.hasMore ? offset + page.items.length : undefined);
        revisionRef.current = page.revision;
        setError(null);
      } catch (reason) {
        if (token !== requestToken.current) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (token === requestToken.current) setLoading(false);
      }
    },
    [
      requester,
      options.query,
      options.category,
      options.filters.date,
      options.filters.pin,
      options.filters.source,
      options.filters.language,
      options.filters.app,
      options.filters.format,
    ],
  );

  useEffect(() => {
    const token = ++requestToken.current;
    setLoading(true);
    const delay = options.query.trim() ? HISTORY_QUERY_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => {
      void runRequest(0, false, token);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    options.query,
    options.category,
    options.filters.date,
    options.filters.pin,
    options.filters.source,
    options.filters.language,
    options.filters.app,
    options.filters.format,
    refreshKey,
    runRequest,
  ]);

  const loadMore = useCallback(() => {
    if (loading || nextOffset === undefined) return;
    const token = ++requestToken.current;
    setLoading(true);
    void runRequest(nextOffset, true, token);
  }, [loading, nextOffset, runRequest]);

  const refresh = useCallback(() => {
    setRefreshKey((current) => current + 1);
  }, []);

  return {
    items,
    facets,
    loading,
    error,
    hasMore: nextOffset !== undefined,
    loadMore,
    refresh,
  };
}
