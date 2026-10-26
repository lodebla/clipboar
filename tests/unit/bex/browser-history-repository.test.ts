import { describe, expect, it } from "vitest";
import {
  BrowserHistoryRepository,
  REPLACEMENT_CONTENT_CONFLICT,
} from "../../../src-bex/browser-history-repository";
import { HistoryQueryService } from "../../../src-bex/history-query-service";
import type { HistoryThumbnail } from "../../../src/shared/history-repository";
import { SNIPPET_TAG_CONFLICT_ERROR } from "../../../src/shared/surface-client";
import type { ClipboardItem } from "../../../src/shared/types";

class MemoryStorage {
  values: Record<string, unknown>;
  setCalls = 0;
  failSetCall = 0;
  getCalls = 0;
  removeCalls = 0;
  failRemoveCall = 0;

  constructor(values: Record<string, unknown> = {}) {
    this.values = structuredClone(values);
  }

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    this.getCalls += 1;
    if (keys === null) return structuredClone(this.values);
    const requested = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(
      requested
        .filter((key) => key in this.values)
        .map((key) => [key, structuredClone(this.values[key])]),
    );
  }

  async set(values: Record<string, unknown>): Promise<void> {
    this.setCalls += 1;
    if (this.setCalls === this.failSetCall) throw new Error("quota failure");
    Object.assign(this.values, structuredClone(values));
  }

  async remove(keys: string | string[]): Promise<void> {
    this.removeCalls += 1;
    if (this.removeCalls === this.failRemoveCall)
      throw new Error("cleanup failure");
    for (const key of Array.isArray(keys) ? keys : [keys])
      delete this.values[key];
  }
}

function item(
  id: string,
  overrides: Partial<ClipboardItem> = {},
): ClipboardItem {
  return {
    id,
    timestamp: Number(id.replace(/\D/g, "")) || 1,
    type: "text",
    content: `content-${id}`,
    isPinned: false,
    source: "extension",
    ...overrides,
  };
}

/** Content ids as `clipIdFor` derives them: blind to surrounding whitespace and line endings. */
const identify = async ({ type, content }: Pick<ClipboardItem, "type" | "content">) =>
  `${type}:${content.replace(/\r\n/g, "\n").trim()}`;

