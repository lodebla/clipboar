import {
  extractLinkMetadata,
  LINK_PREVIEW_LIMITS,
  matchLinkCaptureToPage,
  parsePreviewableUrl,
  privacySafePreviewUrl,
  sanitizeLinkPreview,
  type LinkPagePreviewContext,
  type LinkPreview,
} from "../src/shared/link-preview";
import {
  isSafeImageDimensions,
  readImageDimensions,
} from "../src/shared/image-dimensions";

const PREVIEW_CACHE_PREFIX = "link-preview:v1:";
const PREVIEW_CACHE_INDEX_KEY = `${PREVIEW_CACHE_PREFIX}index`;
const POSITIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DETERMINISTIC_FAILURE_TTL_MS = 6 * 60 * 60 * 1000;
const TRANSIENT_FAILURE_TTL_MS = 30_000;
const DATA_IMAGE_URL = /^data:image\/(?:png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon);base64,[a-z\d+/]+={0,2}$/i;

export interface BrowserLinkPreviewRepository {
  getPayload(id: string): Promise<{ id: string; type: string; content: string } | null>;
  getLinkPreview(id: string): Promise<LinkPreview | null>;
  saveLinkPreview(id: string, preview: LinkPreview): Promise<void>;
}

export interface LinkPreviewSessionStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  getAll(): Promise<Record<string, unknown>>;
}

export interface BrowserLinkPreviewResponse {
  ok: boolean;
  status?: number;
  type?: string;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
  /** Final URL after redirects when the fetch implementation exposes it. */
  url?: string;
}

export interface BrowserEncodedPreviewImage {
  dataUrl: string;
  width: number;
  height: number;
}

export interface BrowserLinkPreviewServiceOptions {
  repository: BrowserLinkPreviewRepository;
  loadSettings(): Promise<{ linkPreviews: boolean }>;
  fetch?: (
    input: string,
    init: RequestInit,
  ) => Promise<BrowserLinkPreviewResponse>;
  storage?: LinkPreviewSessionStorage;
  encodeImage?: (
    bytes: Uint8Array,
    maxWidth: number,
    maxHeight: number,
    maxDataUrlChars: number,
  ) => Promise<BrowserEncodedPreviewImage | null>;
  now?: () => number;
}

interface CachedPreview {
  url: string;
  preview: LinkPreview | null;
  expiresAt: number;
}

interface SessionCacheIndexEntry {
  key: string;
  expiresAt: number;
  size: number;
}

type PreviewFailure = "deterministic" | "transient";

type LimitedBody =
  | { bytes: Uint8Array }
  | { failure: PreviewFailure };
