/**
 * Link previews: an optional, network-backed visual for link clips (page
 * title, Open Graph image, site icon) and the always-available local summary
 * the UI falls back to. Previews are requested by clip id: the fetching
 * service (browser background or Electron main) resolves the link from its
 * own history, checks the shared `linkPreviews` setting and the URL, and only
 * then contacts the site. Renderers never name a URL to fetch.
 */
export interface LinkPreview {
  /** The normalized http(s) URL the preview describes. */
  url: string;
  title?: string;
  siteName?: string;
  /** Bounded `data:image/...` URL of the page's preview image. */
  image?: string;
  /** Bounded `data:image/...` URL of the site icon. */
  icon?: string;
}

/** Renderer loader by clip ID; resolves `null` when no saved or permitted network preview is available. */
export type LinkPreviewLoader = (itemId: string) => Promise<LinkPreview | null>;

/** Common resource bounds enforced by both the extension and desktop loaders. */
export const LINK_PREVIEW_LIMITS = {
  htmlBytes: 512 * 1024,
  htmlScanChars: 64 * 1024,
  imageBytes: 4 * 1024 * 1024,
  iconBytes: 256 * 1024,
  timeoutMs: 6_000,
  titleChars: 300,
  siteNameChars: 120,
  imageDataUrlChars: 64 * 1024,
  imageWidth: 640,
  imageHeight: 360,
  iconDataUrlChars: 8 * 1024,
  iconWidth: 64,
  iconHeight: 64,
  sourceImageDimension: 4096,
  sourceImagePixels: 16_000_000,
  sessionCacheBytes: 4 * 1024 * 1024,
  savedPreviewBytes: 3 * 1024 * 1024,
  cacheEntries: 200,
} as const;

/** Bounded page-DOM hints attached transiently to a copied link message. */
export interface LinkPagePreviewHints {
  pageUrl: string;
  canonicalUrl?: string;
  ogUrl?: string;
  title?: string;
  siteName?: string;
  imageUrl?: string;
  iconUrl?: string;
}

/** Trusted tab metadata combined with validated DOM hints in the background. */
export interface LinkPagePreviewContext extends Partial<LinkPagePreviewHints> {
  tabUrl?: string;
  tabTitle?: string;
  tabFavIconUrl?: string;
  incognito?: boolean;
}

export interface MatchedPagePreview {
  match: "page" | "host";
  url: string;
  title?: string;
  siteName?: string;
  imageUrl?: string;
  iconUrl?: string;
  iconDataUrl?: string;
}

/** Page metadata before optional remote images are decoded and bounded. */
export interface LinkPreviewMetadata {
  title?: string;
  siteName?: string;
  imageUrl?: string;
  iconUrls: string[];
}

/**
 * Only public, default-port web URLs may be fetched for previews. This is a
 * network boundary: renderers supply clip IDs, never arbitrary URLs.
 */
export function parsePreviewableUrl(text: string): URL | null {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    return null;
  }

  let hostname = url.hostname.toLowerCase();
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    hostname = hostname.slice(1, -1);
    const address = parseIpv6(hostname);
    if (!address || isBlockedIpv6(address)) return null;
    return url;
  }

  hostname = hostname.replace(/\.$/, "");
  if (
    hostname === "localhost" ||
    [".local", ".localhost", ".localdomain", ".internal", ".lan", ".home.arpa"].some(
      (suffix) => hostname.endsWith(suffix),
    )
  ) {
    return null;
  }
  const ipv4 = parseIpv4(hostname);
  if (ipv4) return isBlockedIpv4(ipv4) ? null : url;
  if (!hostname.includes(".")) return null;
  return url;
}

/** True for non-routable addresses returned by a DNS resolver. */
export function isBlockedIpAddress(address: string): boolean {
  const ipv4 = parseIpv4(address);
  if (ipv4) return isBlockedIpv4(ipv4);
  const ipv6 = parseIpv6(address);
  return !ipv6 || isBlockedIpv6(ipv6);
}

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "code",
  "key",
  "sig",
  "signature",
  "otp",
  "reset",
  "verify",
  "verification",
  "magic",
  "auth",
  "session",
  "unsubscribe",
  "confirm",
  "invite",
]);

