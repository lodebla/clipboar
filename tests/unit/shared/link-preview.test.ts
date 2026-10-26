import { describe, expect, it } from "vitest";
import {
  LINK_PREVIEW_LIMITS,
  extractLinkMetadata,
  isBlockedIpAddress,
  parsePreviewableUrl,
  privacySafePreviewUrl,
  matchLinkCaptureToPage,
  sanitizeLinkPageHints,
  type LinkPagePreviewContext,
} from "../../../src/shared/link-preview";

describe("parsePreviewableUrl", () => {
  it.each([
    "http://localhost/",
    "http://127.0.0.1/",
    "http://10.0.0.1/",
    "http://172.16.0.1/",
    "http://192.168.1.1/",
    "http://169.254.10.20/",
    "http://100.64.0.1/",
    "http://localhost.localdomain/",
    "http://printer/",
    "http://100.127.255.255/",
    "http://172.31.255.255/",
    "http://198.18.0.1/",
    "http://[::ffff:127.0.0.1]/",
    "http://[64:ff9b::7f00:1]/",
    "http://device.local/",
    "http://host.localhost/",
    "http://service.internal/",
    "http://nas.lan/",
    "http://router.home.arpa/",
    "http://user:pass@example.com/",
    "http://example.com:8080/",
    "http://[::1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[fec0::1]/",
  ])("rejects ineligible URL %s", (text) => {
    expect(parsePreviewableUrl(text)).toBeNull();
  });

  it.each([
    ["https://example.com/path?q=1", "https://example.com/path?q=1"],
    ["http://example.com:80/", "http://example.com/"],
    ["https://example.com:443/", "https://example.com/"],
    ["https://www.example.co.uk/", "https://www.example.co.uk/"],
    ["https://[2606:4700:4700::1111]/", "https://[2606:4700:4700::1111]/"],
    ["http://100.128.0.1/", "http://100.128.0.1/"],
    ["http://172.32.0.1/", "http://172.32.0.1/"],
    ["http://198.20.0.1/", "http://198.20.0.1/"],
  ])("accepts public URL %s", (text, expected) => {
    expect(parsePreviewableUrl(text)?.href).toBe(expected);
  });

  it("publishes the resource bounds used by both fetchers", () => {
    expect(LINK_PREVIEW_LIMITS).toEqual({
      htmlBytes: 512 * 1024,
      htmlScanChars: 64 * 1024,
      imageBytes: 4 * 1024 * 1024,
      iconBytes: 256 * 1024,
      timeoutMs: 6000,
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
    });
  });
});

describe("extractLinkMetadata", () => {
  const page = new URL("https://example.com/articles/start");

  it("handles reordered attributes, entities and relative image and icon URLs", () => {
    const metadata = extractLinkMetadata(
      '<meta content="  A &amp; B   story  " property="og:title">' +
        '<meta name="twitter:title" content="ignored">' +
        '<meta content="Example &amp; Co" property="og:site_name">' +
        '<meta content="../images/hero.png?size=1&amp;x=2" property="og:image">' +
        '<link sizes="32x32" href="/small.png" rel="icon">' +
        '<link rel="apple-touch-icon" href="/touch.png" sizes="180x180">' +
        '<link href="/large.png" sizes="256x256" rel="icon">',
      page,
    );

    expect(metadata).toEqual({
      title: "A & B story",
      siteName: "Example & Co",
      imageUrl: "https://example.com/images/hero.png?size=1&x=2",
      iconUrls: [
        "https://example.com/touch.png",
        "https://example.com/small.png",
        "https://example.com/large.png",
        "https://example.com/favicon.ico",
      ],
    });
  });

  it("falls back from social titles to title and then to the safe page favicon", () => {
    expect(extractLinkMetadata("<title>  Plain &quot;Title&quot; </title>", page)).toEqual({
      title: 'Plain "Title"',
      iconUrls: ["https://example.com/favicon.ico"],
    });
    expect(extractLinkMetadata("<html><body>none</body></html>", page)).toEqual({
      iconUrls: ["https://example.com/favicon.ico"],
    });
  });

  it("ignores unsafe image and icon origins and bounds extracted text", () => {
    const metadata = extractLinkMetadata(
      `<meta property="og:title" content="${"x".repeat(400)}">` +
        '<meta property="og:image" content="http://127.0.0.1/image.png">' +
        '<link rel="icon" href="http://localhost/icon.png">',
      page,
    );
    expect(metadata).toEqual({
      title: "x".repeat(LINK_PREVIEW_LIMITS.titleChars),
      iconUrls: ["https://example.com/favicon.ico"],
    });
  });

  it("prefers Open Graph image metadata and twitter image src as a fallback", () => {
    expect(
      extractLinkMetadata(
        '<meta name="twitter:image:src" content="/twitter.png">',
        page,
      ).imageUrl,
    ).toBe("https://example.com/twitter.png");
    expect(
      extractLinkMetadata(
        '<meta property="og:image:secure_url" content="/secure.jpg">' +
          '<meta property="og:image" content="/plain.jpg">',
        page,
      ).imageUrl,
    ).toBe("https://example.com/secure.jpg");
  });
  it("skips SVG icons and keeps an ordered raster fallback list", () => {
    expect(
      extractLinkMetadata(
        '<link rel="icon" type="image/svg+xml" href="/vector.svg">' +
          '<link rel="icon" href="/small.png" sizes="32x32">' +
          '<link rel="icon" href="/large.jpg" sizes="180x180">' +
          '<link rel="icon" href="/other.svg?size=32" sizes="64x64">',
        page,
      ).iconUrls,
    ).toEqual([
      "https://example.com/large.jpg",
      "https://example.com/small.png",
      "https://example.com/favicon.ico",
    ]);
  });

  it("ignores metadata after the head and stays linear on malformed tag runs", () => {
    const headOnly = extractLinkMetadata(
      '<head><meta property="og:title" content="Head"></head>' +
        '<body><meta property="og:title" content="Body"></body>',
      page,
    );
    expect(headOnly.title).toBe("Head");

    const pathological = "<meta".repeat(100_000);
    const startedAt = performance.now();
    const parsed = extractLinkMetadata(pathological, page);
    expect(performance.now() - startedAt).toBeLessThan(200);
    expect(parsed).toEqual({ iconUrls: ["https://example.com/favicon.ico"] });
  });
});

