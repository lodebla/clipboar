import {
  HISTORY_CATEGORIES,
  matchesHistoryCategory,
  matchesHistoryFilters,
} from "../src/shared/history-view";
import { normalizeExecutableIdentity, normalizeFileFormat } from "../src/shared/executable-identity";
import {
  HISTORY_QUERY_FUZZY_MIN_LENGTH,
  normalizeHistoryQuery,
  projectHistorySummary,
  type HistoryPage,
  type HistoryPayloadResponse,
  type HistoryQuery,
  type HistoryThumbnailResponse,
} from "../src/shared/history-query";
import type {
  HistoryCatalogEntry,
  HistoryCatalogSnapshot,
  HistorySearchPayload,
} from "../src/shared/history-repository";
import { HISTORY_CATALOG_PREVIEW_LENGTH } from "../src/shared/history-repository";
import type { ClipboardItem } from "../src/shared/types";
import type {
  HistorySearchCorpusSource,
  HistorySearchEngine,
} from "./history-search-engine";
import { TrigramHistorySearchEngine } from "./history-search-trigram";

export interface HistoryQueryRepository {
  getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  getPayload(id: string): Promise<import("../src/shared/history-repository").HistoryPayload | null>;
  getThumbnail(id: string): Promise<import("../src/shared/history-repository").HistoryThumbnail | null>;
  streamTextPayloads(): AsyncIterable<HistorySearchPayload>;
  getDerivedIndex(engineVersion: string): Promise<unknown | null>;
  putDerivedIndex(engineVersion: string, value: unknown): Promise<void>;
}

interface CatalogCache {
  snapshot: HistoryCatalogSnapshot;
  entriesById: Map<string, HistoryCatalogEntry>;
}

export class HistoryQueryService {
  private catalog: CatalogCache | null = null;
  private catalogPromise: Promise<CatalogCache> | null = null;
  private engine: HistorySearchEngine | null = null;
  private enginePromise: Promise<HistorySearchEngine> | null = null;

  constructor(
    private readonly repository: HistoryQueryRepository,
    private readonly createEngine: () => HistorySearchEngine = () =>
      new TrigramHistorySearchEngine(),
  ) {}

  async query(request: Partial<HistoryQuery> = {}): Promise<HistoryPage> {
    const query = normalizeHistoryQuery(request);
    const cache = await this.ensureCatalog();
    const reset =
      query.expectedRevision !== undefined &&
      query.expectedRevision !== cache.snapshot.revision;
    const offset = reset ? 0 : query.offset;
    const eligible = cache.snapshot.entries.filter((entry) =>
      matchesEntry(entry, query),
    );
    let pageEntries: HistoryCatalogEntry[];
    let hasMore: boolean;

    if (query.query) {
      const engine = await this.ensureEngine(cache);
      const result = await engine.search({
        query: query.query,
        offset,
        limit: query.limit,
        exactOnly:
          [...query.query.normalize("NFKC")].length <
          HISTORY_QUERY_FUZZY_MIN_LENGTH,
        eligibleIds: new Set(eligible.map(({ id }) => id)),
      });
      pageEntries = result.ids
        .map((id) => cache.entriesById.get(id))
        .filter((entry): entry is HistoryCatalogEntry => Boolean(entry));
      hasMore = result.hasMore;
    } else {
      const ordered = [...eligible].sort(compareEntries);
      const retained = ordered.slice(offset, offset + query.limit + 1);
      pageEntries = retained.slice(0, query.limit);
      hasMore = retained.length > query.limit;
    }

    const summaries = await Promise.all(
      pageEntries.map(async (entry) => {
        const summary = projectHistorySummary(entry);
        if (
          !query.query ||
          entry.type === "image" ||
          entry.preview.toLocaleLowerCase().includes(query.query.toLocaleLowerCase())
        ) return summary;
        const payload = await this.repository.getPayload(entry.id);
        return payload
          ? { ...summary, preview: contextPreview(payload.content, query.query) }
          : summary;
      }),
    );

    return {
      success: true,
      items: summaries,
      revision: cache.snapshot.revision,
      token: query.token,
      hasMore,
      reset,
      facets: createFacets(cache.snapshot.entries, query),
    };
  }

  async getPayload(id: string): Promise<HistoryPayloadResponse> {
    const payload = await this.repository.getPayload(id);
    return payload
      ? { success: true, payload }
      : { success: false, error: "Clipboard item no longer exists" };
  }

  async getThumbnail(id: string): Promise<HistoryThumbnailResponse> {
    const [thumbnail, cache] = await Promise.all([
      this.repository.getThumbnail(id),
      this.ensureCatalog(),
    ]);
    const entry = cache.entriesById.get(id);
    return {
      success: Boolean(thumbnail),
      id,
      thumbnail: thumbnail || undefined,
      state: entry?.thumbnailState || "missing",
      error: entry ? undefined : "Clipboard item no longer exists",
    };
  }

