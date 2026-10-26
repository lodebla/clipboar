import { Buffer } from "node:buffer";
import {
  extractLinkMetadata,
  isBlockedIpAddress,
  LINK_PREVIEW_LIMITS,
  parsePreviewableUrl,
  privacySafePreviewUrl,
  type LinkPreview,
} from "../../src/shared/link-preview";
import {
  isSafeImageDimensions,
  readImageDimensions,
} from "../../src/shared/image-dimensions";
import { SAVED_LINK_PREVIEW_LIMITS } from "./saved-link-preview";

const POSITIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DETERMINISTIC_FAILURE_TTL_MS = 6 * 60 * 60 * 1000;
const TRANSIENT_FAILURE_TTL_MS = 30_000;

export interface DesktopLinkPreviewImage {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: {
    width: number;
    height: number;
    quality?: "good";
  }): DesktopLinkPreviewImage;
  toJPEG(quality: number): Uint8Array;
  toPNG(): Uint8Array;
}

export interface DesktopLinkPreviewResponse {
  ok: boolean;
  status?: number;
  type?: string;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
  /** Final URL after redirects when the fetch implementation exposes it. */
  url?: string;
}

export interface DesktopLinkPreviewServiceOptions {
  repository: {
    getPayload(
      id: string,
    ): Promise<{ id: string; type: string; content: string } | null>;
    getLinkPreview(id: string): Promise<LinkPreview | null>;
    saveLinkPreview(id: string, preview: LinkPreview): Promise<boolean>;
  };
  settings: {
    getSharedSettings(): Promise<{ linkPreviews: boolean }>;
  };
  fetch: (input: string, init: RequestInit) => Promise<DesktopLinkPreviewResponse>;
  resolveHost(host: string): Promise<Array<{ address: string }>>;
  clearSession(): Promise<void>;
  image: { createFromBuffer(bytes: Buffer): DesktopLinkPreviewImage };
  now?: () => number;
}

interface CachedPreview {
  preview: LinkPreview | null;
  expiresAt: number;
}

type PreviewFailure = "deterministic" | "transient";

type LimitedBody =
  | { bytes: Uint8Array }
  | { failure: PreviewFailure };

