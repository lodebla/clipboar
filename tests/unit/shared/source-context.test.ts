import { describe, expect, it } from "vitest";
import { createSourceContext } from "../../../src/shared/source-context";

describe("source context", () => {
  it("stores only normalized page metadata, not the page URL", () => {
    const context = createSourceContext({
      hostname: "Example.COM",
      protocol: "https:",
      pageTitle: "  Example   page  ",
      faviconHref: "/favicon.ico",
      baseUrl: "https://example.com/private/path?token=secret",
    });

    expect(context).toEqual({
      domain: "example.com",
      pageTitle: "Example page",
      faviconUrl: "https://example.com/favicon.ico",
    });
    expect(context).not.toHaveProperty("url");
  });

  it("limits title and favicon lengths", () => {
    const context = createSourceContext({
      hostname: "example.com",
      pageTitle: "x".repeat(300),
      faviconHref: "data:image/png;base64," + "a".repeat(3000),
    });

    if (!context) throw new Error("Expected normalized source context");
    expect(context.pageTitle).toHaveLength(160);
    expect(context.faviconUrl).toBeUndefined();
  });

  it("uses safe fallbacks and rejects unsupported favicon protocols", () => {
    expect(createSourceContext({ protocol: "file:", pageTitle: "" })).toEqual({
      domain: "local-file",
      pageTitle: "local-file",
    });
    const context = createSourceContext({
      hostname: "example.com",
      faviconHref: "javascript:alert(1)",
      baseUrl: "https://example.com",
    });
    if (!context) throw new Error("Expected normalized source context");
    expect(context.faviconUrl).toBeUndefined();
  });
});
