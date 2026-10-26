import { describe, expect, it, vi } from "vitest";
import {
  createBrowserLinkPreviewService,
  type BrowserLinkPreviewResponse,
  type LinkPreviewSessionStorage,
} from "../../../src-bex/link-preview-service";
import {
  matchLinkCaptureToPage,
  type LinkPagePreviewContext,
  type LinkPreview,
} from "../../../src/shared/link-preview";

const URL = "https://example.com/story";
const page = '<meta property="og:title" content="An example story">';

function response(
  body: string,
  contentType = "text/html; charset=utf-8",
): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": contentType },
  });
}

function pngHeader(width = 320, height = 200): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  new DataView(bytes.buffer).setUint32(16, width, false);
  new DataView(bytes.buffer).setUint32(20, height, false);
  return bytes;
}

function imageResponse(width = 320, height = 200): Response {
  return new Response(new Blob([pngHeader(width, height) as BlobPart]), {
    status: 200,
    headers: { "content-type": "image/png" },
  });
}

function dependencies(options: {
  enabled?: boolean;
  type?: string;
  content?: string;
  fetch?: Parameters<typeof createBrowserLinkPreviewService>[0]["fetch"];
  storage?: LinkPreviewSessionStorage;
  encodeImage?: Parameters<typeof createBrowserLinkPreviewService>[0]["encodeImage"];
  getPayload?: (id: string) => Promise<{ id: string; type: string; content: string } | null>;
  loadSettings?: () => Promise<{ linkPreviews: boolean }>;
  now?: () => number;
  savedPreview?: LinkPreview | null;
} = {}) {
  const fetcher = vi.fn(
    async (
      input: string,
      init: RequestInit,
    ): Promise<BrowserLinkPreviewResponse> => {
      if (options.fetch) return options.fetch(input, init);
      return String(input) === URL
        ? response(page)
        : new Response("", { status: 404, headers: { "content-type": "image/png" } });
    },
  );
  const repository = {
    getPayload: vi.fn(
      options.getPayload ??
        (async () => ({
          id: "clip-1",
          type: options.type ?? "link",
          content: options.content ?? URL,
        })),
    ),
    getLinkPreview: vi.fn(async () => options.savedPreview ?? null),
    saveLinkPreview: vi.fn(async () => undefined),
  };
  const loadSettings = vi.fn(
    options.loadSettings ??
      (async () => ({ linkPreviews: options.enabled ?? true })),
  );
  const service = createBrowserLinkPreviewService({
    repository,
    loadSettings,
    fetch: fetcher,
    ...(options.storage ? { storage: options.storage } : {}),
    ...(options.encodeImage ? { encodeImage: options.encodeImage } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { service, repository, loadSettings, fetcher };
}

function sessionStorage(): LinkPreviewSessionStorage & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    get: vi.fn(async (key) => ({ [key]: values.get(key) })),
    set: vi.fn(async (records) => {
      for (const [key, value] of Object.entries(records)) values.set(key, value);
    }),
    remove: vi.fn(async (keys) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) values.delete(key);
    }),
    getAll: vi.fn(async () => Object.fromEntries(values)),
  };
}