/** Sensitive one-time URLs are previewed from their origin root, never as copied. */
export function privacySafePreviewUrl(url: URL): URL {
  const hasSensitiveQuery = [...url.searchParams.keys()].some((key) =>
    SENSITIVE_QUERY_KEYS.has(key.toLowerCase()),
  );
  const hasOpaquePathToken = url.pathname.split("/").some(
    (segment) =>
      segment.length >= 24 &&
      /\d/.test(segment) &&
      /^[A-Za-z0-9_-]+$/.test(segment),
  );
  return hasSensitiveQuery || hasOpaquePathToken
    ? new URL(`${url.origin}/`)
    : new URL(url.href);
}

/** Extracts bounded metadata without a DOM or backtracking over untrusted HTML. */
export function extractLinkMetadata(
  html: string,
  pageUrl: string | URL,
): LinkPreviewMetadata {
  let base: URL;
  try {
    base = new URL(pageUrl instanceof URL ? pageUrl.href : pageUrl);
  } catch {
    return { iconUrls: [] };
  }
  const boundedHtml = html.slice(0, LINK_PREVIEW_LIMITS.htmlScanChars);
  const lowerHtml = boundedHtml.toLowerCase();
  const closingHead = lowerHtml.indexOf("</head");
  const scanLimit = closingHead < 0 ? boundedHtml.length : closingHead;
  const result: LinkPreviewMetadata = { iconUrls: [] };
  const meta = new Map<string, string>();
  const icons: Array<{ url: string; size: number | null; index: number }> = [];
  let titleText: string | undefined;
  let cursor = 0;
  let iconIndex = 0;

  while (cursor < scanLimit) {
    const tag = nextHtmlTag(boundedHtml, cursor, scanLimit);
    if (!tag) break;
    cursor = tag.end;
    if (tag.closing) continue;

    if (tag.name === "meta") {
      const attrs = parseTagAttributes(tag.raw);
      const key = (attrs.property || attrs.name || "").trim().toLowerCase();
      const value = cleanMetadataText(attrs.content ?? "", LINK_PREVIEW_LIMITS.titleChars);
      if (key && value && !meta.has(key)) meta.set(key, value);
      continue;
    }

    if (tag.name === "link") {
      const attrs = parseTagAttributes(tag.raw);
      const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
      const type = (attrs.type ?? "").toLowerCase();
      if (
        !rel.includes("icon") &&
        !rel.includes("apple-touch-icon") &&
        !rel.includes("apple-touch-icon-precomposed")
      ) {
        continue;
      }
      if (type.includes("svg")) continue;
      const safe = resolveSafeAsset(attrs.href, base);
      if (!safe || isSvgPath(safe)) continue;
      icons.push({
        url: safe,
        size: parseDeclaredIconSize(attrs.sizes),
        index: iconIndex++,
      });
      continue;
    }

    if (tag.name === "title" && titleText === undefined) {
      const closingTitle = findClosingTag(boundedHtml, tag.end, scanLimit, "title");
      const titleEnd = closingTitle?.start ?? scanLimit;
      titleText = stripHtmlTags(boundedHtml.slice(tag.end, titleEnd));
      cursor = closingTitle?.end ?? scanLimit;
    }
  }

  const title =
    meta.get("og:title") ||
    meta.get("twitter:title") ||
    cleanMetadataText(
      decodeHtmlEntities(titleText ?? ""),
      LINK_PREVIEW_LIMITS.titleChars,
    );
  const siteName = cleanMetadataText(
    meta.get("og:site_name") ?? "",
    LINK_PREVIEW_LIMITS.siteNameChars,
  );
  if (title) result.title = title;
  if (siteName) result.siteName = siteName;

  for (const key of [
    "og:image:secure_url",
    "og:image",
    "twitter:image",
    "twitter:image:src",
  ]) {
    const safe = resolveSafeAsset(meta.get(key), base);
    if (safe) {
      result.imageUrl = safe;
      break;
    }
  }

  icons.sort((a, b) => {
    const rankA = a.size === null ? 1 : a.size <= 192 ? 0 : 2;
    const rankB = b.size === null ? 1 : b.size <= 192 ? 0 : 2;
    return (
      rankA - rankB ||
      (rankA === 0 ? (b.size ?? 0) - (a.size ?? 0) : a.index - b.index) ||
      a.index - b.index
    );
  });
  for (const icon of icons) {
    if (!result.iconUrls.includes(icon.url)) result.iconUrls.push(icon.url);
  }
  const favicon = resolveSafeAsset("/favicon.ico", base);
  if (favicon && !result.iconUrls.includes(favicon)) result.iconUrls.push(favicon);
  return result;
}

