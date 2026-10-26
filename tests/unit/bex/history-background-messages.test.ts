import { describe, expect, it, vi } from "vitest";
import { createHistoryMessageHandler } from "../../../src-bex/history-background-messages";
import { BrowserHistoryRepository } from "../../../src-bex/browser-history-repository";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import type {
  HistoryPage,
  HistoryPayloadResponse,
  HistoryQuery,
  HistoryThumbnailResponse,
} from "../../../src/shared/history-query";
import type {
  HistoryCatalogSnapshot,
  HistoryMutation,
} from "../../../src/shared/history-repository";
import type { ClipboardItem } from "../../../src/shared/types";

type HistoryHandlerDependencies = Parameters<typeof createHistoryMessageHandler>[0];

class MemoryStorage {
  readonly values: Record<string, unknown> = {};
  failRemove = false;
  removeCalls = 0;

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    if (keys === null) return structuredClone(this.values);
    const requested = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(
      requested
        .filter((key) => key in this.values)
        .map((key) => [key, structuredClone(this.values[key])]),
    );
  }

  async set(values: Record<string, unknown>): Promise<void> {
    Object.assign(this.values, structuredClone(values));
  }

  async remove(keys: string | string[]): Promise<void> {
    this.removeCalls += 1;
    if (this.failRemove) throw new Error("cleanup failure");
    for (const key of Array.isArray(keys) ? keys : [keys])
      delete this.values[key];
  }
}

function textItem(id: string, timestamp: number): ClipboardItem {
  return {
    id,
    timestamp,
    type: "text",
    content: `content-${id}`,
    isPinned: false,
    source: "extension",
  };
}

function setupRealRepository(repository: BrowserHistoryRepository) {
  const queryService: HistoryHandlerDependencies["queryService"] = {
    getPayload: vi.fn(
      async (_id: string): Promise<HistoryPayloadResponse> => ({ success: true }),
    ),
    invalidate: vi.fn((_revision?: number): void => undefined),
  };
  const scheduler: HistoryHandlerDependencies["scheduler"] = {
    schedule: vi.fn(
      async (_request: Partial<HistoryQuery>): Promise<HistoryPage> => ({
        success: true,
        items: [],
        revision: 1,
        token: 0,
        hasMore: false,
        reset: false,
        facets: { tabCounts: {}, languages: [], apps: [], formats: [] },
      }),
    ),
  };
  const thumbnailService: HistoryHandlerDependencies["thumbnailService"] = {
    getOrCreate: vi.fn(
      async (id: string): Promise<HistoryThumbnailResponse> => ({
        success: true,
        id,
        state: "missing",
      }),
    ),
  };
  const onMutation: HistoryHandlerDependencies["onMutation"] = vi.fn(
    (_mutation: HistoryMutation): void => undefined,
  );
  return {
    handler: createHistoryMessageHandler({
      repository,
      queryService,
      scheduler,
      thumbnailService,
      onMutation,
    }),
    queryService,
    onMutation,
  };
}

