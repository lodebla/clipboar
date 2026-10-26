import { describe, expect, it, vi } from "vitest";
import {
  createDesktopLinkPreviewService,
  type DesktopLinkPreviewImage,
} from "../../../src-electron/link-preview/link-preview-service";
import type { LinkPreview } from "../../../src/shared/link-preview";

const URL = "https://example.com/story";
const page =
  '<meta property="og:title" content="Desktop story">' +
  '<meta property="og:image" content="/cover.png">' +
  '<link rel="icon" href="/favicon.png">';

function response(
  body: string | Uint8Array | ReadableStream<Uint8Array>,
  contentType = "text/html; charset=utf-8",
  status = 200,
): Response {
  const bodyInit = body instanceof Uint8Array ? new Blob([body as BlobPart]) : body;
  return new Response(bodyInit, {
    status,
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
  return response(pngHeader(width, height), "image/png");
}

function makeImage(width: number, height: number, encodedBytes = 256): DesktopLinkPreviewImage {
  return {
    isEmpty: () => width === 0 || height === 0,
    getSize: () => ({ width, height }),
    resize: ({ width: resizedWidth, height: resizedHeight }) =>
      makeImage(resizedWidth, resizedHeight, encodedBytes),
    toJPEG: vi.fn(() => Buffer.from("J".repeat(encodedBytes))),
    toPNG: vi.fn(() => Buffer.from("P".repeat(encodedBytes))),
  };
}

function dependencies(options: {
  enabled?: boolean;
  type?: string;
  content?: string;
  savedPreview?: LinkPreview;
  fetch?: Parameters<typeof createDesktopLinkPreviewService>[0]["fetch"];
  resolveHost?: Parameters<typeof createDesktopLinkPreviewService>[0]["resolveHost"];
  clearSession?: Parameters<typeof createDesktopLinkPreviewService>[0]["clearSession"];
  settingsFailure?: boolean;
  makeImage?: (bytes: Buffer) => DesktopLinkPreviewImage;
  getSharedSettings?: () => Promise<{ linkPreviews: boolean }>;
  now?: () => number;
} = {}) {
  const fetcher =
    options.fetch ??
    vi.fn(async (input: string) =>
      String(input) === URL
        ? response(page)
        : String(input).endsWith("/cover.png") ||
            String(input).endsWith("/favicon.png")
          ? imageResponse()
          : response("", "image/png", 404),
    );
  const saved = new Map<string, LinkPreview>();
  if (options.savedPreview) saved.set("clip-1", options.savedPreview);
  const repository = {
    getPayload: vi.fn(async (id: string) => ({
      id,
      type: options.type ?? "link",
      content: options.content ?? URL,
    })),
    getLinkPreview: vi.fn(async (id: string) => saved.get(id) ?? null),
    saveLinkPreview: vi.fn(async (id: string, preview: LinkPreview) => {
      saved.set(id, preview);
      return true;
    }),
  };
  const settings = {
    getSharedSettings: vi.fn(async () => {
      if (options.settingsFailure) throw new Error("PROFILE_LOCKED");
      return options.getSharedSettings
        ? options.getSharedSettings()
        : { linkPreviews: options.enabled ?? true };
    }),
  };
  const imagePort = {
    createFromBuffer:
      options.makeImage ?? vi.fn(() => makeImage(1200, 600)),
  };
  const resolveHost =
    options.resolveHost ??
    vi.fn(async () => [{ address: "93.184.216.34" }]);
  const clearSession = options.clearSession ?? vi.fn(async () => undefined);
  const service = createDesktopLinkPreviewService({
    repository,
    settings,
    fetch: fetcher,
    resolveHost,
    clearSession,
    image: imagePort,
    ...(options.now ? { now: options.now } : {}),
  });
  return { service, repository, settings, imagePort, fetcher, resolveHost, clearSession };
}
describe("desktop link preview service", () => {
  it("returns a saved preview before checking the opt-in setting", async () => {
    const savedPreview: LinkPreview = {
      url: URL,
      title: "Saved title",
      siteName: "Saved site",
    };
    const { service, fetcher, repository, settings } = dependencies({
      enabled: false,
      savedPreview,
    });

    await expect(service.getPreview("clip-1")).resolves.toEqual(savedPreview);

    expect(repository.getLinkPreview).toHaveBeenCalledWith("clip-1");
    expect(settings.getSharedSettings).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("persists a fetched preview and serves it without another request", async () => {
    const { service, fetcher, repository } = dependencies();

    const preview = await service.getPreview("clip-1");

    expect(preview).toMatchObject({ url: URL, title: "Desktop story" });
    expect(repository.saveLinkPreview).toHaveBeenCalledOnce();
    expect(repository.saveLinkPreview).toHaveBeenCalledWith("clip-1", preview);
    await expect(service.getPreview("clip-1")).resolves.toEqual(preview);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(repository.saveLinkPreview).toHaveBeenCalledOnce();
  });

  it("does not persist a network result after the preview generation is cleared", async () => {
    let finish!: (value: Response) => void;
    let markFetchStarted!: () => void;
    const pendingPage = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const fetcher = vi.fn(async (input: string) => {
      if (String(input) === URL) {
        markFetchStarted();
        return pendingPage;
      }
      return String(input).endsWith("/cover.png") ||
        String(input).endsWith("/favicon.png")
        ? imageResponse()
        : response("", "image/png", 404);
    });
    const { service, repository } = dependencies({ fetch: fetcher });
    const loading = service.getPreview("clip-1");
    await fetchStarted;
    service.clearCache();
    finish(response(page));

    await expect(loading).resolves.toBeNull();
    expect(repository.saveLinkPreview).not.toHaveBeenCalled();
  });

  it("does not fetch while disabled, locked, for non-links, or for private hosts", async () => {
    const disabled = dependencies({ enabled: false });
    await expect(disabled.service.getPreview("clip-1")).resolves.toBeNull();
    expect(disabled.fetcher).not.toHaveBeenCalled();

    const locked = dependencies({ settingsFailure: true });
    await expect(locked.service.getPreview("clip-1")).resolves.toBeNull();
    expect(locked.fetcher).not.toHaveBeenCalled();

    const nonLink = dependencies({ type: "text" });
    await expect(nonLink.service.getPreview("clip-1")).resolves.toBeNull();
    expect(nonLink.fetcher).not.toHaveBeenCalled();

    const privateLink = dependencies({ content: "http://[::1]/secret" });
    await expect(privateLink.service.getPreview("clip-1")).resolves.toBeNull();
    expect(privateLink.fetcher).not.toHaveBeenCalled();
  });

  it("fetches enabled public URLs and creates a bounded JPEG rendition", async () => {
    const resized: Array<{ width: number; height: number }> = [];
    const makeImagePort = (bytes: Buffer): DesktopLinkPreviewImage => {
      const image = makeImage(1200, 600, 128);
      return {
        ...image,
        resize: ({ width, height }) => {
          resized.push({ width, height });
          return makeImage(width, height, 128);
        },
      };
    };
    const { service, fetcher, resolveHost } = dependencies({ makeImage: makeImagePort });
    const preview = await service.getPreview("clip-1");

    expect(preview?.url).toBe(URL);
    expect(preview?.title).toBe("Desktop story");
    expect(preview?.icon).toMatch(/^data:image\/jpeg;base64,/);
    expect(preview?.icon?.length).toBeLessThanOrEqual(8 * 1024);
    expect(resized).toContainEqual({ width: 640, height: 320 });
    expect(resized).toContainEqual({ width: 64, height: 32 });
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
    expect(resolveHost).toHaveBeenCalledTimes(3);
  });
  it("discards non-HTML response bodies before returning", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { service } = dependencies({
      fetch: vi.fn(async () => response(body, "application/json")),
    });

    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    expect(cancelled).toBe(true);
  });


  it("deduplicates concurrent URL fetches and reuses its cache across clips", async () => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? pending
        : String(input).endsWith("/cover.png")
          ? imageResponse()
          : response("", "image/png", 404),
    );
    const { service, repository } = dependencies({ fetch: fetcher });
    const first = service.getPreview("clip-1");
    const second = service.getPreview("clip-1");
    await Promise.resolve();
    finish(response(page));
    await Promise.all([first, second]);
    expect(fetcher).toHaveBeenCalledTimes(3);

    repository.getPayload.mockResolvedValueOnce({
      id: "clip-2",
      type: "link",
      content: URL,
    });
    await expect(service.getPreview("clip-2")).resolves.toMatchObject({ url: URL });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("rejects image bodies over the shared byte cap before native decoding", async () => {
    let cancelled = false;
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(4 * 1024 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn(async (input: string) => {
      if (String(input) === URL) return response(page);
      if (String(input).endsWith("/cover.png"))
        return response(oversized, "image/png");
      return response("", "image/png", 404);
    });
    const { service, imagePort } = dependencies({ fetch: fetcher });
    const preview = await service.getPreview("clip-1");

    expect(preview).toMatchObject({ url: URL, title: "Desktop story" });
    expect(preview?.image).toBeUndefined();
    expect(imagePort.createFromBuffer).not.toHaveBeenCalled();
    expect(cancelled).toBe(true);
  });

  it("rejects DNS answers containing any private address", async () => {
    const { service, fetcher, resolveHost } = dependencies({
      resolveHost: vi.fn(async () => [
        { address: "93.184.216.34" },
        { address: "10.0.0.1" },
      ]),
    });

    await expect(service.getPreview("clip-1")).resolves.toBeNull();

    expect(resolveHost).toHaveBeenCalledWith("example.com");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects oversized image dimensions before native decoding", async () => {
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response('<meta property="og:image" content="/huge.png">')
        : String(input).endsWith("/huge.png")
          ? imageResponse(4097, 1)
          : response("", "image/png", 404),
    );
    const { service, imagePort } = dependencies({ fetch: fetcher });

    await service.getPreview("clip-1");

    expect(imagePort.createFromBuffer).not.toHaveBeenCalled();
  });

  it("rejects SVG bodies before reading them on desktop", async () => {
    let cancelled = false;
    const svgBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("<svg>"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetcher = vi.fn(async (input: string) =>
      String(input) === URL
        ? response('<meta property="og:image" content="/logo.svg">')
        : String(input).endsWith("/logo.svg")
          ? response(svgBody, "image/svg+xml")
          : response("", "image/png", 404),
    );
    const { service, imagePort } = dependencies({ fetch: fetcher });

    await service.getPreview("clip-1");

    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "https://example.com/logo.svg",
      expect.objectContaining({
        headers: { Accept: "image/png,image/jpeg" },
      }),
    );
    expect(cancelled).toBe(true);
    expect(imagePort.createFromBuffer).not.toHaveBeenCalled();
  });

  it("uses only the origin root for sensitive URLs", async () => {
    const sensitiveUrl =
      "https://example.com/reset/abc12345678901234567890abc";
    const root = "https://example.com/";
    const fetcher = vi.fn(async (input: string) =>
      String(input) === root
        ? response('<meta property="og:title" content="Root page">')
        : response("", "image/png", 404),
    );
    const { service } = dependencies({ content: sensitiveUrl, fetch: fetcher });

    await expect(service.getPreview("clip-1")).resolves.toMatchObject({
      url: root,
      title: "Root page",
    });
    expect(fetcher.mock.calls.every(([input]) => !String(input).includes("reset/"))).toBe(true);
  });

  it("caches deterministic failures for six hours and clears the isolated session", async () => {
    let now = 1_000;
    const fetcher = vi.fn(async () => response("", "text/html", 404));
    const clearSession = vi.fn(async () => undefined);
    const { service } = dependencies({
      fetch: fetcher,
      now: () => now,
      clearSession,
    });

    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    now += 6 * 60 * 60 * 1000 + 1;
    await service.getPreview("clip-1");
    expect(fetcher).toHaveBeenCalledTimes(2);

    service.clearCache();
    expect(clearSession).toHaveBeenCalledOnce();
  });

  it("retries transient network failures after thirty seconds", async () => {
    let now = 1_000;
    let fail = true;
    const fetcher = vi.fn(async () => {
      if (fail) {
        fail = false;
        throw new Error("temporary network failure");
      }
      return response('<meta property="og:title" content="Recovered">');
    });
    const { service } = dependencies({ fetch: fetcher, now: () => now });

    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    await expect(service.getPreview("clip-1")).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();

    now += 30_001;
    await expect(service.getPreview("clip-1")).resolves.toMatchObject({
      title: "Recovered",
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rechecks the setting after DNS resolution and before fetching", async () => {
    let enabled = true;
    let releaseLookup!: () => void;
    let notifyLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const lookupStarted = new Promise<void>((resolve) => {
      notifyLookup = resolve;
    });
    const resolveHost = vi.fn(async () => {
      notifyLookup();
      await lookupGate;
      return [{ address: "93.184.216.34" }];
    });
    const fetcher = vi.fn(async () => response(page));
    const { service } = dependencies({
      getSharedSettings: async () => ({ linkPreviews: enabled }),
      resolveHost,
      fetch: fetcher,
    });
    const pending = service.getPreview("clip-1");
    await lookupStarted;
    enabled = false;
    releaseLookup();

    await expect(pending).resolves.toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("caps desktop icon bodies at 256 KiB before native decoding", async () => {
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
          ? response(oversizedIcon, "image/png")
          : response("", "image/png", 404),
    );
    const { service, imagePort } = dependencies({ fetch: fetcher });

    await service.getPreview("clip-1");

    expect(cancelled).toBe(true);
    expect(imagePort.createFromBuffer).not.toHaveBeenCalled();
  });
});