/** Main-process link fetching and native image rendition service. */
export function createDesktopLinkPreviewService(
  options: DesktopLinkPreviewServiceOptions,
): {
  getPreview(itemId: string): Promise<LinkPreview | null>;
  clearCache(): void;
  prefetch(itemId: string): Promise<void>;
} {
  const now = options.now ?? Date.now;
  const cache = new Map<string, CachedPreview>();
  const inFlight = new Map<string, Promise<LinkPreview | null>>();
  const controllers = new Set<AbortController>();
  let generation = 0;
  let sessionUsed = false;

  function readCache(
    url: string,
    currentGeneration: number,
  ): CachedPreview | null {
    if (generation !== currentGeneration) return null;
    const cached = cache.get(url);
    if (!cached) return null;
    if (cached.expiresAt <= now()) {
      cache.delete(url);
      return null;
    }
    cache.delete(url);
    cache.set(url, cached);
    return cached;
  }

  function writeCache(
    url: string,
    preview: LinkPreview | null,
    failure: PreviewFailure,
  ): void {
    cache.delete(url);
    cache.set(url, {
      preview,
      expiresAt:
        now() +
        (preview
          ? POSITIVE_CACHE_TTL_MS
          : failure === "deterministic"
            ? DETERMINISTIC_FAILURE_TTL_MS
            : TRANSIENT_FAILURE_TTL_MS),
    });
    while (cache.size > LINK_PREVIEW_LIMITS.cacheEntries) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function clearCache(): void {
    generation += 1;
    cache.clear();
    inFlight.clear();
    for (const controller of controllers) controller.abort();
    controllers.clear();
    // Callers clear on every "previews off" read; the network session is only
    // purged when a fetch may have left state in it.
    if (!sessionUsed) return;
    sessionUsed = false;
    void options.clearSession().catch(() => undefined);
  }

  async function requestAllowed(currentGeneration: number): Promise<boolean> {
    if (generation !== currentGeneration) return false;
    try {
      const settings = await options.settings.getSharedSettings();
      if (!settings.linkPreviews && generation === currentGeneration) clearCache();
      return settings.linkPreviews && generation === currentGeneration;
    } catch {
      return false;
    }
  }

  async function resolvePublicHost(
    url: string,
    currentGeneration: number,
  ): Promise<PreviewFailure | null> {
    const parsed = parsePreviewableUrl(url);
    if (!parsed) return "deterministic";
    if (!(await requestAllowed(currentGeneration))) return "transient";
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    let records: Array<{ address: string }>;
    try {
      records = await options.resolveHost(host);
    } catch {
      return "transient";
    }
    if (generation !== currentGeneration) return "transient";
    if (!records.length) return "transient";
    if (records.some((record) => isBlockedIpAddress(record.address)))
      return "deterministic";
    if (!(await requestAllowed(currentGeneration))) return "transient";
    return null;
  }

  async function fetchBytes(
    url: string,
    accept: string,
    maxBytes: number,
    mode: "html" | "image",
    currentGeneration: number,
  ): Promise<LimitedBody> {
    const dnsFailure = await resolvePublicHost(url, currentGeneration);
    if (dnsFailure) return { failure: dnsFailure };
    const controller = new AbortController();
    sessionUsed = true;
    controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), LINK_PREVIEW_LIMITS.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await options.fetch(url, {
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        headers: { Accept: accept },
        signal: controller.signal,
      });
      const status = response.status ?? (response.ok ? 200 : 0);
      const redirect =
        response.type === "opaqueredirect" || (status >= 300 && status < 400);
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      const acceptsContentType =
        mode === "html"
          ? contentType === "text/html"
          : contentType === "image/png" || contentType === "image/jpeg";
      let invalidResponseUrl = false;
      if (response.url) {
        const requested = new URL(url);
        const final = parsePreviewableUrl(response.url);
        invalidResponseUrl =
          !final || final.origin !== requested.origin || final.href !== requested.href;
      }
      const transientFailure = status >= 500 || (status < 400 && !response.ok);
      if (transientFailure) {
        try {
          await response.body?.cancel();
        } catch {
          // The body may already have been closed by the fetch implementation.
        }
        return { failure: "transient" };
      }
      const deterministic =
        redirect ||
        (status >= 400 && status < 500) ||
        !response.ok ||
        !acceptsContentType ||
        invalidResponseUrl ||
        !response.body;
      if (deterministic) {
        try {
          await response.body?.cancel();
        } catch {
          // The body may already have been closed by the fetch implementation.
        }
        return { failure: "deterministic" };
      }
      reader = response.body!.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      while (length < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        const remaining = maxBytes - length;
        if (value.byteLength > remaining) {
          if (mode === "image") {
            await reader.cancel();
            return { failure: "deterministic" };
          }
          chunks.push(Uint8Array.from(value.subarray(0, remaining)));
          length += remaining;
          await reader.cancel();
          break;
        }
        chunks.push(value);
        length += value.byteLength;
      }
      if (length === maxBytes) {
        if (mode === "html") {
          await reader.cancel();
        } else {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value?.byteLength) {
              await reader.cancel();
              return { failure: "deterministic" };
            }
          }
        }
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { bytes };
    } catch {
      try {
        await reader?.cancel();
      } catch {
        // A timeout or opt-out can cancel the stream before cleanup.
      }
      return { failure: "transient" };
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
      reader?.releaseLock();
    }
  }

  async function encodeImage(
    bytes: Uint8Array,
    maxWidth: number,
    maxHeight: number,
    maxDataUrlChars: number,
  ): Promise<string | undefined> {
    let source: DesktopLinkPreviewImage;
    try {
      source = options.image.createFromBuffer(Buffer.from(bytes));
    } catch {
      return undefined;
    }
    if (source.isEmpty()) return undefined;
    const original = source.getSize();
    if (original.width < 1 || original.height < 1) return undefined;
    const scale = Math.min(1, maxWidth / original.width, maxHeight / original.height);
    let width = Math.max(1, Math.floor(original.width * scale));
    let height = Math.max(1, Math.floor(original.height * scale));
    while (true) {
      const resized = source.resize({ width, height, quality: "good" });
      if (resized.isEmpty()) return undefined;
      const size = resized.getSize();
      if (
        size.width > maxWidth ||
        size.height > maxHeight ||
        size.width < 1 ||
        size.height < 1
      ) {
        return undefined;
      }
      for (const quality of [80, 65, 50, 35]) {
        try {
          const encoded = Buffer.from(resized.toJPEG(quality));
          const dataUrl = `data:image/jpeg;base64,${encoded.toString("base64")}`;
          if (dataUrl.length <= maxDataUrlChars) return dataUrl;
        } catch {
          // Try the next quality and the PNG fallback.
        }
      }
      try {
        const encoded = Buffer.from(resized.toPNG());
        const dataUrl = `data:image/png;base64,${encoded.toString("base64")}`;
        if (dataUrl.length <= maxDataUrlChars) return dataUrl;
      } catch {
        // Smaller dimensions may still be encodable by nativeImage.
      }
      if (width === 1 && height === 1) return undefined;
      width = Math.max(1, Math.floor(width * 0.75));
      height = Math.max(1, Math.floor(height * 0.75));
    }
  }

  async function fetchImage(
    url: string | undefined,
    maxWidth: number,
    maxHeight: number,
    maxDataUrlChars: number,
    maxBytes: number,
    currentGeneration: number,
  ): Promise<{ dataUrl?: string; failure?: PreviewFailure }> {
    if (!url) return {};
    const eligible = parsePreviewableUrl(url);
    if (!eligible) return { failure: "deterministic" };
    const source = await fetchBytes(
      privacySafePreviewUrl(eligible).href,
      "image/png,image/jpeg",
      maxBytes,
      "image",
      currentGeneration,
    );
    if ("failure" in source) return { failure: source.failure };
    const dimensions = readImageDimensions(source.bytes);
    if (
      !dimensions ||
      (dimensions.format !== "png" && dimensions.format !== "jpeg") ||
      !isSafeImageDimensions(dimensions)
    ) {
      return { failure: "deterministic" };
    }
    const dataUrl = await encodeImage(
      source.bytes,
      maxWidth,
      maxHeight,
      maxDataUrlChars,
    ).catch(() => undefined);
    if (!dataUrl || dataUrl.length > maxDataUrlChars)
      return { failure: "deterministic" };
    return { dataUrl };
  }

  async function fetchIcon(
    candidates: readonly string[],
    currentGeneration: number,
  ): Promise<{ dataUrl?: string; failure?: PreviewFailure }> {
    let failure: PreviewFailure = "deterministic";
    let attempts = 0;
    for (const candidate of candidates) {
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        continue;
      }
      if (
        parsed.pathname.toLowerCase().endsWith(".svg") ||
        parsed.pathname.toLowerCase().endsWith(".ico")
      ) {
        continue;
      }
      if (attempts === 3) break;
      attempts += 1;
      const result = await fetchImage(
        candidate,
        SAVED_LINK_PREVIEW_LIMITS.iconWidth,
        SAVED_LINK_PREVIEW_LIMITS.iconHeight,
        SAVED_LINK_PREVIEW_LIMITS.iconDataUrlBytes,
        LINK_PREVIEW_LIMITS.iconBytes,
        currentGeneration,
      );
      if (result.dataUrl) return result;
      if (result.failure === "transient") {
        failure = "transient";
        break;
      }
    }
    return candidates.length ? { failure } : {};
  }

  async function loadPreview(
    url: URL,
    currentGeneration: number,
  ): Promise<{ preview: LinkPreview | null; failure: PreviewFailure }> {
    const response = await fetchBytes(
      url.href,
      "text/html",
      LINK_PREVIEW_LIMITS.htmlBytes,
      "html",
      currentGeneration,
    );
    if ("failure" in response)
      return { preview: null, failure: response.failure };
    if (generation !== currentGeneration)
      return { preview: null, failure: "transient" };
    const metadata = extractLinkMetadata(new TextDecoder().decode(response.bytes), url);
    const [image, icon] = await Promise.all([
      fetchImage(
        metadata.imageUrl,
        SAVED_LINK_PREVIEW_LIMITS.imageWidth,
        SAVED_LINK_PREVIEW_LIMITS.imageHeight,
        SAVED_LINK_PREVIEW_LIMITS.imageDataUrlBytes,
        LINK_PREVIEW_LIMITS.imageBytes,
        currentGeneration,
      ),
      fetchIcon(metadata.iconUrls, currentGeneration),
    ]);
    if (generation !== currentGeneration)
      return { preview: null, failure: "transient" };
    const preview: LinkPreview = {
      url: url.href,
      ...(metadata.title ? { title: metadata.title } : {}),
      ...(metadata.siteName ? { siteName: metadata.siteName } : {}),
      ...(image.dataUrl ? { image: image.dataUrl } : {}),
      ...(icon.dataUrl ? { icon: icon.dataUrl } : {}),
    };
    const hasContent = Boolean(
      preview.title || preview.siteName || preview.image || preview.icon,
    );
    return {
      preview: hasContent ? preview : null,
      failure:
        image.failure === "transient" || icon.failure === "transient"
          ? "transient"
          : "deterministic",
    };
  }


  async function getPreview(itemId: string): Promise<LinkPreview | null> {
    if (
      typeof itemId !== "string" ||
      !itemId.trim() ||
      itemId.length > 512
    ) {
      return null;
    }
    const currentGeneration = generation;
    try {
      const saved = await options.repository.getLinkPreview(itemId);
      if (generation !== currentGeneration) return null;
      if (saved) return saved;

      const payload = await options.repository.getPayload(itemId);
      if (generation !== currentGeneration) return null;
      if (!payload || payload.type !== "link") {
        return null;
      }
      const parsedUrl = parsePreviewableUrl(payload.content);
      if (!parsedUrl) {
        return null;
      }
      if (!(await requestAllowed(currentGeneration))) return null;

      const url = privacySafePreviewUrl(parsedUrl);
      const cacheKey = url.href;
      const existing = inFlight.get(cacheKey);
      let preview: LinkPreview | null;
      if (existing) {
        preview = await existing;
      } else {
        const operation = (async () => {
          const cached = readCache(cacheKey, currentGeneration);
          if (cached) return cached.preview;
          const loaded = await loadPreview(url, currentGeneration);
          if (generation === currentGeneration) {
            writeCache(cacheKey, loaded.preview, loaded.failure);
          }
          return loaded.preview;
        })().finally(() => {
          if (inFlight.get(cacheKey) === operation) inFlight.delete(cacheKey);
        });
        inFlight.set(cacheKey, operation);
        preview = await operation;
      }
      if (!preview || generation !== currentGeneration) return null;
      const persisted = await options.repository.saveLinkPreview(itemId, preview);
      return persisted && generation === currentGeneration ? preview : null;
    } catch {
      return null;
    }
  }

  async function prefetch(itemId: string): Promise<void> {
    await getPreview(itemId);
  }

  return { getPreview, prefetch, clearCache };
}