/** Loads saved previews, captures page hints, and gates network fallback by setting. */
export function createBrowserLinkPreviewService(
  options: BrowserLinkPreviewServiceOptions,
): {
  getPreview(itemId: string): Promise<LinkPreview | null>;
  capturePagePreview(
    itemId: string,
    context: LinkPagePreviewContext,
  ): Promise<LinkPreview | null>;
  captureOnLinkCaptured(
    itemId: string,
    context: LinkPagePreviewContext,
  ): Promise<LinkPreview | null>;
  clearCache(): void;
} {
  const fetchPage = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const encodeImage = options.encodeImage ?? encodeBrowserPreviewImage;
  const cache = new Map<string, CachedPreview>();
  const inFlight = new Map<string, Promise<LinkPreview | null>>();
  /** Copy-time captures by clip id; a read for that clip waits for it. */
  const pendingCaptures = new Map<string, Promise<LinkPreview | null>>();
  const controllers = new Set<AbortController>();
  const sessionEntries: SessionCacheIndexEntry[] = [];
  let generation = 0;
  let sessionQueue: Promise<void> = Promise.resolve();

  function touch(key: string, entry: CachedPreview): CachedPreview {
    cache.delete(key);
    cache.set(key, entry);
    return entry;
  }

  function remember(key: string, entry: CachedPreview): void {
    cache.delete(key);
    cache.set(key, entry);
    while (cache.size > LINK_PREVIEW_LIMITS.cacheEntries) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function enqueueSessionMutation(action: () => Promise<void>): Promise<void> {
    const next = sessionQueue.then(action, action);
    sessionQueue = next.catch(() => undefined);
    return next;
  }

  async function initializeSessionCache(): Promise<void> {
    if (!options.storage) return;
    const startupGeneration = generation;
    let all: Record<string, unknown>;
    try {
      all = await options.storage.getAll();
    } catch {
      return;
    }
    if (generation !== startupGeneration) return;

    const storedIndex = parseSessionCacheIndex(all[PREVIEW_CACHE_INDEX_KEY]);
    const order = new Map(storedIndex.map((entry, index) => [entry.key, index]));
    const keys = Object.keys(all).filter(
      (key) => key.startsWith(PREVIEW_CACHE_PREFIX) && key !== PREVIEW_CACHE_INDEX_KEY,
    );
    keys.sort(
      (left, right) =>
        (order.get(left) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right) ?? Number.MAX_SAFE_INTEGER),
    );

    const removeKeys: string[] = [];
    const entries: SessionCacheIndexEntry[] = [];
    for (const key of keys) {
      const value = all[key];
      if (!isCachedPreview(value) || value.expiresAt <= now()) {
        removeKeys.push(key);
        continue;
      }
      entries.push({
        key,
        expiresAt: value.expiresAt,
        size: serializedSize(value),
      });
    }
    while (
      entries.length > 0 &&
      (entries.length > LINK_PREVIEW_LIMITS.cacheEntries ||
        sessionCacheSize(entries) > LINK_PREVIEW_LIMITS.sessionCacheBytes)
    ) {
      removeKeys.push(entries.shift()!.key);
    }
    if (generation !== startupGeneration) return;
    if (removeKeys.length) await options.storage.remove(removeKeys).catch(() => undefined);
    sessionEntries.splice(0, sessionEntries.length, ...entries);
    await options.storage
      .set({ [PREVIEW_CACHE_INDEX_KEY]: { entries: [...sessionEntries] } })
      .catch(() => undefined);
  }

  const sessionReady = initializeSessionCache().catch(() => undefined);

  async function readCache(
    url: string,
    currentGeneration: number,
  ): Promise<CachedPreview | null> {
    if (generation !== currentGeneration) return null;
    const inMemory = cache.get(url);
    if (inMemory) {
      if (inMemory.expiresAt > now()) return touch(url, inMemory);
      cache.delete(url);
    }

    if (!options.storage) return null;
    try {
      await sessionReady;
      if (generation !== currentGeneration) return null;
      const key = sessionKey(url);
      if (!sessionEntries.some((entry) => entry.key === key)) return null;
      const value = (await options.storage.get(key))[key];
      if (generation !== currentGeneration) return null;
      if (!isCachedPreview(value) || value.url !== url || value.expiresAt <= now()) {
        await removeSessionEntry(key);
        return null;
      }
      remember(url, value);
      return value;
    } catch {
      return null;
    }
  }

  async function removeSessionEntry(key: string): Promise<void> {
    if (!options.storage) return;
    await enqueueSessionMutation(async () => {
      const entries = sessionEntries.filter((entry) => entry.key !== key);
      await options.storage!.remove(key);
      await options.storage!.set({
        [PREVIEW_CACHE_INDEX_KEY]: { entries },
      });
      sessionEntries.splice(0, sessionEntries.length, ...entries);
    }).catch(() => undefined);
  }

  async function writeCache(
    url: string,
    preview: LinkPreview | null,
    failure: PreviewFailure,
    currentGeneration: number,
  ): Promise<void> {
    const expiresAt =
      now() +
      (preview
        ? POSITIVE_CACHE_TTL_MS
        : failure === "deterministic"
          ? DETERMINISTIC_FAILURE_TTL_MS
          : TRANSIENT_FAILURE_TTL_MS);
    const entry = { url, preview, expiresAt };
    remember(url, entry);
    if (!options.storage) return;
    await sessionReady;
    if (generation !== currentGeneration) return;
    const key = sessionKey(url);
    const size = serializedSize(entry);
    await enqueueSessionMutation(async () => {
      if (generation !== currentGeneration) return;
      const entries = sessionEntries
        .filter((candidate) => candidate.key !== key)
        .concat({ key, expiresAt, size });
      const evicted: string[] = [];
      while (
        entries.length > 0 &&
        (entries.length > LINK_PREVIEW_LIMITS.cacheEntries ||
          sessionCacheSize(entries) > LINK_PREVIEW_LIMITS.sessionCacheBytes)
      ) {
        const removed = entries.shift()!;
        if (removed.key !== key) evicted.push(removed.key);
      }
      if (!entries.some((candidate) => candidate.key === key)) return;
      if (evicted.length) await options.storage!.remove(evicted);
      await options.storage!.set({
        [key]: entry,
        [PREVIEW_CACHE_INDEX_KEY]: { entries },
      });
      sessionEntries.splice(0, sessionEntries.length, ...entries);
    }).catch(() => undefined);
  }

  function clearCache(): void {
    generation += 1;
    cache.clear();
    inFlight.clear();
    sessionEntries.length = 0;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    if (!options.storage) return;
    const clearGeneration = generation;
    void sessionReady.then(() =>
      enqueueSessionMutation(async () => {
        if (generation !== clearGeneration) return;
        const items = await options.storage!.getAll();
        const keys = Object.keys(items).filter((key) =>
          key.startsWith(PREVIEW_CACHE_PREFIX),
        );
        if (keys.length) await options.storage!.remove(keys);
      }),
    ).catch(() => undefined);
  }
  async function requestAllowed(currentGeneration: number): Promise<boolean> {
    if (generation !== currentGeneration) return false;
    try {
      const settings = await options.loadSettings();
      if (!settings.linkPreviews && generation === currentGeneration) clearCache();
      return settings.linkPreviews && generation === currentGeneration;
    } catch {
      return false;
    }
  }

  async function fetchBytes(
    url: string,
    accept: string,
    maxBytes: number,
    mode: "html" | "image",
    currentGeneration: number,
    requireSetting = true,
  ): Promise<LimitedBody> {
    const controller = new AbortController();
    if (requireSetting) controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), LINK_PREVIEW_LIMITS.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (requireSetting && !(await requestAllowed(currentGeneration))) {
        return { failure: "transient" };
      }
      const response = await fetchPage(url, {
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
          : isBrowserImageContentType(contentType);
      const transientFailure = status >= 500 || (status < 400 && !response.ok);
      if (transientFailure) {
        try {
          await response.body?.cancel();
        } catch {
          // The body may already have been closed by the fetch implementation.
        }
        return { failure: "transient" };
      }
      const deterministicFailure =
        redirect ||
        (status >= 400 && status < 500) ||
        !response.ok ||
        !acceptsContentType ||
        (response.url && !parsePreviewableUrl(response.url)) ||
        !response.body;
      if (deterministicFailure) {
        try {
          await response.body?.cancel();
        } catch {
          // Rejected bodies may already be closed by the fetch implementation.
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
        // The stream may already have been cancelled by timeout or opt-out.
      }
      return { failure: "transient" };
    } finally {
      clearTimeout(timer);
      controllers.delete(controller);
      reader?.releaseLock();
    }
  }

  async function fetchImage(
    url: string | undefined,
    maxWidth: number,
    maxHeight: number,
    maxDataUrlChars: number,
    maxBytes: number,
    currentGeneration: number,
    requireSetting = true,
  ): Promise<{ dataUrl?: string; failure?: PreviewFailure }> {
    if (!url) return {};
    const eligible = parsePreviewableUrl(url);
    if (!eligible) return { failure: "deterministic" };
    const safeTarget = privacySafePreviewUrl(eligible);
    // The extension service worker has no DNS lookup API; a public-looking name
    // resolving or rebinding to a private address remains a platform limitation.
    const source = await fetchBytes(
      safeTarget.href,
      "image/avif,image/webp,image/png,image/jpeg,image/gif,image/x-icon,*/*;q=0.5",
      maxBytes,
      "image",
      currentGeneration,
      requireSetting,
    );
    if ("failure" in source) return { failure: source.failure };
    const dimensions = readImageDimensions(source.bytes);
    if (!dimensions || !isSafeImageDimensions(dimensions))
      return { failure: "deterministic" };
    const encoded = await encodeImage(source.bytes, maxWidth, maxHeight, maxDataUrlChars).catch(
      () => null,
    );
    if (
      !encoded ||
      encoded.width < 1 ||
      encoded.height < 1 ||
      encoded.width > maxWidth ||
      encoded.height > maxHeight ||
      encoded.dataUrl.length > maxDataUrlChars ||
      !DATA_IMAGE_URL.test(encoded.dataUrl)
    ) {
      return { failure: "deterministic" };
    }
    return { dataUrl: encoded.dataUrl };
  }

  async function encodeDataIcon(
    dataUrl: string,
  ): Promise<string | undefined> {
    if (
      dataUrl.length > LINK_PREVIEW_LIMITS.iconDataUrlChars ||
      !DATA_IMAGE_URL.test(dataUrl) ||
      typeof atob !== "function"
    ) {
      return undefined;
    }
    try {
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      const binary = atob(base64);
      if (!binary.length || binary.length > LINK_PREVIEW_LIMITS.iconBytes)
        return undefined;
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1)
        bytes[index] = binary.charCodeAt(index);
      const dimensions = readImageDimensions(bytes);
      if (!dimensions || !isSafeImageDimensions(dimensions)) return undefined;
      const encoded = await encodeImage(
        bytes,
        LINK_PREVIEW_LIMITS.iconWidth,
        LINK_PREVIEW_LIMITS.iconHeight,
        LINK_PREVIEW_LIMITS.iconDataUrlChars,
      );
      if (
        !encoded ||
        encoded.width < 1 ||
        encoded.height < 1 ||
        encoded.width > LINK_PREVIEW_LIMITS.iconWidth ||
        encoded.height > LINK_PREVIEW_LIMITS.iconHeight ||
        encoded.dataUrl.length > LINK_PREVIEW_LIMITS.iconDataUrlChars ||
        !DATA_IMAGE_URL.test(encoded.dataUrl)
      ) return undefined;
      return encoded.dataUrl;
    } catch {
      return undefined;
    }
  }

  async function fetchIcon(
    candidates: readonly string[],
    currentGeneration: number,
  ): Promise<{ dataUrl?: string; failure?: PreviewFailure }> {
    let failure: PreviewFailure = "deterministic";
    for (const candidate of candidates.slice(0, 3)) {
      const result = await fetchImage(
        candidate,
        LINK_PREVIEW_LIMITS.iconWidth,
        LINK_PREVIEW_LIMITS.iconHeight,
        LINK_PREVIEW_LIMITS.iconDataUrlChars,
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
        LINK_PREVIEW_LIMITS.imageWidth,
        LINK_PREVIEW_LIMITS.imageHeight,
        LINK_PREVIEW_LIMITS.imageDataUrlChars,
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

  async function rememberIneligible(
    key: string,
    currentGeneration: number,
  ): Promise<void> {
    const cached = cache.get(key);
    if (cached && cached.expiresAt > now()) {
      touch(key, cached);
      return;
    }
    await writeCache(key, null, "deterministic", currentGeneration);
  }

  async function capturePagePreview(
    itemId: string,
    context: LinkPagePreviewContext,
  ): Promise<LinkPreview | null> {
    if (typeof itemId !== "string" || !itemId.trim() || itemId.length > 512)
      return null;
    const currentGeneration = generation;
    try {
      const payload = await options.repository.getPayload(itemId);
      if (!payload || payload.type !== "link") return null;
      const copiedUrl = parsePreviewableUrl(payload.content);
      if (!copiedUrl) return null;
      const matched = matchLinkCaptureToPage(payload.content, context);
      if (matched.match === "none") return null;
      const copiedRequest = new URL(copiedUrl.href);
      copiedRequest.hash = "";
      const pageImage = matched.match === "page" && matched.imageUrl
        ? parsePreviewableUrl(matched.imageUrl)
        : null;
      const pageIcon = matched.iconUrl
        ? parsePreviewableUrl(matched.iconUrl)
        : null;
      if (pageImage) pageImage.hash = "";
      if (pageIcon) pageIcon.hash = "";
      const imageUrl =
        pageImage && pageImage.href !== copiedRequest.href ? pageImage.href : undefined;
      const iconUrl =
        pageIcon && pageIcon.href !== copiedRequest.href ? pageIcon.href : undefined;
      const [image, icon] = await Promise.all([
        fetchImage(
          imageUrl,
          LINK_PREVIEW_LIMITS.imageWidth,
          LINK_PREVIEW_LIMITS.imageHeight,
          LINK_PREVIEW_LIMITS.imageDataUrlChars,
          LINK_PREVIEW_LIMITS.imageBytes,
          currentGeneration,
          false,
        ),
        matched.iconDataUrl
          ? encodeDataIcon(matched.iconDataUrl).then((dataUrl) => ({
              dataUrl,
            }))
          : fetchImage(
              iconUrl,
              LINK_PREVIEW_LIMITS.iconWidth,
              LINK_PREVIEW_LIMITS.iconHeight,
              LINK_PREVIEW_LIMITS.iconDataUrlChars,
              LINK_PREVIEW_LIMITS.iconBytes,
              currentGeneration,
              false,
            ),
      ]);
      const pagePreview = sanitizeLinkPreview({
        url: matched.url,
        ...(matched.title ? { title: matched.title } : {}),
        ...(matched.siteName ? { siteName: matched.siteName } : {}),
        ...(image.dataUrl ? { image: image.dataUrl } : {}),
        ...(icon.dataUrl ? { icon: icon.dataUrl } : {}),
      });
      if (!pagePreview) return null;
      const networkPreview =
        matched.match === "host" ? await resolvePreview(itemId) : null;
      const preview = networkPreview
        ? sanitizeLinkPreview({
            ...networkPreview,
            ...pagePreview,
            title: pagePreview.title || networkPreview.title,
            siteName: pagePreview.siteName || networkPreview.siteName,
            image: pagePreview.image || networkPreview.image,
            icon: pagePreview.icon || networkPreview.icon,
          }) || pagePreview
        : pagePreview;
      await options.repository.saveLinkPreview(itemId, preview).catch(() => undefined);
      return preview;
    } catch {
      return null;
    }
  }

  async function getPreview(itemId: string): Promise<LinkPreview | null> {
    const capture = pendingCaptures.get(itemId);
    const captured = capture ? await capture : null;
    return captured ?? resolvePreview(itemId);
  }

  async function resolvePreview(itemId: string): Promise<LinkPreview | null> {
    if (typeof itemId !== "string" || !itemId.trim() || itemId.length > 512) return null;
    const currentGeneration = generation;
    try {
      const saved = sanitizeLinkPreview(
        await options.repository.getLinkPreview(itemId),
      );
      if (saved) return saved;
      if (!(await requestAllowed(currentGeneration))) return null;
      const ineligibleKey = `clip:${sessionKey(itemId)}`;
      if (await readCache(ineligibleKey, currentGeneration)) return null;
      const payload = await options.repository.getPayload(itemId);
      if (generation !== currentGeneration) return null;
      if (!(await requestAllowed(currentGeneration))) return null;
      if (!payload || payload.type !== "link") {
        await rememberIneligible(ineligibleKey, currentGeneration);
        return null;
      }
      const parsedUrl = parsePreviewableUrl(payload.content);
      if (!parsedUrl) {
        await rememberIneligible(ineligibleKey, currentGeneration);
        return null;
      }
      const url = privacySafePreviewUrl(parsedUrl);
      const cacheKey = url.href;
      cache.delete(ineligibleKey);
      let operation = inFlight.get(cacheKey);
      if (!operation) {
        operation = (async () => {
          const cached = await readCache(cacheKey, currentGeneration);
          if (generation !== currentGeneration) return null;
          if (cached) return cached.preview;
          const loaded = await loadPreview(url, currentGeneration);
          if (generation === currentGeneration)
            await writeCache(cacheKey, loaded.preview, loaded.failure, currentGeneration);
          return loaded.preview;
        })().finally(() => {
          if (inFlight.get(cacheKey) === operation) inFlight.delete(cacheKey);
        });
        inFlight.set(cacheKey, operation);
      }
      const preview = await operation;
      if (preview)
        await options.repository.saveLinkPreview(itemId, preview).catch(() => undefined);
      return preview;
    } catch {
      return null;
    }
  }
  /**
   * Runs after the clip is committed and never delays the commit or its
   * invalidation; `getPreview` for this clip waits for it instead.
   */
  function captureOnLinkCaptured(
    itemId: string,
    context: LinkPagePreviewContext,
  ): Promise<LinkPreview | null> {
    if (
      typeof itemId !== "string" ||
      !itemId.trim() ||
      itemId.length > 512 ||
      context.incognito
    ) {
      return Promise.resolve(null);
    }
    const capture: Promise<LinkPreview | null> = (async () => {
      try {
        const payload = await options.repository.getPayload(itemId);
        if (!payload || payload.type !== "link") return null;
        const matched = matchLinkCaptureToPage(payload.content, context);
        const pagePreview = await capturePagePreview(itemId, context);
        return pagePreview ?? (matched.match === "page" ? null : resolvePreview(itemId));
      } catch {
        return null;
      }
    })().finally(() => {
      if (pendingCaptures.get(itemId) === capture) pendingCaptures.delete(itemId);
    });
    pendingCaptures.set(itemId, capture);
    return capture;
  }


  return { getPreview, capturePagePreview, captureOnLinkCaptured, clearCache };
}

function isCachedPreview(value: unknown): value is CachedPreview {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.url === "string" &&
    typeof candidate.expiresAt === "number" &&
    Number.isFinite(candidate.expiresAt) &&
    (candidate.preview === null || isLinkPreview(candidate.preview))
  );
}

function parseSessionCacheIndex(value: unknown): SessionCacheIndexEntry[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const entries = (value as Record<string, unknown>).entries;
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry): entry is SessionCacheIndexEntry => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
    const candidate = entry as Record<string, unknown>;
    return (
      typeof candidate.key === "string" &&
      candidate.key.startsWith(PREVIEW_CACHE_PREFIX) &&
      candidate.key !== PREVIEW_CACHE_INDEX_KEY &&
      typeof candidate.expiresAt === "number" &&
      Number.isFinite(candidate.expiresAt) &&
      typeof candidate.size === "number" &&
      Number.isFinite(candidate.size) &&
      candidate.size >= 0
    );
  });
}

function serializedSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function sessionCacheSize(entries: readonly SessionCacheIndexEntry[]): number {
  return (
    entries.reduce((total, entry) => total + entry.size, 0) +
    serializedSize({ entries })
  );
}

function isBrowserImageContentType(contentType: string | undefined): boolean {
  return (
    contentType === "image/png" ||
    contentType === "image/jpeg" ||
    contentType === "image/gif" ||
    contentType === "image/webp" ||
    contentType === "image/x-icon" ||
    contentType === "image/vnd.microsoft.icon"
  );
}


function isLinkPreview(value: unknown): value is LinkPreview {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const candidate = value as Record<string, unknown>;
  const normalized = sanitizeLinkPreview(value);
  if (
    !normalized ||
    Object.keys(candidate).some(
      (key) => !["url", "title", "siteName", "image", "icon"].includes(key),
    )
  ) {
    return false;
  }
  return (
    candidate.url === normalized.url &&
    candidate.title === normalized.title &&
    candidate.siteName === normalized.siteName &&
    candidate.image === normalized.image &&
    candidate.icon === normalized.icon
  );
}

function sessionKey(url: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < url.length; index += 1) {
    const code = url.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return `${PREVIEW_CACHE_PREFIX}${first.toString(16)}-${second.toString(16)}`;
}