/** Sanitizes page hints crossing from a content script into the background. */
export function sanitizeLinkPageHints(value: unknown): LinkPagePreviewHints | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const source = value as Record<string, unknown>;
  const pageUrl = safePageUrl(source.pageUrl);
  if (!pageUrl) return null;
  const canonicalUrl = safePageUrl(source.canonicalUrl);
  const ogUrl = safePageUrl(source.ogUrl);
  const imageUrl = safePageUrl(source.imageUrl);
  const iconUrl = safePageUrl(source.iconUrl);
  const title = boundedPageText(source.title, LINK_PREVIEW_LIMITS.titleChars);
  const siteName = boundedPageText(
    source.siteName,
    LINK_PREVIEW_LIMITS.siteNameChars,
  );
  return {
    pageUrl,
    ...(canonicalUrl ? { canonicalUrl } : {}),
    ...(ogUrl ? { ogUrl } : {}),
    ...(title ? { title } : {}),
    ...(siteName ? { siteName } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...(iconUrl ? { iconUrl } : {}),
  };
}

/** Resolves only same-page metadata or a same-host favicon from captured context. */
export function matchLinkCaptureToPage(
  copiedUrl: string,
  context: LinkPagePreviewContext,
): MatchedPagePreview | { match: "none" } {
  if (context.incognito) return { match: "none" };
  const copied = parsePreviewableUrl(copiedUrl);
  const contextUrl = safePageUrl(context.tabUrl || context.pageUrl);
  if (!copied || !contextUrl) return { match: "none" };

  const page = new URL(contextUrl);
  const hints = sanitizeLinkPageHints(context);
  const samePage =
    samePageUrl(copied, page) ||
    Boolean(
      hints &&
        [hints.canonicalUrl, hints.ogUrl].some(
          (candidate) => candidate && samePageUrl(copied, new URL(candidate)),
        ),
    );
  const sameHost = copied.hostname.toLowerCase() === page.hostname.toLowerCase();
  if (!samePage && !sameHost) return { match: "none" };

  const icon = safeTabIcon(context.tabFavIconUrl) || hints?.iconUrl;
  const iconFields = icon
    ? isImageDataUrl(icon)
      ? { iconDataUrl: icon }
      : { iconUrl: icon }
    : {};
  if (!samePage) return { match: "host", url: privacySafePreviewUrl(copied).href, ...iconFields };

  const title =
    boundedPageText(hints?.title, LINK_PREVIEW_LIMITS.titleChars) ||
    boundedPageText(context.tabTitle, LINK_PREVIEW_LIMITS.titleChars);
  const siteName = boundedPageText(
    hints?.siteName,
    LINK_PREVIEW_LIMITS.siteNameChars,
  );
  const imageUrl = hints?.imageUrl;
  return {
    match: "page",
    url: privacySafePreviewUrl(copied).href,
    ...(title ? { title } : {}),
    ...(siteName ? { siteName } : {}),
    ...(imageUrl ? { imageUrl } : {}),
    ...iconFields,
  };
}

/** Validates persisted previews at the storage boundary. */
export function sanitizeLinkPreview(value: unknown): LinkPreview | null {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const source = value as Record<string, unknown>;
  const parsedUrl = typeof source.url === "string" ? parsePreviewableUrl(source.url) : null;
  if (!parsedUrl) return null;
  const title = boundedPageText(source.title, LINK_PREVIEW_LIMITS.titleChars);
  const siteName = boundedPageText(
    source.siteName,
    LINK_PREVIEW_LIMITS.siteNameChars,
  );
  const image =
    typeof source.image === "string" &&
    source.image.length <= LINK_PREVIEW_LIMITS.imageDataUrlChars &&
    isImageDataUrl(source.image)
      ? source.image
      : undefined;
  const icon =
    typeof source.icon === "string" &&
    source.icon.length <= LINK_PREVIEW_LIMITS.iconDataUrlChars &&
    isImageDataUrl(source.icon)
      ? source.icon
      : undefined;
  if (!title && !siteName && !image && !icon) return null;
  return {
    url: privacySafePreviewUrl(parsedUrl).href,
    ...(title ? { title } : {}),
    ...(siteName ? { siteName } : {}),
    ...(image ? { image } : {}),
    ...(icon ? { icon } : {}),
  };
}

function safePageUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  return parsePreviewableUrl(value)?.href;
}

function boundedPageText(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return cleanMetadataText(value, limit);
}

function isImageDataUrl(value: string): boolean {
  return /^data:image\/(?:png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon);base64,[a-z\d+/]+={0,2}$/i.test(
    value,
  );
}

function safeTabIcon(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > LINK_PREVIEW_LIMITS.iconDataUrlChars)
    return undefined;
  if (isImageDataUrl(value)) return value;
  return safePageUrl(value);
}

function samePageUrl(left: URL, right: URL): boolean {
  const leftPath = left.pathname.replace(/\/+$/, "") || "/";
  const rightPath = right.pathname.replace(/\/+$/, "") || "/";
  return (
    left.origin === right.origin &&
    leftPath === rightPath &&
    left.search === right.search
  );
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  copy: "©",
  gt: ">",
  hellip: "…",
  ldquo: "“",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  nbsp: " ",
  ndash: "–",
  quot: '"',
  rdquo: "”",
  reg: "®",
  rsquo: "’",
  trade: "™",
};

function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#(?:x[\da-f]{1,8}|\d{1,10})|[a-z][a-z\d]+);/gi,
    (entity, name: string) => {
      if (name[0] === "#") {
        const hex = name[1]?.toLowerCase() === "x";
        const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
          return "\uFFFD";
        return String.fromCodePoint(code);
      }
      return HTML_ENTITIES[name.toLowerCase()] ?? entity;
    },
  );
}


function cleanMetadataText(value: string, maxChars: number): string | undefined {
  const text = value.replace(/\s+/gu, " ").trim();
  if (!text) return undefined;
  return text.slice(0, maxChars);
}

interface HtmlTagToken {
  name: string;
  closing: boolean;
  start: number;
  end: number;
  raw: string;
}

function nextHtmlTag(
  html: string,
  cursor: number,
  limit: number,
): HtmlTagToken | null {
  while (cursor < limit) {
    const start = html.indexOf("<", cursor);
    if (start < 0 || start >= limit) return null;
    if (html.startsWith("<!--", start)) {
      const commentEnd = html.indexOf("-->", start + 4);
      if (commentEnd < 0 || commentEnd + 3 > limit) return null;
      cursor = commentEnd + 3;
      continue;
    }
    const close = findHtmlTagEnd(html, start, limit);
    if (close < 0) return null;
    let position = start + 1;
    let closing = false;
    if (html[position] === "/") {
      closing = true;
      position += 1;
    }
    while (position < close && isHtmlSpace(html[position]!)) position += 1;
    const nameStart = position;
    while (position < close && isTagNameCharacter(html[position]!)) position += 1;
    if (position === nameStart) {
      cursor = close + 1;
      continue;
    }
    const nameLength = position - nameStart;
    return {
      name: nameLength <= 32 ? html.slice(nameStart, position).toLowerCase() : "",
      closing,
      start,
      end: close + 1,
      raw: html.slice(start, close + 1),
    };
  }
  return null;
}

function findHtmlTagEnd(html: string, start: number, limit: number): number {
  let quote = "";
  for (let cursor = start + 1; cursor < limit; cursor += 1) {
    const character = html[cursor]!;
    if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return cursor;
    }
  }
  return -1;
}

function isHtmlSpace(character: string): boolean {
  return character === " " || character === "\t" || character === "\n" ||
    character === "\r" || character === "\f";
}

function isTagNameCharacter(character: string): boolean {
  const code = character.charCodeAt(0);
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    character === ":" ||
    character === "-" ||
    character === "_"
  );
}

function findClosingTag(
  html: string,
  cursor: number,
  limit: number,
  name: string,
): HtmlTagToken | null {
  while (cursor < limit) {
    const tag = nextHtmlTag(html, cursor, limit);
    if (!tag) return null;
    if (tag.closing && tag.name === name) return tag;
    cursor = tag.end;
  }
  return null;
}

