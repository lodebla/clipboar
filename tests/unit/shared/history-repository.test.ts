import { describe, expect, it } from "vitest";
import {
  createHistoryCatalogEntry,
  HISTORY_CATALOG_PREVIEW_LENGTH,
} from "../../../src/shared/history-repository";
import type { ClipboardItem } from "../../../src/shared/types";

function item(overrides: Partial<ClipboardItem> = {}): ClipboardItem {
  return {
    id: "one",
    timestamp: 1,
    type: "text",
    content: "alpha",
    isPinned: false,
    source: "extension",
    ...overrides,
  };
}

describe("history repository contracts", () => {
  it("keeps original image bytes out of catalog entries", () => {
    const entry = createHistoryCatalogEntry(
      item({ type: "image", content: "data:image/png;base64,SECRET" }),
    );

    expect(entry.preview).toBe("");
    expect(entry.hasPayload).toBe(true);
    expect(entry.thumbnailState).toBe("pending");
    expect(JSON.stringify(entry)).not.toContain("SECRET");
  });

  it("bounds text previews while preserving original casing", () => {
    const content = `MiXeD-${"x".repeat(HISTORY_CATALOG_PREVIEW_LENGTH + 20)}`;

    const entry = createHistoryCatalogEntry(item({ content }));

    expect(entry.preview.startsWith("MiXeD-")).toBe(true);
    expect(entry.preview).toHaveLength(HISTORY_CATALOG_PREVIEW_LENGTH);
  });

  it("allows restored images to remain missing without eager generation", () => {
    const entry = createHistoryCatalogEntry(
      item({ type: "image", content: "data:image/png;base64,SECRET" }),
      { thumbnailState: "missing" },
    );

    expect(entry.thumbnailState).toBe("missing");
  });
});
