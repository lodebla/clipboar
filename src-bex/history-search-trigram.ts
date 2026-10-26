import {
  loadSearchDocuments,
  metadataText,
  normalizeSearchText,
  paginateRanked,
  stableDocumentOrder,
  type HistorySearchCorpusSource,
  type HistorySearchDocument,
  type HistorySearchEngine,
  type HistorySearchMutation,
  type RankedHistorySearch,
  type RankedHistoryResult,
} from "./history-search-engine";

export const TRIGRAM_ENGINE_VERSION = "trigram-v2";

interface SerializedTrigramIndex {
  version: typeof TRIGRAM_ENGINE_VERSION;
  revision: number;
  documents: HistorySearchDocument[];
}

export class TrigramHistorySearchEngine implements HistorySearchEngine {
  private documents = new Map<string, HistorySearchDocument>();
  private postings = new Map<string, Set<string>>();
  /** Per document, computed once at indexing: normalized searchable text and its trigram count. */
  private searchText = new Map<string, string>();
  private trigramCount = new Map<string, number>();

  async build(source: HistorySearchCorpusSource): Promise<void> {
    const snapshot = await source.getCatalogSnapshot();
    const derived = await source.getDerivedIndex(TRIGRAM_ENGINE_VERSION) as
      | SerializedTrigramIndex
      | null;
    if (
      derived?.version === TRIGRAM_ENGINE_VERSION &&
      derived.revision === snapshot.revision &&
      Array.isArray(derived.documents)
    ) {
      this.replaceDocuments(derived.documents);
      return;
    }
    const loaded = await loadSearchDocuments(source);
    this.replaceDocuments(loaded.documents);
    try {
      await source.putDerivedIndex(TRIGRAM_ENGINE_VERSION, {
        version: TRIGRAM_ENGINE_VERSION,
        revision: loaded.snapshot.revision,
        documents: loaded.documents,
      } satisfies SerializedTrigramIndex);
    } catch {
      // Derived data is an optimization only. Quota pressure must never make
      // authoritative history or the freshly built in-memory index unreadable.
    }
  }

  async apply(event: HistorySearchMutation): Promise<void> {
    if (event.type === "delete") {
      for (const id of event.ids) this.documents.delete(id);
    } else {
      this.documents.set(event.entry.id, {
        id: event.entry.id,
        fullText: event.entry.type === "image" ? event.entry.ocrText || "" : event.payload?.text || "",
        metadataText: metadataText(event.entry),
        preview: event.entry.preview,
        isPinned: event.entry.isPinned,
        timestamp: event.entry.timestamp,
        order: this.documents.size,
      });
    }
    this.rebuildPostings();
  }

  async search(request: RankedHistorySearch): Promise<RankedHistoryResult> {
    const query = normalizeSearchText(request.query.trim());
    if (!query) return paginateRanked([], request);
    const documents = [...this.documents.values()];
    const exact = documents
      .filter((document) => this.searchText.get(document.id)!.includes(query))
      .sort(stableDocumentOrder);
    if (request.exactOnly)
      return paginateRanked(exact.map(({ id }) => id), request);

    const exactIds = new Set(exact.map(({ id }) => id));
    const queryTrigrams = trigrams(query);
    const overlaps = new Map<string, number>();
    for (const trigram of queryTrigrams) {
      for (const id of this.postings.get(trigram) || [])
        overlaps.set(id, (overlaps.get(id) || 0) + 1);
    }
    const fuzzy = [...overlaps]
      .map(([id, overlap]) => {
        const document = this.documents.get(id)!;
        const documentTrigrams = this.trigramCount.get(id)!;
        const containment = overlap / Math.max(1, queryTrigrams.size);
        const dice = (2 * overlap) / Math.max(1, queryTrigrams.size + Math.min(documentTrigrams, queryTrigrams.size * 4));
        return { document, score: containment * 0.8 + dice * 0.2 };
      })
      .filter(({ document, score }) => !exactIds.has(document.id) && score >= 0.28)
      .sort((left, right) => right.score - left.score || stableDocumentOrder(left.document, right.document))
      .map(({ document }) => document.id);
    return paginateRanked([...exact.map(({ id }) => id), ...fuzzy], request);
  }

  dispose(): void {
    this.documents.clear();
    this.postings.clear();
    this.searchText.clear();
    this.trigramCount.clear();
  }

  private replaceDocuments(documents: HistorySearchDocument[]): void {
    this.documents = new Map(documents.map((document) => [document.id, document]));
    this.rebuildPostings();
  }

  private rebuildPostings(): void {
    this.postings.clear();
    this.searchText.clear();
    this.trigramCount.clear();
    for (const document of this.documents.values()) {
      const text = searchable(document);
      const documentTrigrams = trigrams(text);
      this.searchText.set(document.id, text);
      this.trigramCount.set(document.id, documentTrigrams.size);
      for (const trigram of documentTrigrams) {
        const ids = this.postings.get(trigram) || new Set<string>();
        ids.add(document.id);
        this.postings.set(trigram, ids);
      }
    }
  }
}

function searchable(document: HistorySearchDocument): string {
  return normalizeSearchText(`${document.fullText} ${document.metadataText}`);
}

function trigrams(text: string): Set<string> {
  if (text.length < 3) return new Set(text ? [text] : []);
  const values = new Set<string>();
  for (let index = 0; index <= text.length - 3; index += 1)
    values.add(text.slice(index, index + 3));
  return values;
}
