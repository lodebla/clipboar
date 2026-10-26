import Fuse from "fuse.js";
import {
  loadSearchDocuments,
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

export class HybridHistorySearchEngine implements HistorySearchEngine {
  private documents: HistorySearchDocument[] = [];
  private index: Fuse<HistorySearchDocument> | null = null;

  constructor(private readonly options: { threshold?: number } = {}) {}

  async build(source: HistorySearchCorpusSource): Promise<void> {
    this.documents = (await loadSearchDocuments(source)).documents;
    this.rebuild();
  }

  async apply(event: HistorySearchMutation): Promise<void> {
    if (event.type === "delete") {
      const ids = new Set(event.ids);
      this.documents = this.documents.filter(({ id }) => !ids.has(id));
    } else {
      this.documents = this.documents.filter(({ id }) => id !== event.entry.id);
      this.documents.push({
        id: event.entry.id,
        fullText: event.payload?.text || "",
        metadataText: [event.entry.sourceContext?.pageTitle, event.entry.sourceContext?.domain, event.entry.language].filter(Boolean).join(" "),
        preview: event.entry.preview,
        isPinned: event.entry.isPinned,
        timestamp: event.entry.timestamp,
        order: this.documents.length,
      });
    }
    this.rebuild();
  }

  async search(request: RankedHistorySearch): Promise<RankedHistoryResult> {
    const query = normalizeSearchText(request.query.trim());
    const exact = this.documents
      .filter((document) => normalizeSearchText(`${document.fullText} ${document.metadataText}`).includes(query))
      .sort(stableDocumentOrder);
    if (!query || request.exactOnly)
      return paginateRanked(query ? exact.map(({ id }) => id) : [], request);
    const exactIds = new Set(exact.map(({ id }) => id));
    const fuzzy = (this.index?.search(request.query) || [])
      .map(({ item }) => item.id)
      .filter((id) => !exactIds.has(id));
    return paginateRanked([...exact.map(({ id }) => id), ...fuzzy], request);
  }

  dispose(): void {
    this.documents = [];
    this.index = null;
  }

  private rebuild(): void {
    this.index = new Fuse(this.documents, {
      threshold: this.options.threshold ?? 0.4,
      ignoreLocation: true,
      minMatchCharLength: 4,
      includeScore: true,
      includeMatches: false,
      findAllMatches: false,
      keys: [
        { name: "preview", weight: 0.75 },
        { name: "metadataText", weight: 0.25 },
      ],
    });
  }
}
