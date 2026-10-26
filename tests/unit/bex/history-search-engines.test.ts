import { describe, expect, it } from "vitest";
import {
  FuseFullTextSearchEngine,
} from "../../../src-bex/history-search-fuse";
import {
  HybridHistorySearchEngine,
} from "../../../src-bex/history-search-hybrid";
import {
  TrigramHistorySearchEngine,
} from "../../../src-bex/history-search-trigram";
import type {
  HistorySearchCorpusSource,
  HistorySearchEngine,
} from "../../../src-bex/history-search-engine";
import {
  relevanceCatalog,
  relevanceItems,
} from "../../fixtures/history-search-relevance";
import type { HistoryCatalogSnapshot } from "../../../src/shared/history-repository";

class Corpus implements HistorySearchCorpusSource {
  derived: unknown = null;
  derivedWrites = 0;
  imagePayloadReads = 0;
  readonly items = relevanceItems();
  readonly snapshot: HistoryCatalogSnapshot = {
    schemaVersion: 2,
    revision: 7,
    mediaRevision: 0,
    entries: relevanceCatalog(),
  };

  async getCatalogSnapshot() {
    return this.snapshot;
  }

  async *streamTextPayloads() {
    for (const item of this.items) {
      if (item.type === "image") continue;
      yield { id: item.id, text: item.content };
    }
  }

  async getDerivedIndex() {
    return this.derived;
  }

  async putDerivedIndex(_engineVersion: string, value: unknown) {
    this.derived = value;
    this.derivedWrites += 1;
  }
}

const candidates: Array<[string, () => HistorySearchEngine]> = [
  ["full-text Fuse", () => new FuseFullTextSearchEngine({ threshold: 0.4 })],
  ["hybrid", () => new HybridHistorySearchEngine({ threshold: 0.4 })],
  ["trigram", () => new TrigramHistorySearchEngine()],
];

describe.each(candidates)("%s history search", (_name, createEngine) => {
  it("passes exact, typo, URL, code, metadata and Unicode relevance fixtures", async () => {
    const engine = createEngine();
    await engine.build(new Corpus());

    await expect(top(engine, "needle")).resolves.toBe("exact");
    await expect(top(engine, "perfornance")).resolves.toBe("typo");
    await expect(top(engine, "example.com/docs")).resolves.toBe("url");
    await expect(top(engine, "map(value)")).resolves.toBe("code");
    await expect(top(engine, "architecture guide")).resolves.toBe("metadata");
    await expect(top(engine, "caffè")).resolves.toBe("unicode");
    await expect(top(engine, "guaranteed-no-match-xyz")).resolves.toBeUndefined();
  });

  it("uses exact-only matching for normalized queries shorter than four characters", async () => {
    const engine = createEngine();
    await engine.build(new Corpus());

    const found = await engine.search({ query: "aff", offset: 0, limit: 10, exactOnly: true });
    const fuzzyOnly = await engine.search({ query: "cfe", offset: 0, limit: 10, exactOnly: true });

    expect(found.ids[0]).toBe("unicode");
    expect(fuzzyOnly.ids).toEqual([]);
  });

  it("applies incremental deletion without rebuilding the corpus", async () => {
    const engine = createEngine();
    await engine.build(new Corpus());
    await engine.apply({ type: "delete", ids: ["exact"] });

    expect((await engine.search({ query: "needle", offset: 0, limit: 10 })).ids)
      .not.toContain("exact");
  });
});

describe("trigram derived index", () => {
  it("persists a versioned index and reloads it without streaming payloads", async () => {
    const source = new Corpus();
    const first = new TrigramHistorySearchEngine();
    await first.build(source);
    expect(source.derivedWrites).toBe(1);

    source.streamTextPayloads = async function* () {
      throw new Error("payload stream should not be read");
    };
    const reloaded = new TrigramHistorySearchEngine();
    await reloaded.build(source);

    await expect(top(reloaded, "perfornance")).resolves.toBe("typo");
  });

  it("keeps the rebuilt in-memory index usable when derived persistence hits quota", async () => {
    const source = new Corpus();
    source.putDerivedIndex = async () => {
      throw new Error("QUOTA_BYTES exceeded");
    };
    const engine = new TrigramHistorySearchEngine();

    await expect(engine.build(source)).resolves.toBeUndefined();
    await expect(top(engine, "perfornance")).resolves.toBe("typo");
  });
});

async function top(engine: HistorySearchEngine, query: string) {
  return (await engine.search({ query, offset: 0, limit: 10 })).ids[0];
}