describe("preview URL privacy helpers", () => {
  it.each([
    ["https://example.com/reset?token=secret", "https://example.com/"],
    [
      "https://example.com/verify/abC_def-12345678901234567890",
      "https://example.com/",
    ],
    [
      "https://example.com/articles/start?lang=en",
      "https://example.com/articles/start?lang=en",
    ],
  ])("normalizes sensitive URL %s", (value, expected) => {
    expect(privacySafePreviewUrl(new URL(value)).href).toBe(expected);
  });

  it("blocks resolved private addresses and accepts public addresses", () => {
    expect(isBlockedIpAddress("127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("2606:4700:4700::1111")).toBe(false);
    expect(isBlockedIpAddress("93.184.216.34")).toBe(false);
  });
});

describe("page-context link previews", () => {
  const context: LinkPagePreviewContext = {
    pageUrl: "https://example.com/story/?source=copy#section",
    canonicalUrl: "https://example.com/story?source=copy",
    ogUrl: "https://example.com/story?source=copy",
    title: "  A copied story  ",
    siteName: "Example News",
    imageUrl: "https://cdn.example.com/hero.png",
    iconUrl: "https://example.com/favicon.png",
    tabTitle: "A copied story from the tab",
    tabFavIconUrl: "https://example.com/tab-icon.png",
  };

  it("matches the active page while ignoring fragments and trailing slashes", () => {
    expect(
      matchLinkCaptureToPage(
        "https://example.com/story?source=copy#copied",
        context,
      ),
    ).toMatchObject({
      match: "page",
      title: "A copied story",
      siteName: "Example News",
      imageUrl: "https://cdn.example.com/hero.png",
      iconUrl: "https://example.com/tab-icon.png",
    });
  });

  it("accepts canonical and Open Graph URLs but exposes only an icon for host-only matches", () => {
    expect(
      matchLinkCaptureToPage("https://example.com/story?source=copy", {
        ...context,
        pageUrl: "https://example.com/redirected",
      }).match,
    ).toBe("page");
    expect(
      matchLinkCaptureToPage("https://example.com/other", context),
    ).toMatchObject({ match: "host", iconUrl: "https://example.com/tab-icon.png" });
    expect(
      matchLinkCaptureToPage("https://other.example/story", context),
    ).toEqual({ match: "none" });
  });

  it("rejects incognito and unsafe URLs and bounds untrusted page hints", () => {
    expect(
      matchLinkCaptureToPage("https://example.com/story", {
        ...context,
        incognito: true,
      }),
    ).toEqual({ match: "none" });
    expect(
      matchLinkCaptureToPage("http://127.0.0.1/private", context),
    ).toEqual({ match: "none" });
    expect(
      sanitizeLinkPageHints({
        pageUrl: "https://example.com/",
        title: "x".repeat(500),
        siteName: "y".repeat(200),
        imageUrl: "http://127.0.0.1/image.png",
        iconUrl: "javascript:alert(1)",
        canonicalUrl: "https://example.com/canonical",
      }),
    ).toEqual({
      pageUrl: "https://example.com/",
      canonicalUrl: "https://example.com/canonical",
      title: "x".repeat(300),
      siteName: "y".repeat(120),
    });
  });
});
