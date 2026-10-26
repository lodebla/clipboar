import { createHistoryCatalogEntry } from "../../src/shared/history-repository";
import type { ClipboardItem } from "../../src/shared/types";

export function relevanceItems(): ClipboardItem[] {
  return [
    make("exact", "alpha needle omega"),
    make("typo", "Firefox clipboard performance regression"),
    make("url", "https://example.com/docs/history-query"),
    make("code", "const result = values.map(value => value.id);", "code"),
    make("unicode", "Un buon caffè migliora la giornata"),
    make("metadata", "release notes", "text", {
      sourceContext: { domain: "docs.example.dev", pageTitle: "Architecture Guide" },
    }),
    make("image", "data:image/png;base64,ORIGINAL_SECRET", "image"),
  ];
}

export function relevanceCatalog() {
  return relevanceItems().map((item) => createHistoryCatalogEntry(item));
}

function make(
  id: string,
  content: string,
  type: ClipboardItem["type"] = "text",
  overrides: Partial<ClipboardItem> = {},
): ClipboardItem {
  return {
    id,
    timestamp: relevanceOrder(id),
    type,
    content,
    isPinned: false,
    source: "extension",
    ...overrides,
  };
}

function relevanceOrder(id: string): number {
  return ["exact", "typo", "url", "code", "unicode", "metadata", "image"].indexOf(id) + 1;
}
