import { describe, expect, it, vi } from "vitest";
import { HistoryQueryService } from "../../../src-bex/history-query-service";
import type { HistorySearchEngine } from "../../../src-bex/history-search-engine";
import { createHistoryCatalogEntry } from "../../../src/shared/history-repository";
import type { ClipboardItem } from "../../../src/shared/types";
import { DEFAULT_HISTORY_FILTERS } from "../../../src/shared/history-view";

function item(id: string, content: string, overrides: Partial<ClipboardItem> = {}): ClipboardItem {
  return {
    id,
    timestamp: Number(id) || 1,
    type: "text",
    content,
    isPinned: false,
    source: "extension",
    ...overrides,
  };
}

function setup(items = [item("1", "alpha needle"), item("2", "bravo")]) {
  const getCatalogSnapshot = vi.fn(async () => ({
    schemaVersion: 2 as const,
    revision: 4,
    mediaRevision: 0,
    entries: items.map((entry) => createHistoryCatalogEntry(entry)),
  }));
  const repository = {
    getCatalogSnapshot,
    async getPayload(id: string) {
      const found = items.find((entry) => entry.id === id);
      return found ? { id, type: found.type, content: found.content } : null;
    },
    async getThumbnail() { return null; },
    async *streamTextPayloads() {
      for (const entry of items) if (entry.type !== "image")
        yield { id: entry.id, text: entry.content };
    },
    async getDerivedIndex() { return null; },
    async putDerivedIndex() {},
  };
  const engine: HistorySearchEngine = {
    build: vi.fn(async (source) => {
      await source.getCatalogSnapshot();
    }),
    apply: vi.fn(async () => undefined),
    search: vi.fn(async (request) => ({
      ids: request.query.includes("needle") || request.query === "alp" ? ["1"] : [],
      hasMore: false,
    })),
    dispose: vi.fn(),
  };
  return { repository, engine, getCatalogSnapshot };
}

describe("HistoryQueryService", () => {
  it("filters by executable and any file format while preserving filter choices", async () => {
    const sourceApp = { name: "Editor", executable: "C:\\Apps\\Editor.EXE" };
    const files = [
      { path: "/a.txt", name: "a.txt", size: 20, extension: "txt" },
      { path: "/b.PNG", name: "b.PNG", size: 30, extension: "PNG" },
    ];
    const { repository } = setup([
      item("1", "/a.txt\n/b.PNG", { type: "file", files, source: "desktop", sourceApp }),
      item("2", "other", { sourceApp: { name: "Other", executable: "/other" } }),
    ]);
    const service = new HistoryQueryService(repository);
    const page = await service.query({ filters: { ...DEFAULT_HISTORY_FILTERS, app: "c:/apps/editor.exe", format: "png" } });
    expect(page.items.map(({ id }) => id)).toEqual(["1"]);
    expect(page.facets.apps).toContainEqual(sourceApp);
    expect(page.facets.formats).toEqual(["png", "txt"]);
    expect((await service.query({ filters: { ...DEFAULT_HISTORY_FILTERS, app: "/other", format: "png" } })).items).toEqual([]);
  });
  it("matches Color clips from catalog previews and counts them without excluding text", async () => {
    const { repository } = setup([item("1", "#abc"), item("2", "#abc invalid"), item("3", "rgba(0,0,0,50%)")]);
    const service = new HistoryQueryService(repository);
    const colors = await service.query({ category: "color" });
    expect(colors.items.map(({ id }) => id)).toEqual(["3", "1"]);
    expect(colors.facets.tabCounts.color).toBe(2);
    expect((await service.query({ category: "text" })).items).toHaveLength(3);
  });
  it("keeps an edit at its original position when timestamps tie", async () => {
    const originals = [item("a", "first", { timestamp: 10 }), item("m", "middle", { timestamp: 10 }), item("z", "last", { timestamp: 10 })];
    const before = setup(originals);
    const originalPage = await new HistoryQueryService(before.repository).query();
    expect(originalPage.items.map(({ id }) => id)).toEqual(["a", "m", "z"]);
    const edited = setup([originals[0]!, item("0-new-id", "edited", { timestamp: 10, positionId: "m" }), originals[2]!]);
    const editedPage = await new HistoryQueryService(edited.repository).query();
    expect(editedPage.items.map(({ id }) => id)).toEqual(["a", "0-new-id", "z"]);
  });
  it("deduplicates the in-progress cold catalog load and index build", async () => {
    const { repository, engine, getCatalogSnapshot } = setup();
    const service = new HistoryQueryService(repository, () => engine);

    await Promise.all([
      service.query({ query: "needle", clientId: "popup", token: 1 }),
      service.query({ query: "needle", clientId: "tooltip", token: 1 }),
    ]);

    expect(getCatalogSnapshot).toHaveBeenCalledTimes(1);
    expect(engine.build).toHaveBeenCalledTimes(1);
  });

  it("uses exact-only matching below four normalized characters", async () => {
    const { repository, engine } = setup();
    const service = new HistoryQueryService(repository, () => engine);

    const page = await service.query({ query: "alp", token: 9 });

    expect(engine.search).toHaveBeenCalledWith(expect.objectContaining({ exactOnly: true }));
    expect(page.items.map(({ id }) => id)).toEqual(["1"]);
    expect(page.token).toBe(9);
  });

  it("returns bounded pages, facets and look-ahead hasMore without a total", async () => {
    const many = Array.from({ length: 35 }, (_, index) =>
      item(String(index + 1), `entry-${index + 1}`, {
        type: index % 2 ? "code" : "text",
        language: index % 2 ? "ts" : undefined,
      }),
    );
    const { repository, engine } = setup(many);
    const service = new HistoryQueryService(repository, () => engine);

    const page = await service.query({ limit: 30 });

    expect(page.items).toHaveLength(30);
    expect(page.hasMore).toBe(true);
    expect(page.facets.languages).toEqual(["ts"]);
    expect(page.facets.tabCounts.all).toBe(35);
    expect("total" in page).toBe(false);
  });

  it("resets a stale offset when the expected revision differs", async () => {
    const { repository, engine } = setup();
    const service = new HistoryQueryService(repository, () => engine);

    const page = await service.query({ offset: 10, expectedRevision: 3 });

    expect(page.reset).toBe(true);
    expect(page.items.map(({ id }) => id)).toEqual(["2", "1"]);
  });

  it("returns a bounded context preview for an exact match beyond the catalog preview", async () => {
    const long = `${"prefix ".repeat(100)}final-result-needle accepted`;
    const { repository, engine } = setup([item("1", long)]);
    const service = new HistoryQueryService(repository, () => engine);

    const page = await service.query({ query: "final-result-needle" });

    expect(page.items[0].preview).toContain("final-result-needle");
    expect(page.items[0].preview.length).toBeLessThanOrEqual(512);
  });
});