describe("BrowserHistoryRepository", () => {
  it("keeps the original payload when an in-place edit cannot publish its catalog and Undo", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage, { identify });
    await repository.put(item("original", { content: "original" }));
    const before = await repository.getCatalogSnapshot();
    const write = storage.set.bind(storage);
    storage.set = async (values) => {
      if (Object.hasOwn(values, "history:v2:catalog")) throw new Error("quota failure");
      await write(values);
    };
    await expect(repository.replaceItemContent("text:original", "original ")).rejects.toThrow("quota failure");
    expect((await repository.getPayload("text:original"))?.content).toBe("original");
    expect(await repository.getCatalogSnapshot()).toEqual(before);
    expect((await repository.syncView()).edits).toEqual([]);
  });
  it("starts with an empty v2 catalog without importing the legacy items key", async () => {
    const storage = new MemoryStorage({ items: [item("legacy")] });
    const repository = new BrowserHistoryRepository(storage);

    const snapshot = await repository.getCatalogSnapshot();

    expect(snapshot).toMatchObject({
      schemaVersion: 2,
      revision: 0,
      entries: [],
    });
    await expect(repository.getPayload("legacy")).resolves.toBeNull();
  });

  it("loads an existing v2 catalog and its per-id payloads", async () => {
    const storage = new MemoryStorage();
    const first = new BrowserHistoryRepository(storage);
    await first.put(item("persisted"));

    const restarted = new BrowserHistoryRepository(storage);

    expect(
      (await restarted.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["persisted"]);
    await expect(restarted.getPayload("persisted")).resolves.toMatchObject({
      id: "persisted",
      content: "content-persisted",
    });
  });

  it("serializes writes and advances the history revision once per mutation", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());

    const [first, second] = await Promise.all([
      repository.put(item("1")),
      repository.put(item("2")),
    ]);

    expect([first.revision, second.revision]).toEqual([1, 2]);
    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["2", "1"]);
  });

  it("does not advance the revision when catalog publication fails", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage);
    await repository.initialize();
    storage.failSetCall = storage.setCalls + 2;

    await expect(repository.put(item("unpublished"))).rejects.toThrow(
      "quota failure",
    );

    expect(await repository.getCatalogSnapshot()).toMatchObject({
      revision: 0,
      entries: [],
    });
    const reopened = new BrowserHistoryRepository(storage);
    await expect(reopened.getPayload("unpublished")).resolves.toBeNull();
  });

  it("deduplicates matching type and payload under the existing canonical id", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(item("old", { timestamp: 1, content: "same" }));

    const mutation = await repository.put(
      item("new", { timestamp: 2, content: "same" }),
    );

    expect(mutation.ids).toEqual(["old"]);
    expect(
      (await repository.getCatalogSnapshot()).entries.map(
        ({ id, timestamp }) => ({ id, timestamp }),
      ),
    ).toEqual([{ id: "old", timestamp: 2 }]);
    await expect(repository.getPayload("old")).resolves.toMatchObject({
      id: "old",
      content: "same",
    });
    await expect(repository.getPayload("new")).resolves.toBeNull();
  });

  it("preserves copied-page metadata when polling replaces identical content", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(
      item("copy", {
        timestamp: 1,
        content: "same text",
        sourceContext: {
          domain: "docs.example",
          pageTitle: "Documentation",
          faviconUrl: "https://docs.example/favicon.ico",
        },
      }),
    );

    await repository.put(
      item("poll", {
        timestamp: 2,
        content: "same text",
        sourceContext: undefined,
      }),
    );

    const snapshot = await repository.getCatalogSnapshot();
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]).toMatchObject({
      id: "copy",
      timestamp: 2,
      sourceContext: {
        domain: "docs.example",
        pageTitle: "Documentation",
        faviconUrl: "https://docs.example/favicon.ico",
      },
    });
  });

  it("deduplicates visually identical copied and polled text with normalized whitespace", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(
      item("copy", {
        timestamp: 1,
        content: "Copied paragraph",
        sourceContext: {
          domain: "docs.example",
          pageTitle: "Documentation",
        },
      }),
    );

    await repository.put(
      item("poll", {
        timestamp: 2,
        content: "Copied paragraph\r\n",
        sourceContext: undefined,
      }),
    );

    const snapshot = await repository.getCatalogSnapshot();
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]).toMatchObject({
      id: "copy",
      timestamp: 2,
      sourceContext: {
        domain: "docs.example",
        pageTitle: "Documentation",
      },
    });
    await expect(repository.getPayload("copy")).resolves.toMatchObject({
      id: "copy",
      content: "Copied paragraph\r\n",
    });
    await expect(repository.getPayload("poll")).resolves.toBeNull();
  });

  it("prefers newer explicit source metadata on an identical duplicate", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(
      item("old", {
        timestamp: 1,
        content: "same text",
        sourceContext: { domain: "old.example", pageTitle: "Old page" },
      }),
    );

    await repository.put(
      item("new", {
        timestamp: 2,
        content: "same text",
        sourceContext: { domain: "new.example", pageTitle: "New page" },
      }),
    );

    const snapshot = await repository.getCatalogSnapshot();
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]).toMatchObject({
      id: "old",
      timestamp: 2,
      sourceContext: { domain: "new.example", pageTitle: "New page" },
    });
  });

  it("preserves canonical pin, categories, payload, and ready thumbnail on recapture", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage);
    await repository.put(
      item("canonical", {
        timestamp: 1,
        type: "image",
        content: "data:image/png;base64,SAME",
        language: "binary",
        isPinned: true,
        customCategory: "Reference",
        exclusiveCategory: "Private",
        source: "desktop",
        sourceContext: {
          domain: "old.example",
          pageTitle: "Original",
        },
      }),
    );
    await repository.saveThumbnail({
      id: "canonical",
      dataUrl: "data:image/webp;base64,THUMB",
      width: 32,
      height: 20,
      format: "image/webp",
      byteLength: 27,
    });

    const mutation = await repository.put(
      item("capture", {
        timestamp: 9,
        type: "image",
        content: "data:image/png;base64,SAME",
        language: undefined,
        isPinned: false,
        customCategory: undefined,
        exclusiveCategory: undefined,
        sourceContext: undefined,
      }),
    );

    expect(mutation.ids).toEqual(["canonical"]);
    expect((await repository.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({
        id: "canonical",
        timestamp: 9,
        language: "binary",
        isPinned: true,
        customCategory: "Reference",
        exclusiveCategory: "Private",
        source: "extension",
        sourceContext: {
          domain: "old.example",
          pageTitle: "Original",
        },
        thumbnailState: "ready",
      }),
    ]);
    await expect(repository.getPayload("canonical")).resolves.toMatchObject({
      id: "canonical",
      content: "data:image/png;base64,SAME",
    });
    await expect(repository.getThumbnail("canonical")).resolves.toMatchObject({
      id: "canonical",
      dataUrl: "data:image/webp;base64,THUMB",
    });
  });

  it("reports the canonical id for pending thumbnail work", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(
      item("canonical", {
        timestamp: 1,
        type: "image",
        content: "data:image/png;base64,SAME",
      }),
    );

    const mutation = await repository.put(
      item("capture", {
        timestamp: 2,
        type: "image",
        content: "data:image/png;base64,SAME",
      }),
    );

    expect(mutation.ids).toEqual(["canonical"]);
    expect((await repository.getCatalogSnapshot()).entries[0]).toMatchObject({
      id: "canonical",
      thumbnailState: "pending",
    });
  });

  it("omits retention-discarded captures from mutation ids", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      now: () => 10 * 24 * 60 * 60 * 1000,
      loadRetentionSettings: async () => ({
        historyLimit: 0,
        retentionDays: 7,
      }),
    });

    const mutation = await repository.put(item("expired", { timestamp: 1 }));

    expect(mutation.ids).toEqual([]);
    expect((await repository.getCatalogSnapshot()).entries).toEqual([]);
    await expect(repository.getPayload("expired")).resolves.toBeNull();
  });

  it("deletes with an opaque token and restores without returning payloads", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(item("1", { content: "SECRET" }));

    const deleted = await repository.delete(["1"]);

    expect(deleted.undoToken).toEqual(expect.any(String));
    expect(deleted.expiresAt).toBeGreaterThan(Date.now());
    expect(JSON.stringify(deleted)).not.toContain("SECRET");
    expect(await repository.getPayload("1")).toBeNull();

    const restored = await repository.restore(deleted.undoToken!);
    expect(restored.reason).toBe("restore");
    expect(await repository.getPayload("1")).toMatchObject({
      content: "SECRET",
    });
  });

  it("consumes an undo token at restore publication despite cleanup failure", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage, {
      createToken: (() => {
        let sequence = 0;
        return () => `token-${++sequence}`;
      })(),
    });
    await repository.put(item("1", { content: "SECRET" }));
    const firstDelete = await repository.delete(["1"]);
    storage.failRemoveCall = storage.removeCalls + 1;

    await expect(
      repository.restore(firstDelete.undoToken!),
    ).resolves.toMatchObject({
      reason: "restore",
      ids: ["1"],
    });

    const reopened = new BrowserHistoryRepository(storage, {
      createToken: () => "token-2",
    });
    await reopened.initialize();
    await reopened.delete(["1"]);
    await expect(reopened.restore(firstDelete.undoToken!)).rejects.toThrow(
      "Undo token is missing or expired",
    );
    expect((await reopened.getCatalogSnapshot()).entries).toEqual([]);
  });

  it("reconciles consumed and malformed tombstone markers without blocking startup", async () => {
    const storage = new MemoryStorage({
      "history:v2:tombstone:consumed": { consumed: true },
      "history:v2:tombstone:null": null,
      "history:v2:tombstone:malformed": { expiresAt: "tomorrow" },
    });
    const repository = new BrowserHistoryRepository(storage);

    await expect(repository.initialize()).resolves.toBeUndefined();

    expect(Object.keys(storage.values)).not.toContain(
      "history:v2:tombstone:consumed",
    );
    expect(Object.keys(storage.values)).not.toContain(
      "history:v2:tombstone:null",
    );
    expect(Object.keys(storage.values)).not.toContain(
      "history:v2:tombstone:malformed",
    );
  });

  it("advances media revision without invalidating history search revision", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(
      item("image", {
        type: "image",
        content: "data:image/png;base64,ORIGINAL",
      }),
    );
    const before = await repository.getCatalogSnapshot();
    const thumbnail: Omit<HistoryThumbnail, "mediaRevision"> = {
      id: "image",
      dataUrl: "data:image/webp;base64,THUMB",
      width: 32,
      height: 20,
      format: "image/webp",
      byteLength: 24,
    };

    await repository.saveThumbnail(thumbnail);
    const after = await repository.getCatalogSnapshot();

    expect(after.revision).toBe(before.revision);
    expect(after.mediaRevision).toBe(before.mediaRevision + 1);
    expect(after.entries[0].thumbnailState).toBe("ready");
    expect(await repository.getThumbnail("image")).toMatchObject(thumbnail);
  });

  it("stores reconstructible derived indexes separately by engine version", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage);
    await repository.getCatalogSnapshot();

    await repository.putDerivedIndex("trigram-v1", {
      revision: 1,
      postings: ["abc"],
    });

    await expect(repository.getDerivedIndex("trigram-v1")).resolves.toEqual({
      revision: 1,
      postings: ["abc"],
    });
    await expect(repository.getDerivedIndex("fuse-v1")).resolves.toBeNull();
    expect(JSON.stringify(await repository.getCatalogSnapshot())).not.toContain(
      "postings",
    );
  });

  it("streams a large text corpus through bounded storage batches", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage, {
      payloadBatchSize: 100,
    });
    await repository.replace(
      Array.from({ length: 250 }, (_, index) => item(String(index))),
    );
    storage.getCalls = 0;

    const streamed = [];
    for await (const payload of repository.streamTextPayloads())
      streamed.push(payload);

    expect(streamed).toHaveLength(250);
    expect(storage.getCalls).toBeLessThanOrEqual(4);
  });

  it("applies the count limit inside add and reopens to the same bounded catalog", async () => {
    const storage = new MemoryStorage();
    const settings = { historyLimit: 2, retentionDays: 0 };
    const options = {
      now: () => 1_000,
      loadRetentionSettings: async () => settings,
    };
    const repository = new BrowserHistoryRepository(storage, options);
    await repository.put(item("1", { timestamp: 1 }));
    await repository.put(item("2", { timestamp: 2 }));

    const mutation = await repository.put(item("3", { timestamp: 3 }));

    expect(mutation).toMatchObject({ revision: 3, reason: "add" });
    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["3", "2"]);
    await expect(repository.getPayload("1")).resolves.toBeNull();

    const reopened = new BrowserHistoryRepository(storage, options);
    expect(
      (await reopened.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["3", "2"]);
  });

  it("applies age and count retention after add while preserving pinned items", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 10 * day;
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      now: () => now,
      loadRetentionSettings: async () => ({
        historyLimit: 1,
        retentionDays: 7,
      }),
    });

    await repository.put(
      item("pinned-old", {
        timestamp: now - 9 * day,
        isPinned: true,
      }),
    );
    await repository.put(item("expired", { timestamp: now - 8 * day }));
    await repository.put(item("recent-older", { timestamp: now - 2 * day }));
    await repository.put(item("recent-newest", { timestamp: now - day }));

    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["pinned-old", "recent-newest"]);
    await expect(repository.getPayload("expired")).resolves.toBeNull();
    await expect(repository.getPayload("recent-older")).resolves.toBeNull();
  });

  it("prunes restored records before publishing the restore revision", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      now: () => 1_000,
      loadRetentionSettings: async () => ({
        historyLimit: 1,
        retentionDays: 0,
      }),
    });
    await repository.put(item("old", { timestamp: 1 }));
    const deleted = await repository.delete(["old"]);
    await repository.put(item("new", { timestamp: 2 }));

    const restored = await repository.restore(deleted.undoToken!);

    expect(restored.reason).toBe("restore");
    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["new"]);
    await expect(repository.getPayload("old")).resolves.toBeNull();
  });

  it("prunes controlled and native replacements before storing their payloads", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      loadRetentionSettings: async () => ({
        historyLimit: 1,
        retentionDays: 0,
      }),
    });

    const mutation = await repository.replace(
      [
        item("old", { timestamp: 1 }),
        item("new", { timestamp: 3 }),
        item("pinned", { timestamp: 2, isPinned: true }),
      ],
      "native-sync",
    );

    expect(mutation).toMatchObject({
      reason: "native-sync",
      ids: ["pinned", "new"],
    });
    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["pinned", "new"]);
    await expect(repository.getPayload("old")).resolves.toBeNull();
  });

  it("prunes an expired item immediately when it is unpinned", async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 10 * day;
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      now: () => now,
      loadRetentionSettings: async () => ({
        historyLimit: 0,
        retentionDays: 7,
      }),
    });
    await repository.put(
      item("pinned-old", {
        timestamp: now - 8 * day,
        isPinned: true,
      }),
    );

    await repository.setPinned("pinned-old", false);

    expect((await repository.getCatalogSnapshot()).entries).toEqual([]);
    await expect(repository.getPayload("pinned-old")).resolves.toBeNull();
  });

  it("prunes already-stored catalogs once per settings change and no-ops afterward", async () => {
    const settings = { historyLimit: 0, retentionDays: 0 };
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      loadRetentionSettings: async () => settings,
    });
    await repository.put(item("1", { timestamp: 1 }));
    await repository.put(item("2", { timestamp: 2 }));
    settings.historyLimit = 1;

    const mutation = await repository.prune("settings-change");

    expect(mutation).toMatchObject({
      revision: 3,
      reason: "settings-change",
      ids: ["1"],
    });
    await expect(repository.prune("settings-change")).resolves.toBeNull();
  });
  it("persists bounded link previews and removes them with deleted clips", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage);
    await repository.put(item("link", { type: "link", content: "https://example.com" }));
    await repository.saveLinkPreview("link", {
      url: "https://example.com/",
      title: "x".repeat(400),
      siteName: "y".repeat(200),
      image: `data:image/webp;base64,${"A".repeat(70_000)}`,
      icon: "data:image/webp;base64,AA==",
    });

    await expect(repository.getLinkPreview("link")).resolves.toEqual({
      url: "https://example.com/",
      title: "x".repeat(300),
      siteName: "y".repeat(120),
      icon: "data:image/webp;base64,AA==",
    });
    await repository.delete(["link"]);
    await expect(repository.getLinkPreview("link")).resolves.toBeNull();
  });

  it("evicts oldest saved previews to keep their aggregate under three MiB", async () => {
    const storage = new MemoryStorage();
    let now = 0;
    const repository = new BrowserHistoryRepository(storage, {
      now: () => now++,
    });
    const image = `data:image/webp;base64,${"A".repeat(65_400)}`;
    for (let index = 0; index < 55; index += 1) {
      const id = `link-${index}`;
      await repository.put(item(id, { type: "link", content: `https://example.com/${index}` }));
      await repository.saveLinkPreview(id, {
        url: `https://example.com/${index}`,
        image,
      });
    }

    await expect(repository.getLinkPreview("link-0")).resolves.toBeNull();
    await expect(repository.getLinkPreview("link-54")).resolves.toMatchObject({
      url: "https://example.com/54",
    });
    const records = Object.entries(storage.values)
      .filter(([key]) => key.startsWith("history:v2:preview:") && !key.endsWith(":index"))
      .map(([, value]) => new TextEncoder().encode(JSON.stringify(value)).byteLength);
    expect(records.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(
      3 * 1024 * 1024,
    );
  });

  it("clears saved previews on replace, remote deletion, and retention pruning", async () => {
    const settings = { historyLimit: 0, retentionDays: 0 };
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      loadRetentionSettings: async () => settings,
    });
    await repository.put(item("replace", { type: "link", content: "https://example.com/replace" }));
    await repository.saveLinkPreview("replace", { url: "https://example.com/replace", title: "Saved" });
    await repository.replace([]);
    await expect(repository.getLinkPreview("replace")).resolves.toBeNull();

    await repository.put(item("remote", { type: "link", content: "https://example.com/remote" }));
    await repository.saveLinkPreview("remote", { url: "https://example.com/remote", title: "Saved" });
    await repository.applyRemoteChanges({ upserts: [], deletes: ["remote"], metadata: [] });
    await expect(repository.getLinkPreview("remote")).resolves.toBeNull();

    await repository.put(item("pruned", { type: "link", content: "https://example.com/pruned" }));
    await repository.saveLinkPreview("pruned", { url: "https://example.com/pruned", title: "Saved" });
    settings.historyLimit = 0;
    settings.retentionDays = 1;
    await repository.prune("settings-change");
    await expect(repository.getLinkPreview("pruned")).resolves.toBeNull();
  });

  it("stores OCR text as searchable clip data without moving the clip", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(item("1", { type: "image", content: "data:image/png;base64,SCAN" }));
    await repository.put(item("2"));
    const before = await repository.getCatalogSnapshot();

    const mutation = await repository.setOcrText("1", "Fattura N. 42");

    expect(mutation).toMatchObject({ reason: "update-ocr", ids: ["1"] });
    const after = await repository.getCatalogSnapshot();
    expect(after.revision).toBe(before.revision + 1);
    expect(after.entries.map(({ id, timestamp }) => [id, timestamp])).toEqual(
      before.entries.map(({ id, timestamp }) => [id, timestamp]),
    );
    expect(after.entries.find(({ id }) => id === "1")).toMatchObject({ ocrText: "Fattura N. 42" });
    expect((await repository.materializeAll()).find(({ id }) => id === "1")).toMatchObject({
      ocrText: "Fattura N. 42",
      searchableText: "fattura n. 42",
    });
    await expect(repository.setOcrText("2", "testo")).rejects.toThrow();
    await expect(repository.setOcrText("1", "x".repeat(20_001))).rejects.toThrow();
  });

  it("keeps OCR text and snippet tag when the same content is captured again", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(item("1", { type: "image", content: "data:image/png;base64,SAME" }));
    await repository.setOcrText("1", "scontrino");
    await repository.put(item("2", { content: "Cordiali saluti" }));
    await repository.setSnippetTag("2", "Firma");

    await repository.put(item("8", { type: "image", content: "data:image/png;base64,SAME" }));
    await repository.put(item("9", { content: "Cordiali saluti" }));

    expect((await repository.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({ id: "2", timestamp: 9, snippetTag: "firma" }),
      expect.objectContaining({ id: "1", timestamp: 8, ocrText: "scontrino" }),
    ]);
  });

  it("keeps snippet tags unique, lowercase, and valid on every write", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(item("1"));
    await repository.put(item("2"));
    await repository.put(item("3", { type: "image", content: "data:image/png;base64,IMG" }));

    await expect(repository.setSnippetTag("1", "Firma-Mail")).resolves.toMatchObject({
      reason: "update-snippet",
      ids: ["1"],
    });
    await expect(repository.setSnippetTag("2", "FIRMA-mail")).rejects.toThrow(SNIPPET_TAG_CONFLICT_ERROR);
    for (const invalid of [" firma", "firma--mail", "firma mail", "-firma", "a".repeat(33)])
      await expect(repository.setSnippetTag("2", invalid)).rejects.toThrow("Invalid snippet tag");
    await expect(repository.setSnippetTag("3", "immagine")).rejects.toThrow("Invalid snippet tag");
    await expect(repository.getItemBySnippetTag("FIRMA-MAIL")).resolves.toMatchObject({
      id: "1",
      content: "content-1",
      snippetTag: "firma-mail",
    });

    // Captures, imports, and Undo carrying a taken tag are refused too.
    await expect(repository.put(item("4", { snippetTag: "firma-mail" }))).rejects.toThrow(
      SNIPPET_TAG_CONFLICT_ERROR,
    );
    await expect(
      repository.replace([item("5", { snippetTag: "doppio" }), item("6", { snippetTag: "doppio" })]),
    ).rejects.toThrow(SNIPPET_TAG_CONFLICT_ERROR);
    const deleted = await repository.delete(["1"]);
    await repository.setSnippetTag("2", "firma-mail");
    await expect(repository.restore(deleted.undoToken!)).rejects.toThrow(SNIPPET_TAG_CONFLICT_ERROR);

    await repository.setSnippetTag("2", null);
    await expect(repository.getItemBySnippetTag("firma-mail")).resolves.toBeNull();
    await repository.restore(deleted.undoToken!);
    await expect(repository.getItemBySnippetTag("firma-mail")).resolves.toMatchObject({ id: "1" });
  });

  it("replaces content under the new content id in the original's place and undoes it", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), { identify });
    await repository.put(item("x", { timestamp: 1, content: "oldest" }));
    await repository.put(
      item("x", {
        timestamp: 5,
        content: "bozza",
        customCategory: "Lavoro",
        sourceContext: { domain: "mail.example", pageTitle: "Posta" },
      }),
    );
    await repository.put(item("x", { timestamp: 9, content: "newest" }));
    const draft = "text:bozza";
    const final = "text:versione finale";
    await repository.setSnippetTag(draft, "firma");

    const replaced = await repository.replaceItemContent(draft, "versione finale");

    expect(replaced).toMatchObject({
      reason: "replace-content",
      ids: [draft, final],
      replacement: { from: draft, to: final },
      undoToken: expect.any(String),
    });
    const edited = (await repository.getCatalogSnapshot()).entries;
    expect(edited.map(({ id }) => id)).toEqual(["text:newest", final, "text:oldest"]);
    expect(edited[1]).toMatchObject({
      timestamp: 5,
      customCategory: "Lavoro",
      snippetTag: "firma",
      sourceContext: { domain: "mail.example", pageTitle: "Posta" },
    });
    await expect(repository.getPayload(final)).resolves.toMatchObject({ content: "versione finale" });
    await expect(repository.getPayload(draft)).resolves.toBeNull();
    await expect(repository.getItemBySnippetTag("firma")).resolves.toMatchObject({ id: final });
    expect(await repository.pendingRenames()).toEqual([{ from: draft, to: final }]);

    const undone = await repository.restore(replaced.undoToken!);

    expect(undone).toMatchObject({ reason: "restore", replacement: { from: final, to: draft } });
    expect((await repository.getCatalogSnapshot()).entries.map(({ id }) => id)).toEqual([
      "text:newest",
      draft,
      "text:oldest",
    ]);
    await expect(repository.getPayload(draft)).resolves.toMatchObject({ content: "bozza" });
    await expect(repository.getPayload(final)).resolves.toBeNull();
    await expect(repository.getItemBySnippetTag("firma")).resolves.toMatchObject({ id: draft });
    expect(await repository.pendingRenames()).toEqual([
      { from: draft, to: final },
      { from: final, to: draft },
    ]);
  });

  it("rewrites an edit the content id does not see in place and refuses content another clip holds", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), { identify });
    await repository.put(item("x", { timestamp: 1, content: "altro" }));
    await repository.put(item("x", { timestamp: 2, content: "riga" }));
    const id = "text:riga";
    const { revision } = await repository.getCatalogSnapshot();

    await expect(repository.replaceItemContent(id, "riga")).resolves.toMatchObject({ revision, ids: [] });
    await expect(repository.replaceItemContent(id, "  altro\r\n")).rejects.toThrow(
      REPLACEMENT_CONTENT_CONFLICT,
    );

    const edited = await repository.replaceItemContent(id, "riga\n");

    expect(edited).toMatchObject({ ids: [id], replacement: { from: id, to: id } });
    await expect(repository.getPayload(id)).resolves.toMatchObject({ content: "riga\n" });
    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id: current, timestamp }) => [current, timestamp]),
    ).toEqual([[id, 2], ["text:altro", 1]]);
    await repository.restore(edited.undoToken!);
    await expect(repository.getPayload(id)).resolves.toMatchObject({ content: "riga" });
  });

  it("clears only the sync edits a sync pass read, keeping an identical one recorded meanwhile", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), { identify });
    await repository.put(item("x", { timestamp: 1, content: "riga" }));
    await repository.replaceItemContent("text:riga", "riga\n");
    const pass = await repository.syncView();

    // While that pass runs: the content is captured again and edited the same way.
    await repository.put(item("x", { timestamp: 2, content: "riga" }));
    await repository.replaceItemContent("text:riga", "riga\n");
    await repository.clearSyncEdits(pass.edits);

    expect((await repository.syncView()).edits.map(({ from, to }) => [from, to])).toEqual([
      [null, "text:riga"],
      ["text:riga", "text:riga"],
    ]);
  });

  it("drops the old image's OCR text from an edited image and restores it on Undo", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), { identify });
    await repository.put(item("x", { type: "image", content: "data:image/png;base64,OLD" }));
    const original = "image:data:image/png;base64,OLD";
    await repository.setOcrText(original, "Totale 10 euro");

    const edited = await repository.replaceItemContent(original, "data:image/webp;base64,SMALL");

    const [entry] = (await repository.getCatalogSnapshot()).entries;
    expect(entry).toMatchObject({ id: edited.replacement!.to, thumbnailState: "pending" });
    expect(entry?.ocrText).toBeUndefined();
    expect((await repository.materializeAll())[0]).toMatchObject({ searchableText: "" });
    await repository.restore(edited.undoToken!);
    expect((await repository.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({ id: original, ocrText: "Totale 10 euro" }),
    ]);
  });

  it("keeps an edited clip's place among clips of the same timestamp, in the catalog and the query", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), { identify });
    for (const content of ["a", "b", "c"]) await repository.put(item("x", { timestamp: 5, content }));
    const order = async () => ({
      catalog: (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
      query: (await new HistoryQueryService(repository).query({ limit: 10 })).items.map(({ id }) => id),
    });
    expect(await order()).toEqual({ catalog: ["text:a", "text:b", "text:c"], query: ["text:a", "text:b", "text:c"] });

    // "text:z" would sort last by id; it inherits the original's position.
    const first = await repository.replaceItemContent("text:b", "z");
    const second = await repository.replaceItemContent("text:z", "0");

    expect(await order()).toEqual({ catalog: ["text:a", "text:0", "text:c"], query: ["text:a", "text:0", "text:c"] });
    expect((await repository.getCatalogSnapshot()).entries[1]).toMatchObject({ positionId: "text:b", timestamp: 5 });

    await repository.restore(second.undoToken!);
    expect(await order()).toEqual({ catalog: ["text:a", "text:z", "text:c"], query: ["text:a", "text:z", "text:c"] });
    await repository.restore(first.undoToken!);
    expect(await order()).toEqual({ catalog: ["text:a", "text:b", "text:c"], query: ["text:a", "text:b", "text:c"] });
    expect((await repository.getCatalogSnapshot()).entries[1]?.positionId).toBeUndefined();
  });

  it("rejects whitespace-only edits and drops inherited position on recapture", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), { identify });
    await repository.put(item("x", { content: "original", timestamp: 5 }));
    const before = await repository.getCatalogSnapshot();
    await expect(repository.replaceItemContent("text:original", " \r\n\t ")).rejects.toThrow("Invalid clip content");
    expect(await repository.getCatalogSnapshot()).toEqual(before);
    await repository.replaceItemContent("text:original", "edited");
    await repository.put(item("x", { content: "edited", timestamp: 6 }));
    expect((await repository.getCatalogSnapshot()).entries[0]?.positionId).toBeUndefined();
  });

  it("applies remote OCR and snippet metadata, the merged tag winning over a local holder", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage());
    await repository.put(item("1", { type: "image", content: "data:image/png;base64,IMG" }));
    await repository.put(item("2"));
    await repository.setSnippetTag("2", "firma");
    await repository.put(item("3"));

    await repository.applyRemoteChanges({
      upserts: [],
      deletes: [],
      metadata: [
        { id: "1", isPinned: false, ocrText: "testo remoto" },
        { id: "3", isPinned: false, snippetTag: "firma" },
      ],
    });

    const entries = (await repository.getCatalogSnapshot()).entries;
    expect(entries.find(({ id }) => id === "1")).toMatchObject({ ocrText: "testo remoto" });
    expect(entries.find(({ id }) => id === "2")?.snippetTag).toBeUndefined();
    await expect(repository.getItemBySnippetTag("firma")).resolves.toMatchObject({ id: "3" });
  });
});
