import { describe, expect, it } from "vitest";
import {
  HISTORY_QUERY_DEFAULT_LIMIT,
  normalizeHistoryQuery,
  projectHistorySummary,
} from "../../../src/shared/history-query";
import type { HistoryCatalogEntry } from "../../../src/shared/history-repository";

const entry: HistoryCatalogEntry = {
  id: "image-1",
  timestamp: 1,
  type: "image",
  isPinned: false,
  source: "extension",
  preview: "",
  hasPayload: true,
  thumbnailState: "ready",
};

describe("history query contracts", () => {
  it("defaults to a bounded page of thirty and clamps supported requests", () => {
    expect(normalizeHistoryQuery({}).limit).toBe(HISTORY_QUERY_DEFAULT_LIMIT);
    expect(normalizeHistoryQuery({ limit: 10_000 }).limit).toBe(100);
    expect(normalizeHistoryQuery({ limit: -2 }).limit).toBe(1);
  });

  it("normalizes app identities and case-insensitive file formats", () => {
    const query = normalizeHistoryQuery({
      filters: { date: "all", pin: "all", source: "all", language: "", app: " C:\\Apps\\Editor.EXE ", format: " .PNG " },
    });
    expect(query.filters.app).toBe("c:/apps/editor.exe");
    expect(query.filters.format).toBe("png");
    expect(normalizeHistoryQuery().filters).toMatchObject({ app: "", format: "" });
  });

  it("normalizes client identity, token, offsets and whitespace", () => {
    expect(
      normalizeHistoryQuery({
        clientId: " popup ",
        token: 7.8,
        query: "  Needle  ",
        offset: -9,
      }),
    ).toMatchObject({
      clientId: "popup",
      token: 7,
      query: "Needle",
      offset: 0,
    });
  });

  it("projects summaries without introducing an original image payload", () => {
    const summary = projectHistorySummary(entry);

    expect(summary).toMatchObject(entry);
    expect(JSON.stringify(summary)).not.toContain("data:image");
    expect("content" in summary).toBe(false);
  });
});