function setup() {
  const mutation: HistoryMutation = {
    revision: 2,
    reason: "delete",
    ids: ["image"],
    undoToken: "opaque",
    expiresAt: 7_000,
  };
  const repository: HistoryHandlerDependencies["repository"] = {
    put: vi.fn(
      async (item: ClipboardItem): Promise<HistoryMutation> => ({
        revision: 2,
        reason: "add",
        ids: [item.id],
      }),
    ),
    delete: vi.fn(
      async (_ids: string[]): Promise<HistoryMutation> => mutation,
    ),
    restore: vi.fn(
      async (_token: string): Promise<HistoryMutation> => ({
        revision: 3,
        reason: "restore",
        ids: ["image"],
      }),
    ),
    setPinned: vi.fn(
      async (_id: string, _pinned: boolean): Promise<HistoryMutation> => ({
        revision: 3,
        reason: "pin",
        ids: ["image"],
      }),
    ),
    updateLanguage: vi.fn(
      async (_id: string, _language: string): Promise<HistoryMutation> => ({
        revision: 3,
        reason: "update-language",
        ids: ["image"],
      }),
    ),
    setOcrText: vi.fn(
      async (id: string, _text: string): Promise<HistoryMutation> => ({
        revision: 4,
        reason: "update-ocr",
        ids: [id],
      }),
    ),
    replaceItemContent: vi.fn(
      async (id: string, _content: string): Promise<HistoryMutation> => ({
        revision: 4,
        reason: "replace-content",
        ids: [id, "replacement"],
        replacement: { from: id, to: "replacement" },
        undoToken: "undo-replace",
        expiresAt: 9_000,
      }),
    ),
    setSnippetTag: vi.fn(
      async (id: string, _tag: string | null): Promise<HistoryMutation> => ({
        revision: 4,
        reason: "update-snippet",
        ids: [id],
      }),
    ),
    getItemBySnippetTag: vi.fn(
      async (_tag: string): Promise<ClipboardItem | null> => ({
        ...textItem("tagged", 1),
        snippetTag: "sig",
      }),
    ),
    replace: vi.fn(
      async (_items: ClipboardItem[]): Promise<HistoryMutation> => ({
        revision: 3,
        reason: "replace",
        ids: ["image"],
      }),
    ),
    getCatalogSnapshot: vi.fn(
      async (): Promise<HistoryCatalogSnapshot> => ({
        schemaVersion: 2,
        revision: 3,
        mediaRevision: 0,
        entries: [
          {
            id: "image",
            timestamp: 1,
            type: "image",
            isPinned: false,
            source: "extension",
            preview: "",
            hasPayload: true,
            thumbnailState: "ready",
          },
        ],
      }),
    ),
  };
  const queryService: HistoryHandlerDependencies["queryService"] = {
    getPayload: vi.fn(
      async (_id: string): Promise<HistoryPayloadResponse> => ({
        success: true,
        payload: {
          id: "image",
          type: "image",
          content: "data:image/png;base64,ORIGINAL_SECRET",
        },
      }),
    ),
    invalidate: vi.fn((_revision?: number): void => undefined),
  };
  const scheduler: HistoryHandlerDependencies["scheduler"] = {
    schedule: vi.fn(
      async (_request: Partial<HistoryQuery>): Promise<HistoryPage> => ({
        success: true,
        items: [],
        revision: 1,
        token: 4,
        hasMore: false,
        reset: false,
        facets: { tabCounts: { all: 1 }, languages: [], apps: [], formats: [] },
      }),
    ),
  };
  const thumbnailService: HistoryHandlerDependencies["thumbnailService"] = {
    getOrCreate: vi.fn(
      async (id: string): Promise<HistoryThumbnailResponse> => ({
        success: true,
        id,
        state: "ready",
        thumbnail: {
          id,
          dataUrl: "data:image/webp;base64,THUMB",
          width: 10,
          height: 10,
          format: "image/webp",
          byteLength: 4,
          mediaRevision: 0,
        },
      }),
    ),
  };
  const onMutation: HistoryHandlerDependencies["onMutation"] = vi.fn(
    (_mutation: HistoryMutation): void => undefined,
  );
  return {
    handler: createHistoryMessageHandler({
      repository,
      queryService,
      scheduler,
      thumbnailService,
      onMutation,
    }),
    repository,
    queryService,
    scheduler,
    onMutation,
  };
}