function stripHtmlTags(value: string): string {
  let result = "";
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf("<", cursor);
    if (start < 0) return result + value.slice(cursor);
    const end = findHtmlTagEnd(value, start, value.length);
    if (end < 0) return result + value.slice(cursor);
    result += value.slice(cursor, start);
    cursor = end + 1;
  }
  return result;
}

function parseTagAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = Object.create(null) as Record<string, string>;
  const limit = tag.length - 1;
  let cursor = 1;
  if (tag[cursor] === "/") cursor += 1;
  while (cursor < limit && isHtmlSpace(tag[cursor]!)) cursor += 1;
  while (cursor < limit && isTagNameCharacter(tag[cursor]!)) cursor += 1;
  while (cursor < limit) {
    while (cursor < limit && (isHtmlSpace(tag[cursor]!) || tag[cursor] === "/"))
      cursor += 1;
    const nameStart = cursor;
    while (
      cursor < limit &&
      !isHtmlSpace(tag[cursor]!) &&
      tag[cursor] !== "=" &&
      tag[cursor] !== "/"
    ) {
      cursor += 1;
    }
    if (cursor === nameStart) {
      cursor += 1;
      continue;
    }
    const name = tag.slice(nameStart, cursor).toLowerCase();
    while (cursor < limit && isHtmlSpace(tag[cursor]!)) cursor += 1;
    let value = "";
    if (tag[cursor] === "=") {
      cursor += 1;
      while (cursor < limit && isHtmlSpace(tag[cursor]!)) cursor += 1;
      const quote = tag[cursor] === '"' || tag[cursor] === "'" ? tag[cursor]! : "";
      if (quote) {
        cursor += 1;
        const valueStart = cursor;
        while (cursor < limit && tag[cursor] !== quote) cursor += 1;
        value = tag.slice(valueStart, cursor);
        if (cursor < limit) cursor += 1;
      } else {
        const valueStart = cursor;
        while (cursor < limit && !isHtmlSpace(tag[cursor]!)) cursor += 1;
        value = tag.slice(valueStart, cursor);
      }
    }
    if (!Object.prototype.hasOwnProperty.call(attributes, name))
      attributes[name] = decodeHtmlEntities(value);
  }
  return attributes;
}

function isSvgPath(value: string): boolean {
  try {
    return new URL(value).pathname.toLowerCase().endsWith(".svg");
  } catch {
    return false;
  }
}

function resolveSafeAsset(value: string | undefined, base: URL): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const resolved = parsePreviewableUrl(new URL(value.trim(), base).href);
    return resolved?.href;
  } catch {
    return undefined;
  }
}

function parseDeclaredIconSize(value: string | undefined): number | null {
  if (!value) return null;
  let largest = 0;
  for (const candidate of value.toLowerCase().split(/\s+/)) {
    const match = /^(\d+)x(\d+)$/.exec(candidate);
    if (!match) continue;
    const size = Math.max(Number(match[1]), Number(match[2]));
    if (size > largest) largest = size;
  }
  return largest || null;
}

function parseIpv4(hostname: string): [number, number, number, number] | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return null;
  const octets = hostname.split(".").map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) return null;
  return octets as [number, number, number, number];
}

function inIpv4Range(
  [a, b, c]: [number, number, number, number],
  network: readonly [number, number, number],
  prefix: number,
): boolean {
  if (prefix === 8) return a === network[0];
  if (prefix === 10) return a === network[0] && (b & 0xc0) === network[1];
  if (prefix === 12)
    return a === network[0] && b >= network[1] && b <= network[2];
  if (prefix === 15)
    return a === network[0] && b >= network[1] && b < network[1] + 2;
  if (prefix === 16) return a === network[0] && b === network[1];
  if (prefix === 24) return a === network[0] && b === network[1] && c === network[2];
  return false;
}

function isBlockedIpv4(address: [number, number, number, number]): boolean {
  const ranges: ReadonlyArray<{
    network: readonly [number, number, number];
    prefix: number;
  }> = [
    { network: [0, 0, 0], prefix: 8 }, // "this" network
    { network: [10, 0, 0], prefix: 8 },
    { network: [100, 64, 127], prefix: 10 }, // carrier-grade NAT
    { network: [127, 0, 0], prefix: 8 },
    { network: [169, 254, 0], prefix: 16 },
    { network: [172, 16, 31], prefix: 12 },
    { network: [192, 0, 0], prefix: 24 },
    { network: [192, 0, 2], prefix: 24 },
    { network: [192, 88, 99], prefix: 24 },
    { network: [192, 168, 0], prefix: 16 },
    { network: [198, 18, 0], prefix: 15 },
    { network: [198, 51, 100], prefix: 24 },
    { network: [203, 0, 113], prefix: 24 },
  ];
  return (
    address[0] >= 224 ||
    ranges.some(({ network, prefix }) => inIpv4Range(address, network, prefix))
  );
}