async function encodeBrowserPreviewImage(
  bytes: Uint8Array,
  maxWidth: number,
  maxHeight: number,
  maxDataUrlChars: number,
): Promise<BrowserEncodedPreviewImage | null> {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined")
    return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as BlobPart]));
    if (!bitmap.width || !bitmap.height) return null;
    const scale = Math.min(1, maxWidth / bitmap.width, maxHeight / bitmap.height);
    let width = Math.max(1, Math.floor(bitmap.width * scale));
    let height = Math.max(1, Math.floor(bitmap.height * scale));
    while (true) {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0, width, height);
      const encodings: Array<{ type: string; qualities: Array<number | undefined> }> = [
        { type: "image/webp", qualities: [0.8, 0.65, 0.5, 0.35] },
        { type: "image/jpeg", qualities: [0.8, 0.6, 0.4] },
        { type: "image/png", qualities: [undefined] },
      ];
      for (const encoding of encodings) {
        for (const quality of encoding.qualities) {
          const blob = await canvas.convertToBlob({
            type: encoding.type,
            ...(quality !== undefined ? { quality } : {}),
          });
          if (!blob.type.startsWith("image/")) continue;
          if (blob.size > Math.floor(maxDataUrlChars * 3 / 4)) continue;
          const base64 = await blobToBase64(blob);
          const dataUrl = `data:${blob.type};base64,${base64}`;
          if (dataUrl.length <= maxDataUrlChars) return { dataUrl, width, height };
        }
      }
      if (width === 1 && height === 1) return null;
      width = Math.max(1, Math.floor(width * 0.75));
      height = Math.max(1, Math.floor(height * 0.75));
    }
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}