describe("browser link preview service", () => {
  it("does not fetch while disabled or for non-link and ineligible clips", async () => {
    const disabled = dependencies({ enabled: false });
    await expect(disabled.service.getPreview("clip-1")).resolves.toBeNull();
    expect(disabled.fetcher).not.toHaveBeenCalled();

    const nonLink = dependencies({ type: "text" });
    await expect(nonLink.service.getPreview("clip-1")).resolves.toBeNull();
    expect(nonLink.fetcher).not.toHaveBeenCalled();

    const privateLink = dependencies({ content: "http://127.0.0.1:3000/private" });
    await expect(privateLink.service.getPreview("clip-1")).resolves.toBeNull();
    expect(privateLink.fetcher).not.toHaveBeenCalled();
  });

  it("returns saved previews regardless of the network setting", async () => {
    const savedPreview: LinkPreview = { url: URL, title: "Saved locally" };
    const { service, repository, loadSettings, fetcher } = dependencies({
      enabled: false,
      savedPreview,
    });

    await expect(service.getPreview("clip-1")).resolves.toEqual(savedPreview);

    expect(repository.getLinkPreview).toHaveBeenCalledWith("clip-1");
    expect(loadSettings).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("captures only matched page assets with network previews disabled", async () => {
    const imageUrl = "https://cdn.example.com/hero.png";
    const iconData = `data:image/png;base64,${btoa(String.fromCharCode(...pngHeader(32, 32)))}`;
    const context: LinkPagePreviewContext = {
      pageUrl: URL,
      title: "Copied page title",
      siteName: "Example News",
      imageUrl,
      tabFavIconUrl: iconData,
    };
    expect(matchLinkCaptureToPage(URL, context)).toMatchObject({
      match: "page",
      iconDataUrl: iconData,
    });
    const fetcher = vi.fn(async () => imageResponse());
    const encodeImage = vi.fn(async (
      _bytes: Uint8Array,
      maxWidth: number,
      maxHeight: number,
    ) => ({
      dataUrl: "data:image/webp;base64,AA==",
      width: Math.min(32, maxWidth),
      height: Math.min(32, maxHeight),
    }));
    const { service, repository, loadSettings } = dependencies({
      enabled: false,
      fetch: fetcher,
      encodeImage,
    });

    const preview = await service.capturePagePreview("clip-1", context);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(encodeImage).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      64,
      64,
      8 * 1024,
    );
    expect(preview).toEqual({
      url: URL,
      title: "Copied page title",
      siteName: "Example News",
      image: "data:image/webp;base64,AA==",
      icon: "data:image/webp;base64,AA==",
    });

    expect(fetcher).toHaveBeenCalledWith(
      imageUrl,
      expect.objectContaining({ redirect: "error", credentials: "omit" }),
    );
    expect(repository.saveLinkPreview).toHaveBeenCalledWith(
      "clip-1",
      expect.objectContaining({ url: URL, title: "Copied page title" }),
    );
    expect(loadSettings).not.toHaveBeenCalled();
  });
  it("captures matching page metadata while disabled without fetching the copied page", async () => {
    const context: LinkPagePreviewContext = {
      pageUrl: URL,
      tabUrl: URL,
      title: "Copied page title",
      siteName: "Example News",
    };
    const { service, repository, fetcher, loadSettings } = dependencies({
      enabled: false,
    });

    await service.captureOnLinkCaptured("clip-1", context);

    expect(repository.saveLinkPreview).toHaveBeenCalledWith(
      "clip-1",
      { url: URL, title: "Copied page title", siteName: "Example News" },
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(loadSettings).not.toHaveBeenCalled();
  });
  it("keeps page-context capture alive when network preview caching is cleared", async () => {
    let resolvePendingImage!: (image: Response) => void;
    const pendingImage = new Promise<Response>((resolve) => {
      resolvePendingImage = resolve;
    });
    const signals: AbortSignal[] = [];
    const fetcher = vi.fn(async (_input: string, init: RequestInit) => {
      if (init.signal) signals.push(init.signal);
      return pendingImage;
    });
    const { service, repository } = dependencies({
      enabled: false,
      fetch: fetcher,
      encodeImage: async () => ({
        dataUrl: "data:image/webp;base64,AA==",
        width: 32,
        height: 32,
      }),
    });

    const capture = service.captureOnLinkCaptured("clip-1", {
      pageUrl: URL,
      tabUrl: URL,
      title: "Copied page title",
      imageUrl: "https://cdn.example.com/hero.png",
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());

    service.clearCache();
    expect(signals[0]?.aborted).toBe(false);
    resolvePendingImage(imageResponse(32, 32));

    await expect(capture).resolves.toMatchObject({
      url: URL,
      title: "Copied page title",
      image: "data:image/webp;base64,AA==",
    });
    expect(repository.saveLinkPreview).toHaveBeenCalledWith(
      "clip-1",
      expect.objectContaining({ title: "Copied page title" }),
    );
  });

  it("answers a read issued during the copy-time capture with the captured preview", async () => {
    const pendingImage = Promise.withResolvers<Response>();
    const fetcher = vi.fn(async () => pendingImage.promise);
    const { service } = dependencies({
      enabled: false,
      fetch: fetcher,
      encodeImage: async () => ({
        dataUrl: "data:image/webp;base64,AA==",
        width: 32,
        height: 32,
      }),
    });

    void service.captureOnLinkCaptured("clip-1", {
      pageUrl: URL,
      tabUrl: URL,
      title: "Copied page title",
      imageUrl: "https://cdn.example.com/hero.png",
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    // The Tooltip opened right after the copy: nothing is saved yet.
    const read = service.getPreview("clip-1");
    pendingImage.resolve(imageResponse(32, 32));

    await expect(read).resolves.toMatchObject({
      title: "Copied page title",
      image: "data:image/webp;base64,AA==",
    });
  });

  it("captures only the favicon for a host-only match while previews are disabled", async () => {
    const faviconUrl = "https://example.com/favicon.png";
    const imageUrl = "https://cdn.example.com/hero.png";
    const encodedIcon = "data:image/webp;base64,AA==";
    const fetcher = vi.fn(async (input: string) => {
      if (input === faviconUrl) return imageResponse(32, 32);
      throw new Error(`Unexpected preview request: ${input}`);
    });
    const encodeImage = vi.fn(async () => ({
      dataUrl: encodedIcon,
      width: 32,
      height: 32,
    }));
    const { service, repository } = dependencies({
      enabled: false,
      fetch: fetcher,
      encodeImage,
    });

    await service.captureOnLinkCaptured("clip-1", {
      pageUrl: "https://example.com/current-page",
      tabUrl: "https://example.com/current-page",
      title: "Different page title",
      siteName: "Different page site",
      imageUrl,
      tabFavIconUrl: faviconUrl,
    });

    expect(repository.saveLinkPreview).toHaveBeenCalledWith("clip-1", {
      url: URL,
      icon: encodedIcon,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(faviconUrl, expect.any(Object));
    expect(fetcher).not.toHaveBeenCalledWith(URL, expect.any(Object));
    expect(fetcher).not.toHaveBeenCalledWith(imageUrl, expect.any(Object));
  });
  it("prefetches host-only matches when previews are enabled", async () => {
    const faviconUrl = "https://example.com/favicon.png";
    const fetcher = vi.fn(async (input: string) => {
      if (input === faviconUrl) return imageResponse(32, 32);
      if (input === URL) return response(page);
      return new Response("", {
        status: 404,
        headers: { "content-type": "image/png" },
      });
    });
    const { service, repository } = dependencies({
      fetch: fetcher,
      encodeImage: async () => ({
        dataUrl: "data:image/webp;base64,AA==",
        width: 32,
        height: 32,
      }),
    });

    await service.captureOnLinkCaptured("clip-1", {
      pageUrl: "https://example.com/current-page",
      tabUrl: "https://example.com/current-page",
      tabFavIconUrl: faviconUrl,
    });

    expect(fetcher.mock.calls.filter(([input]) => input === URL))
      .toHaveLength(1);
    expect(repository.saveLinkPreview).toHaveBeenCalledWith(
      "clip-1",
      expect.objectContaining({
        url: URL,
        title: "An example story",
        icon: "data:image/webp;base64,AA==",
      }),
    );
  });


  it("uses setting-gated network prefetch only when page context does not match", async () => {
    const disabled = dependencies({ enabled: false });
    await disabled.service.captureOnLinkCaptured("clip-1", {
      pageUrl: "https://different.example/page",
      tabUrl: "https://different.example/page",
    });
    expect(disabled.fetcher).not.toHaveBeenCalled();

    const enabled = dependencies();
    await expect(
      enabled.service.captureOnLinkCaptured("clip-1", {
        pageUrl: "https://different.example/page",
        tabUrl: "https://different.example/page",
      }),
    ).resolves.toMatchObject({ url: URL, title: "An example story" });
    expect(enabled.fetcher.mock.calls.filter(([input]) => input === URL))
      .toHaveLength(1);
    expect(enabled.fetcher).toHaveBeenCalledWith(URL, expect.any(Object));
  });

  it("skips incognito link captures before repository or network access", async () => {
    const { service, repository, fetcher, loadSettings } = dependencies();

    await expect(
      service.captureOnLinkCaptured("clip-1", {
        tabUrl: URL,
        incognito: true,
      }),
    ).resolves.toBeNull();

    expect(repository.getPayload).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(loadSettings).not.toHaveBeenCalled();
  });

  it("does not network-prefetch when an exact page match has no metadata", async () => {
    const fetcher = vi.fn(async () => new Response("", { status: 404 }));
    const { service } = dependencies({ fetch: fetcher });

    await service.captureOnLinkCaptured("clip-1", {
      pageUrl: URL,
      tabUrl: URL,
    });

    expect(fetcher).not.toHaveBeenCalled();
  });


  it("fetches only enabled public links and returns normalized page metadata", async () => {
    const { service, fetcher, repository } = dependencies();
    await expect(service.getPreview("clip-1")).resolves.toEqual({
      url: URL,
      title: "An example story",
    });
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      URL,
      expect.objectContaining({
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        headers: { Accept: "text/html" },
      }),
    );
    expect(repository.saveLinkPreview).toHaveBeenCalledWith("clip-1", {
      url: URL,
      title: "An example story",
    });
  });

  it("encodes optional image and icon assets within their output bounds", async () => {
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response(
            '<meta property="og:image" content="/hero.png">' +
              '<link rel="icon" href="/favicon.png">',
          )
        : imageResponse(),
    );
    const limits: Array<[number, number, number]> = [];
    const encodeImage = vi.fn(
      async (
        _bytes: Uint8Array,
        maxWidth: number,
        maxHeight: number,
        maxDataUrlChars: number,
      ) => {
        limits.push([maxWidth, maxHeight, maxDataUrlChars]);
        return {
          dataUrl: "data:image/webp;base64,AA==",
          width: Math.min(maxWidth, 160),
          height: Math.min(maxHeight, 100),
        };
      },
    );
    const { service } = dependencies({ fetch: fetcher, encodeImage });

    const preview = await service.getPreview("clip-1");

    expect(preview?.image).toBe("data:image/webp;base64,AA==");
    expect(preview?.icon).toBe("data:image/webp;base64,AA==");
    expect(limits).toEqual(
      expect.arrayContaining([
        [640, 360, 64 * 1024],
        [64, 64, 8 * 1024],
      ]),
    );
  });

  it("drops encoded assets that exceed dimensions or data URL caps", async () => {
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response(
            '<meta property="og:image" content="/hero.png">' +
              '<link rel="icon" href="/favicon.png">',
          )
        : imageResponse(),
    );
    const encodeImage = vi.fn(
      async (
        _bytes: Uint8Array,
        maxWidth: number,
        maxHeight: number,
        maxDataUrlChars: number,
      ) => ({
        dataUrl: `data:image/webp;base64,${"A".repeat(maxDataUrlChars)}`,
        width: maxWidth + 1,
        height: maxHeight,
      }),
    );
    const { service } = dependencies({ fetch: fetcher, encodeImage });

    const preview = await service.getPreview("clip-1");

    expect(preview?.image).toBeUndefined();
    expect(preview?.icon).toBeUndefined();
  });

  it("reuses URL cache entries across clip IDs without refetching", async () => {
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response(page)
        : new Response("", { status: 404, headers: { "content-type": "image/png" } }),
    );
    const { service, repository } = dependencies({ fetch: fetcher });
    await service.getPreview("clip-1");
    repository.getPayload.mockResolvedValueOnce({
      id: "clip-2",
      type: "link",
      content: URL,
    });

    await expect(service.getPreview("clip-2")).resolves.toMatchObject({ url: URL });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent reads of the same URL", async () => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? pending
        : new Response("", { status: 404, headers: { "content-type": "image/png" } }),
    );
    const { service } = dependencies({ fetch: fetcher });
    const first = service.getPreview("clip-1");
    const second = service.getPreview("clip-1");
    await Promise.resolve();
    finish(response(page));

    await expect(Promise.all([first, second])).resolves.toEqual([
      { url: URL, title: "An example story" },
      { url: URL, title: "An example story" },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("mirrors bounded results to session storage for service-worker restarts", async () => {
    const storage = sessionStorage();
    const first = dependencies({ storage });
    await first.service.getPreview("clip-1");
    expect(storage.set).toHaveBeenCalled();

    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response(page)
        : new Response("", { status: 404, headers: { "content-type": "image/png" } }),
    );
    const restarted = dependencies({ fetch: fetcher, storage });
    await expect(restarted.service.getPreview("clip-1")).resolves.toMatchObject({
      url: URL,
      title: "An example story",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("accepts only HTML and reads page bodies within the byte limit", async () => {
    let nonHtmlCancelled = false;
    const nonHtmlBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        nonHtmlCancelled = true;
      },
    });
    const nonHtml = dependencies({
      fetch: vi.fn(async () =>
        new Response(nonHtmlBody, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    });
    await expect(nonHtml.service.getPreview("clip-1")).resolves.toBeNull();
    expect(nonHtmlCancelled).toBe(true);

    let cancelled = false;
    const oversizedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(page));
        controller.enqueue(new Uint8Array(600 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    const boundedResponse = new Response(oversizedBody, {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? boundedResponse
        : new Response("", { status: 404, headers: { "content-type": "image/png" } }),
    );
    const bounded = dependencies({ fetch: fetcher });
    const result = await bounded.service.getPreview("clip-1");
    expect(result?.title).toBe("An example story");
    expect(cancelled).toBe(true);
  });

  it("drops images exceeding the download cap before invoking its decoder", async () => {
    let cancelled = false;
    const oversizedImage = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn(async (input: string) => {
      if (String(input) === URL)
        return response(
          '<meta property=\"og:title\" content=\"An example story\">' +
            '<meta property=\"og:image\" content=\"/huge.png\">',
        );
      if (String(input).endsWith("/huge.png")) {
        return new Response(oversizedImage, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("", { status: 404, headers: { "content-type": "image/png" } });
    });
    const encodeImage = vi.fn(async () => ({
      dataUrl: `data:image/webp;base64,${"A".repeat(100_000)}`,
      width: 480,
      height: 300,
    }));
    const { service } = dependencies({ fetch: fetcher, encodeImage });
    const preview = await service.getPreview("clip-1");
    expect(preview).toMatchObject({ url: URL, title: "An example story" });
    expect(preview?.image).toBeUndefined();
    expect(encodeImage).not.toHaveBeenCalled();
    expect(cancelled).toBe(true);
  });

  it("rejects oversized image dimensions before invoking its decoder", async () => {
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response('<meta property="og:image" content="/huge.png">')
        : String(input).endsWith("/huge.png")
          ? imageResponse(4097, 1)
          : new Response("", { status: 404, headers: { "content-type": "image/png" } }),
    );
    const encodeImage = vi.fn(async () => null);
    const { service } = dependencies({ fetch: fetcher, encodeImage });

    await service.getPreview("clip-1");

    expect(encodeImage).not.toHaveBeenCalled();
  });

  it("uses only the origin root for sensitive link URLs", async () => {
    const sensitiveUrl =
      "https://example.com/reset/abc12345678901234567890abc";
    const root = "https://example.com/";
    const fetcher = vi.fn(async (input: string) =>
      String(input) === root
        ? response(page)
        : new Response("", { status: 404, headers: { "content-type": "image/png" } }),
    );
    const { service } = dependencies({ content: sensitiveUrl, fetch: fetcher });

    const preview = await service.getPreview("clip-1");

    expect(preview).toMatchObject({ url: root, title: "An example story" });
    expect(fetcher.mock.calls.every(([input]) => !String(input).includes("reset/"))).toBe(true);
  });

  it("caches deterministic failures for six hours", async () => {
    let now = 1_000;
    const fetcher = vi.fn(async () =>
      new Response("", { status: 404, headers: { "content-type": "text/html" } }),
    );
    const { service } = dependencies({ fetch: fetcher, now: () => now });

    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();

    now += 6 * 60 * 60 * 1000 + 1;
    await service.getPreview("clip-1");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });


  it("retries transient network failures after thirty seconds", async () => {
    let now = 1_000;
    let fail = true;
    const fetcher = vi.fn(async (input: string) => {
      if (fail) {
        fail = false;
        throw new Error("temporary network failure");
      }
      return String(input) === URL
        ? response(page)
        : new Response("", { status: 404, headers: { "content-type": "image/png" } });
    });
    const { service } = dependencies({ fetch: fetcher, now: () => now });

    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();

    now += 30_001;
    await expect(service.getPreview("clip-1")).resolves.toMatchObject({ url: URL });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it("rechecks the setting after resolving a clip and before network access", async () => {
    let enabled = true;
    let releasePayload!: () => void;
    let notifyPayload!: () => void;
    const payloadGate = new Promise<void>((resolve) => {
      releasePayload = resolve;
    });
    const payloadRequested = new Promise<void>((resolve) => {
      notifyPayload = resolve;
    });
    const getPayload = vi.fn(async () => {
      notifyPayload();
      await payloadGate;
      return { id: "clip-1", type: "link", content: URL };
    });
    const fetcher = vi.fn(async () => response(page));
    const { service } = dependencies({
      getPayload,
      loadSettings: async () => ({ linkPreviews: enabled }),
      fetch: fetcher,
    });
    const pending = service.getPreview("clip-1");
    await payloadRequested;
    enabled = false;
    releasePayload();

    await expect(pending).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });


  it("persists ineligible negative cache entries across worker restarts", async () => {
    const storage = sessionStorage();
    const first = dependencies({ type: "text", storage });

    await expect(first.service.getPreview("clip-1")).resolves.toBeNull();
    const restarted = dependencies({ type: "text", storage });

    await expect(restarted.service.getPreview("clip-1")).resolves.toBeNull();
    expect(restarted.repository.getPayload).not.toHaveBeenCalled();
    expect(storage.values.get("link-preview:v1:index")).toMatchObject({
      entries: [
        expect.objectContaining({ expiresAt: expect.any(Number), size: expect.any(Number) }),
      ],
    });
  });

  it("caps icon bodies at 256 KiB before decoding", async () => {
    let cancelled = false;
    const oversizedIcon = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(256 * 1024 + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response('<link rel="icon" href="/huge.png">')
        : String(input).endsWith("/huge.png")
          ? new Response(oversizedIcon, {
              status: 200,
              headers: { "content-type": "image/png" },
            })
          : new Response("", { status: 404, headers: { "content-type": "image/png" } }),
    );
    const encodeImage = vi.fn(async () => null);
    const { service } = dependencies({ fetch: fetcher, encodeImage });

    await service.getPreview("clip-1");

    expect(cancelled).toBe(true);
    expect(encodeImage).not.toHaveBeenCalled();
  });
  it("prunes expired session entries and bounds its persisted index to four MiB", async () => {
    const storage = sessionStorage();
    const expiresAt = 100_000;
    const indexEntries: Array<{ key: string; expiresAt: number; size: number }> = [];
    for (let index = 0; index < 52; index += 1) {
      const key = `link-preview:v1:${index}`;
      const url = `https://example.com/${index}`;
      const entry = {
        url,
        preview: {
          url,
          image: `data:image/png;base64,${"A".repeat(90 * 1024)}`,
        },
        expiresAt: index === 51 ? 0 : expiresAt,
      };
      storage.values.set(key, entry);
      indexEntries.push({
        key,
        expiresAt: entry.expiresAt,
        size: new TextEncoder().encode(JSON.stringify(entry)).byteLength,
      });
    }
    storage.values.set("link-preview:v1:index", { entries: indexEntries });
    const { service } = dependencies({ storage, now: () => 1 });

    await service.getPreview("clip-1");

    expect(storage.values.has("link-preview:v1:51")).toBe(false);
    const storedIndex = storage.values.get("link-preview:v1:index") as {
      entries: Array<{ key: string; expiresAt: number; size: number }>;
    };
    const totalBytes =
      storedIndex.entries.reduce((total, entry) => total + entry.size, 0) +
      new TextEncoder()
        .encode(JSON.stringify({ entries: storedIndex.entries }))
        .byteLength;
    expect(totalBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
  });
});