function parseIpv6(hostname: string): number[] | null {
  let source = hostname.toLowerCase();
  const lastColon = source.lastIndexOf(":");
  if (source.includes(".")) {
    const ipv4 = parseIpv4(source.slice(lastColon + 1));
    if (!ipv4) return null;
    source =
      source.slice(0, lastColon + 1) +
      (((ipv4[0] << 8) | ipv4[1]).toString(16)) +
      ":" +
      (((ipv4[2] << 8) | ipv4[3]).toString(16));
  }
  if ((source.match(/::/g) ?? []).length > 1) return null;
  const compressed = source.includes("::");
  const [leftText = "", rightText = ""] = compressed ? source.split("::") : [source, ""];
  const left = leftText ? leftText.split(":") : [];
  const right = rightText ? rightText.split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((compressed && missing < 1) || (!compressed && missing !== 0)) return null;
  const parts = [
    ...left,
    ...Array(compressed ? missing : 0).fill("0"),
    ...right,
  ];
  if (parts.length !== 8 || parts.some((part) => !/^[\da-f]{1,4}$/.test(part)))
    return null;
  return parts.map((part) => Number.parseInt(part, 16));
}

function ipv4FromIpv6(
  address: readonly number[],
  start: number,
): [number, number, number, number] {
  return [
    address[start]! >> 8,
    address[start]! & 0xff,
    address[start + 1]! >> 8,
    address[start + 1]! & 0xff,
  ];
}

function isBlockedIpv6(address: readonly number[]): boolean {
  const allZero = address.every((part) => part === 0);
  const loopback = address.slice(0, 7).every((part) => part === 0) && address[7] === 1;
  if (allZero || loopback) return true;
  if ((address[0]! & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7
  if ((address[0]! & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((address[0]! & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
  if ((address[0]! & 0xff00) === 0xff00) return true; // multicast
  if (address[0] === 0x2001 && address[1] === 0x0db8) return true; // documentation

  const mapped = address.slice(0, 5).every((part) => part === 0) && address[5] === 0xffff;
  const compatible = address.slice(0, 6).every((part) => part === 0);
  const sixToFour = address[0] === 0x2002;
  const nat64 =
    address[0] === 0x0064 &&
    address[1] === 0xff9b &&
    address.slice(2, 6).every((part) => part === 0);
  if (mapped || compatible) return isBlockedIpv4(ipv4FromIpv6(address, 6));
  if (sixToFour) return isBlockedIpv4(ipv4FromIpv6(address, 1));
  if (nat64) return isBlockedIpv4(ipv4FromIpv6(address, 6));
  return false;
}



/** Local, network-free description of a link used for its fallback tile. */
export interface LinkTargetSummary {
  /** Hostname without a leading `www.`; the raw text when it is not a URL. */
  host: string;
  /** Decoded path and query without the leading slash; empty for the root. */
  path: string;
  /** One uppercase letter naming the site (second-level label initial). */
  monogram: string;
  /** Stable 0-359 hue derived from the host, for the tile tint. */
  hue: number;
}

export function describeLinkTarget(value: string): LinkTargetSummary {
  const text = value.trim();
  let host = text;
  let path = "";
  try {
    const url = new URL(text);
    host = url.hostname.replace(/^www\./i, "") || text;
    const rawPath = `${url.pathname}${url.search}`.replace(/^\/+/, "");
    try {
      path = decodeURI(rawPath);
    } catch {
      path = rawPath;
    }
  } catch {
    // Not a URL: the tile names the text itself.
  }
  const labels = host.split(".").filter(Boolean);
  const siteLabel = labels.length >= 2 ? labels[labels.length - 2] : labels[0] || "";
  const monogram = (siteLabel.match(/[\p{L}\p{N}]/u)?.[0] || "#").toUpperCase();
  let hash = 0;
  for (const char of host) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return { host, path, monogram, hue: hash % 360 };
}
