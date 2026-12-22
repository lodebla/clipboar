import { describe, expect, it } from "vitest";
import {
  parseLinkPreviewRequest,
  parseLinkPreviewResponse,
} from "../../../src/desktop-bridge/validation";
import { LINK_PREVIEW_LIMITS } from "../../../src/shared/link-preview";

describe("link preview IPC validation", () => {
  it("accepts only a non-empty bounded item ID request", () => {
    expect(parseLinkPreviewRequest({ itemId: "clip-1" })).toEqual({ itemId: "clip-1" });
    expect(parseLinkPreviewRequest({ itemId: "   " })).toBeNull();
    expect(parseLinkPreviewRequest({ itemId: "x".repeat(513) })).toBeNull();
    expect(parseLinkPreviewRequest({ itemId: "clip-1", url: "https://example.com" })).toBeNull();
    expect(parseLinkPreviewRequest(null)).toBeNull();
  });

  it("accepts null and bounded preview response fields", () => {
    expect(parseLinkPreviewResponse(null)).toBeNull();
    expect(
      parseLinkPreviewResponse({
        url: "https://example.com/",
        title: "Example",
        image: "data:image/webp;base64,AA==",
        icon: "data:image/x-icon;base64,AA==",
      }),
    ).toEqual({
      url: "https://example.com/",
      title: "Example",
      image: "data:image/webp;base64,AA==",
      icon: "data:image/x-icon;base64,AA==",
    });
  });

  it("rejects malformed, oversized, or SVG image and icon response data", () => {
    expect(parseLinkPreviewResponse({ url: "" })).toBeUndefined();
    expect(parseLinkPreviewResponse({ url: "https://example.com/", extra: true })).toBeUndefined();
    expect(parseLinkPreviewResponse({ url: "http://127.0.0.1/" })).toBeUndefined();
    expect(parseLinkPreviewResponse({ url: "http://example.com:80/" })).toBeUndefined();
    expect(
      parseLinkPreviewResponse({
        url: "https://example.com/",
        title: "x".repeat(LINK_PREVIEW_LIMITS.titleChars + 1),
      }),
    ).toBeUndefined();
    expect(
      parseLinkPreviewResponse({
        url: "https://example.com/",
        siteName: "x".repeat(LINK_PREVIEW_LIMITS.siteNameChars + 1),
      }),
    ).toBeUndefined();
    expect(
      parseLinkPreviewResponse({
        url: "https://example.com/",
        image: `data:image/png;base64,${"A".repeat(96 * 1024)}`,
      }),
    ).toBeUndefined();
    expect(
      parseLinkPreviewResponse({
        url: "https://example.com/",
        image: "data:image/svg+xml;base64,PHN2Zz4=",
      }),
    ).toBeUndefined();
    expect(
      parseLinkPreviewResponse({
        url: "https://example.com/",
        icon: "data:image/svg+xml;base64,PHN2Zz4=",
      }),
    ).toBeUndefined();
  });
});