  invalidate(revision?: number): void {
    if (
      revision !== undefined &&
      this.catalog &&
      revision <= this.catalog.snapshot.revision
    ) return;
    this.engine?.dispose();
    this.engine = null;
    this.enginePromise = null;
    this.catalog = null;
    this.catalogPromise = null;
  }

  private ensureCatalog(): Promise<CatalogCache> {
    if (this.catalog) return Promise.resolve(this.catalog);
    if (this.catalogPromise) return this.catalogPromise;
    this.catalogPromise = this.repository.getCatalogSnapshot().then((snapshot) => {
      const cache = {
        snapshot,
        entriesById: new Map(snapshot.entries.map((entry) => [entry.id, entry])),
      };
      this.catalog = cache;
      this.catalogPromise = null;
      return cache;
    }, (error) => {
      this.catalogPromise = null;
      throw error;
    });
    return this.catalogPromise;
  }

  private ensureEngine(cache: CatalogCache): Promise<HistorySearchEngine> {
    if (this.engine) return Promise.resolve(this.engine);
    if (this.enginePromise) return this.enginePromise;
    const engine = this.createEngine();
    const source: HistorySearchCorpusSource = {
      getCatalogSnapshot: async () => cache.snapshot,
      streamTextPayloads: () => this.repository.streamTextPayloads(),
      getDerivedIndex: (version) => this.repository.getDerivedIndex(version),
      putDerivedIndex: (version, value) =>
        this.repository.putDerivedIndex(version, value),
    };
    this.enginePromise = engine.build(source).then(() => {
      this.engine = engine;
      this.enginePromise = null;
      return engine;
    }, (error) => {
      engine.dispose();
      this.enginePromise = null;
      throw error;
    });
    return this.enginePromise;
  }
}

function contextPreview(content: string, query: string): string {
  if (content.length <= HISTORY_CATALOG_PREVIEW_LENGTH) return content;
  const match = content.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (match < 0) return content.slice(0, HISTORY_CATALOG_PREVIEW_LENGTH);
  const innerLength = HISTORY_CATALOG_PREVIEW_LENGTH - 2;
  const preferred = match - Math.floor((innerLength - query.length) / 2);
  const start = Math.max(0, Math.min(preferred, content.length - innerLength));
  const end = Math.min(content.length, start + innerLength);
  return `${start > 0 ? "…" : ""}${content.slice(start, end)}${end < content.length ? "…" : ""}`;
}

function matchesEntry(entry: HistoryCatalogEntry, query: HistoryQuery): boolean {
  const metadataOnly = entry as unknown as ClipboardItem;
  return matchesHistoryCategory(metadataOnly, query.category) &&
    matchesHistoryFilters(metadataOnly, query.filters, Date.now());
}

function createFacets(
  entries: HistoryCatalogEntry[],
  query: HistoryQuery,
) {
  const filters = { ...query.filters, language: "" };
  const filtered = entries.filter((entry) =>
    matchesHistoryFilters(entry as unknown as ClipboardItem, filters, Date.now()),
  );
  const categories = new Set<string>([
    ...HISTORY_CATEGORIES.map(({ name }) => name),
    "color",
    ...entries.flatMap((entry) =>
      [entry.customCategory, entry.exclusiveCategory].filter(
        (value): value is string => Boolean(value),
      ),
    ),
  ]);
  const choiceEntries = entries.filter((entry) =>
    matchesHistoryFilters(entry as unknown as ClipboardItem, { ...query.filters, language: "", app: "", format: "" }, Date.now()),
  );
  const apps = new Map<string, { name: string; executable: string }>();
  const formats = new Set<string>();
  for (const entry of choiceEntries) {
    if (entry.sourceApp) {
      const { name, executable } = entry.sourceApp;
      const identity = normalizeExecutableIdentity(executable);
      if (!apps.has(identity)) apps.set(identity, { name, executable });
    }
    for (const file of entry.files || []) {
      const format = normalizeFileFormat(file.extension);
      if (format) formats.add(format);
    }
  }
  return {
    apps: [...apps.values()].sort((left, right) => left.name.localeCompare(right.name)),
    formats: [...formats].sort(),
    tabCounts: Object.fromEntries(
      [...categories].map((category) => [
        category,
        filtered.filter((entry) =>
          matchesHistoryCategory(entry as unknown as ClipboardItem, category),
        ).length,
      ]),
    ),
    languages: Array.from(
      new Set(
        filtered
          .filter(({ type, language }) => type === "code" && language)
          .map(({ language }) => language as string),
      ),
    ).sort(),
  };
}

function compareEntries(
  left: HistoryCatalogEntry,
  right: HistoryCatalogEntry,
): number {
  const leftPosition = left.positionId ?? left.id;
  const rightPosition = right.positionId ?? right.id;
  return Number(right.isPinned) - Number(left.isPinned) ||
    right.timestamp - left.timestamp ||
    (leftPosition < rightPosition ? -1 : leftPosition > rightPosition ? 1 : 0) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}