describe("history background message boundary", () => {
  it("adds derived raster bytes through the normal capture path without replacing the original", async () => {
    const { handler, repository, onMutation } = setup();
    const result = await handler({ type: CLIPBOARD_MESSAGES.addDerivedImage, data: { dataUrl: "data:image/jpeg;base64,YQ==" } });
    expect(result).toMatchObject({ success: true, mutation: { reason: "add" } });
    expect(repository.put).toHaveBeenCalledWith(expect.objectContaining({ type: "image", content: "data:image/jpeg;base64,YQ==", isPinned: false, source: "extension" }));
    expect(repository.replaceItemContent).not.toHaveBeenCalled();
    expect(onMutation).toHaveBeenCalledOnce();
  });
  it("rejects hostile derived-image requests before storage", async () => {
    const { handler, repository } = setup();
    for (const data of [{ dataUrl: "data:image/svg+xml;base64,YQ==" }, { dataUrl: "data:image/png;base64,YQ==", id: "original" }, { dataUrl: "https://example.com/image.png" }]) {
      expect(await handler({ type: CLIPBOARD_MESSAGES.addDerivedImage, data })).toMatchObject({ success: false, error: "INVALID_REQUEST" });
    }
    expect(repository.put).not.toHaveBeenCalled();
  });
  it("passes bounded app and format filters and drops hostile filter values", async () => {
    const { handler, scheduler } = setup();
    await handler({ type: CLIPBOARD_MESSAGES.queryHistory, data: { filters: { app: "/apps/editor", format: "png" } } });
    expect(scheduler.schedule).toHaveBeenLastCalledWith(expect.objectContaining({
      filters: expect.objectContaining({ app: "/apps/editor", format: "png" }),
    }));
    await handler({ type: CLIPBOARD_MESSAGES.queryHistory, data: { filters: { app: "x\0exe", format: "x".repeat(33) } } });
    expect(scheduler.schedule).toHaveBeenLastCalledWith(expect.objectContaining({
      filters: expect.objectContaining({ app: "", format: "" }),
    }));
  });
  it("returns bounded summaries without original image payloads", async () => {
    const { handler } = setup();
    const response = await handler({
      type: CLIPBOARD_MESSAGES.queryHistory,
      data: { token: 4 },
    });

    expect(response).toMatchObject({ success: true });
    expect(JSON.stringify(response)).not.toContain("ORIGINAL_SECRET");
  });

  it("returns originals only through the explicit payload message", async () => {
    const { handler, queryService } = setup();

    const response = await handler({
      type: CLIPBOARD_MESSAGES.getHistoryPayload,
      data: { id: "image" },
    });

    expect(queryService.getPayload).toHaveBeenCalledWith("image");
    expect(JSON.stringify(response)).toContain("ORIGINAL_SECRET");
  });

  it("returns a persisted thumbnail without returning the original", async () => {
    const { handler } = setup();

    const response = await handler({
      type: CLIPBOARD_MESSAGES.getHistoryThumbnail,
      data: { id: "image" },
    });

    expect(JSON.stringify(response)).toContain("THUMB");
    expect(JSON.stringify(response)).not.toContain("ORIGINAL_SECRET");
  });

  it("returns opaque delete undo metadata and invalidates once", async () => {
    const { handler, onMutation, queryService } = setup();

    const response = await handler({
      type: CLIPBOARD_MESSAGES.delete,
      data: { ids: ["image"] },
    });

    expect(response).toMatchObject({
      success: true,
      mutation: { undoToken: "opaque", expiresAt: 7_000 },
    });
    expect(JSON.stringify(response)).not.toContain("content");
    expect(queryService.invalidate).toHaveBeenCalledWith(2);
    expect(onMutation).toHaveBeenCalledTimes(1);
  });

  it("passes sanitized page hints and tab metadata to the post-commit capture", async () => {
    const link: ClipboardItem = {
      id: "link-1",
      timestamp: 2,
      type: "link",
      content: "https://example.com/story",
      isPinned: false,
      source: "extension",
    };
    let committed = false;
    let callbackSawCommitted = false;
    const repository = {
      put: vi.fn(async () => {
        committed = true;
        return { revision: 1, reason: "add" as const, ids: [link.id] };
      }),
    } as unknown as Parameters<typeof createHistoryMessageHandler>[0]["repository"];
    const onLinkCaptured = vi.fn(() => {
      callbackSawCommitted = committed;
      throw new Error("preview failure must not affect the committed add");
    });
    const handler = createHistoryMessageHandler({
      repository,
      queryService: {
        getPayload: vi.fn(),
        invalidate: vi.fn(),
      } as unknown as Parameters<typeof createHistoryMessageHandler>[0]["queryService"],
      scheduler: { schedule: vi.fn() } as unknown as Parameters<
        typeof createHistoryMessageHandler
      >[0]["scheduler"],
      thumbnailService: { getOrCreate: vi.fn() } as unknown as Parameters<
        typeof createHistoryMessageHandler
      >[0]["thumbnailService"],
      onLinkCaptured,
    });
    const pageHints = {
      pageUrl: "https://example.com/story",
      canonicalUrl: "https://example.com/story",
      title: "DOM title",
      siteName: "Example News",
      imageUrl: "https://cdn.example.com/hero.png",
      iconUrl: "https://example.com/favicon.png",
    };
    const sender = {
      tab: {
        url: "https://example.com/story",
        title: "Tab title",
        favIconUrl: "https://example.com/tab-icon.png",
        incognito: false,
      },
    };

    const response = await handler(
      {
        type: CLIPBOARD_MESSAGES.add,
        data: { item: link, pageHints },
      },
      sender,
    );
    expect(onLinkCaptured).toHaveBeenCalledOnce();

    expect(response).toMatchObject({
      success: true,
      mutation: { reason: "add", ids: ["link-1"] },
    });
    expect(callbackSawCommitted).toBe(true);
    expect(onLinkCaptured).toHaveBeenCalledWith("link-1", {
      ...pageHints,
      tabUrl: sender.tab.url,
      tabTitle: sender.tab.title,
      tabFavIconUrl: sender.tab.favIconUrl,
      incognito: false,
    });

    onLinkCaptured.mockClear();
    const incognitoResponse = await handler(
      {
        type: CLIPBOARD_MESSAGES.add,
        data: { item: { ...link, id: "incognito-link" }, pageHints },
      },
      { tab: { ...sender.tab, incognito: true } },
    );
    expect(incognitoResponse).toMatchObject({ success: true });
    expect(onLinkCaptured).not.toHaveBeenCalled();
  });

  it("publishes one add revision only after the repository catalog is pruned", async () => {
    const repository = new BrowserHistoryRepository(new MemoryStorage(), {
      loadRetentionSettings: async () => ({
        historyLimit: 1,
        retentionDays: 0,
      }),
    });
    await repository.put(textItem("old", 1));
    const invalidations: Array<{ revision: number; ids: string[] }> = [];
    const queryService = {
      query: vi.fn(),
      getPayload: vi.fn(),
      invalidate: vi.fn(),
    };
    const handler = createHistoryMessageHandler({
      repository,
      queryService,
      scheduler: { schedule: vi.fn() },
      thumbnailService: { getOrCreate: vi.fn() },
      onMutation: async (mutation) => {
        invalidations.push({
          revision: mutation.revision,
          ids: (await repository.getCatalogSnapshot()).entries.map(
            ({ id }) => id,
          ),
        });
      },
    });

    const response = await handler({
      type: CLIPBOARD_MESSAGES.add,
      data: textItem("new", 2),
    });

    expect(response).toMatchObject({
      success: true,
      revision: 2,
      mutation: { revision: 2, reason: "add" },
    });
    expect(queryService.invalidate).toHaveBeenCalledTimes(1);
    expect(queryService.invalidate).toHaveBeenCalledWith(2);
    expect(invalidations).toEqual([{ revision: 2, ids: ["new"] }]);
  });

  it("returns a committed add and invalidates once when payload cleanup fails", async () => {
    const storage = new MemoryStorage();
    const settings = { historyLimit: 0, retentionDays: 0 };
    const repository = new BrowserHistoryRepository(storage, {
      loadRetentionSettings: async () => settings,
    });
    await repository.put(textItem("old", 1));
    settings.historyLimit = 1;
    storage.failRemove = true;
    const { handler, queryService, onMutation } =
      setupRealRepository(repository);

    const response = await handler({
      type: CLIPBOARD_MESSAGES.add,
      data: textItem("new", 2),
    });

    expect(response).toMatchObject({
      success: true,
      mutation: { reason: "add", ids: ["new"] },
    });
    expect(queryService.invalidate).toHaveBeenCalledTimes(1);
    expect(onMutation).toHaveBeenCalledTimes(1);
    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["new"]);
    await expect(repository.getPayload("old")).resolves.toMatchObject({
      id: "old",
    });

    storage.failRemove = false;
    const reopened = new BrowserHistoryRepository(storage, {
      loadRetentionSettings: async () => settings,
    });
    await expect(reopened.getPayload("old")).resolves.toBeNull();
  });

  it("returns a committed delete and invalidates once when payload cleanup fails", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage);
    await repository.put(textItem("deleted", 1));
    storage.failRemove = true;
    const { handler, queryService, onMutation } =
      setupRealRepository(repository);

    const response = await handler({
      type: CLIPBOARD_MESSAGES.delete,
      data: { ids: ["deleted"] },
    });

    expect(response).toMatchObject({
      success: true,
      mutation: { reason: "delete", ids: ["deleted"] },
    });
    expect(queryService.invalidate).toHaveBeenCalledTimes(1);
    expect(onMutation).toHaveBeenCalledTimes(1);
    expect((await repository.getCatalogSnapshot()).entries).toEqual([]);
    await expect(repository.getPayload("deleted")).resolves.toMatchObject({
      id: "deleted",
    });

    storage.failRemove = false;
    const reopened = new BrowserHistoryRepository(storage);
    await expect(reopened.getPayload("deleted")).resolves.toBeNull();
  });

  it("returns a committed restore and invalidates once when tombstone cleanup fails", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserHistoryRepository(storage);
    await repository.put(textItem("restored", 1));
    const deleted = await repository.delete(["restored"]);
    storage.failRemove = true;
    const { handler, queryService, onMutation } =
      setupRealRepository(repository);

    const response = await handler({
      type: CLIPBOARD_MESSAGES.restore,
      data: { token: deleted.undoToken },
    });

    expect(response).toMatchObject({
      success: true,
      mutation: { reason: "restore", ids: ["restored"] },
    });
    expect(queryService.invalidate).toHaveBeenCalledTimes(1);
    expect(onMutation).toHaveBeenCalledTimes(1);
    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["restored"]);

    storage.failRemove = false;
    const reopened = new BrowserHistoryRepository(storage);
    await expect(reopened.getPayload("restored")).resolves.toMatchObject({
      id: "restored",
    });
  });

  it("commits OCR text, content replacement and snippet tags through the repository", async () => {
    const { handler, repository, queryService, onMutation } = setup();

    await expect(
      handler({ type: CLIPBOARD_MESSAGES.setOcrText, data: { id: "image", text: "Fattura 42" } }),
    ).resolves.toMatchObject({ success: true, mutation: { reason: "update-ocr" } });
    await expect(
      handler({ type: CLIPBOARD_MESSAGES.replaceItemContent, data: { id: "image", content: "nuovo" } }),
    ).resolves.toMatchObject({
      success: true,
      mutation: { replacement: { from: "image", to: "replacement" }, undoToken: "undo-replace" },
    });
    await handler({ type: CLIPBOARD_MESSAGES.setSnippetTag, data: { id: "image", tag: "Firma-Mail" } });
    await handler({ type: CLIPBOARD_MESSAGES.setSnippetTag, data: { id: "image", tag: null } });

    expect(repository.setOcrText).toHaveBeenCalledWith("image", "Fattura 42");
    expect(repository.replaceItemContent).toHaveBeenCalledWith("image", "nuovo");
    expect(repository.setSnippetTag).toHaveBeenNthCalledWith(1, "image", "firma-mail");
    expect(repository.setSnippetTag).toHaveBeenNthCalledWith(2, "image", null);
    expect(queryService.invalidate).toHaveBeenCalledTimes(4);
    expect(onMutation).toHaveBeenCalledTimes(4);
  });

  it.each([
    [CLIPBOARD_MESSAGES.setOcrText, { id: "image", text: "x".repeat(20_001) }],
    [CLIPBOARD_MESSAGES.setOcrText, { id: "", text: "ok" }],
    [CLIPBOARD_MESSAGES.setOcrText, { id: "image", text: 42 }],
    [CLIPBOARD_MESSAGES.replaceItemContent, { id: "image", content: "   " }],
    [CLIPBOARD_MESSAGES.replaceItemContent, { id: "i".repeat(513), content: "ok" }],
    [CLIPBOARD_MESSAGES.setSnippetTag, { id: "image", tag: " sig" }],
    [CLIPBOARD_MESSAGES.setSnippetTag, { id: "image", tag: "a--b" }],
    [CLIPBOARD_MESSAGES.setSnippetTag, { id: "image", tag: "a".repeat(33) }],
    [CLIPBOARD_MESSAGES.setSnippetTag, { id: "image" }],
    [CLIPBOARD_MESSAGES.getItemBySnippetTag, { tag: "::sig" }],
  ])("rejects hostile %s input before reaching the repository", async (type, data) => {
    const { handler, repository } = setup();

    await expect(handler({ type, data })).resolves.toEqual({
      success: false,
      error: "INVALID_REQUEST",
    });
    expect(repository.setOcrText).not.toHaveBeenCalled();
    expect(repository.replaceItemContent).not.toHaveBeenCalled();
    expect(repository.setSnippetTag).not.toHaveBeenCalled();
    expect(repository.getItemBySnippetTag).not.toHaveBeenCalled();
  });

  it("reports a taken snippet tag as the stable conflict error without invalidating", async () => {
    const { handler, repository, queryService, onMutation } = setup();
    vi.mocked(repository.setSnippetTag).mockRejectedValueOnce(new Error("SNIPPET_TAG_CONFLICT"));

    await expect(
      handler({ type: CLIPBOARD_MESSAGES.setSnippetTag, data: { id: "image", tag: "sig" } }),
    ).resolves.toEqual({ success: false, error: "SNIPPET_TAG_CONFLICT" });
    expect(queryService.invalidate).not.toHaveBeenCalled();
    expect(onMutation).not.toHaveBeenCalled();
  });

  it("reports an Undo whose snippet tag was taken meanwhile as the conflict", async () => {
    const { handler, repository, onMutation } = setup();
    vi.mocked(repository.restore).mockRejectedValueOnce(new Error("SNIPPET_TAG_CONFLICT"));

    await expect(
      handler({ type: CLIPBOARD_MESSAGES.restore, data: { token: "opaque" } }),
    ).resolves.toEqual({ success: false, error: "SNIPPET_TAG_CONFLICT" });
    expect(onMutation).not.toHaveBeenCalled();
  });

  it("looks snippets up by their lowercased tag", async () => {
    const { handler, repository } = setup();

    await expect(
      handler({ type: CLIPBOARD_MESSAGES.getItemBySnippetTag, data: { tag: "SIG" } }),
    ).resolves.toMatchObject({ success: true, item: { id: "tagged", snippetTag: "sig" } });
    expect(repository.getItemBySnippetTag).toHaveBeenCalledWith("sig");
  });
});
