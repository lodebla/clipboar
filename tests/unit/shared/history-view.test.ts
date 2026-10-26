import { describe, expect, it } from "vitest";
import {
  createHighlightedTextParts,
  createHistoryTabCounts,
  createHistoryTabs,
  createHistoryViewModel,
  matchesHistoryCategory,
  hasHistoryThumbnail,
  selectHistoryItemsWithMetaFromModel,
  selectHistoryItemsFromModel,
  selectHistoryItems,
} from "../../../src/shared/history-view";
import type { ClipboardItem } from "../../../src/shared/types";
import { normalizeExecutableIdentity, normalizeFileFormat } from "../../../src/shared/executable-identity";
import { normalizeIgnoredApps } from "../../../src/shared/desktop-settings";

function item(overrides: Partial<ClipboardItem>): ClipboardItem {
  return {
    id: overrides.id ?? Math.random().toString(36),
    timestamp: overrides.timestamp ?? 1,
    type: overrides.type ?? "text",
    content: overrides.content ?? "content",
    language: overrides.language,
    isPinned: overrides.isPinned ?? false,
    source: overrides.source ?? "extension",
    searchableText: overrides.searchableText,
    customCategory: overrides.customCategory,
    exclusiveCategory: overrides.exclusiveCategory,
    sourceContext: overrides.sourceContext,
    sourceApp: overrides.sourceApp,
    files: overrides.files,
  };
}

describe("history view pipeline", () => {
  it("shares executable identities with ignored-app matching and normalizes formats", () => {
    const executable = " C:\\Apps\\EDITOR.exe ";
    expect(normalizeExecutableIdentity(executable)).toBe("c:/apps/editor.exe");
    expect(normalizeIgnoredApps([executable, "c:/apps/editor.exe"])).toEqual([normalizeExecutableIdentity(executable)]);
    expect(normalizeFileFormat(" .PNG ")).toBe("png");
    expect(normalizeFileFormat("")).toBe("");
  });
  it("uses captured image previews, not file extensions, to identify thumbnail rows", () => {
    expect(hasHistoryThumbnail(item({ type: "image" }))).toBe(true);
    const files = [
      { path: "/a.txt", name: "a.txt", extension: "txt", size: 1 },
      { path: "/b.png", name: "b.png", extension: "png", size: 2, preview: { kind: "image" as const } },
    ];
    expect(hasHistoryThumbnail(item({ type: "file", files }))).toBe(true);
    expect(hasHistoryThumbnail(item({ type: "file", files: files.map(({ preview: _preview, ...file }) => file) }))).toBe(false);
    expect(hasHistoryThumbnail(item({ type: "text" }))).toBe(false);
  });
  it("matches normalized executables, not app names, and formats from any file", () => {
    const files = [
      { path: "/a.txt", name: "a.txt", size: 1, extension: "txt" },
      { path: "/b.png", name: "b.png", size: 2, extension: "PNG" },
    ];
    const clips = [
      item({ id: "files", type: "file", files, sourceApp: { name: "Editor", executable: "C:\\Apps\\Editor.EXE" } }),
      item({ id: "other", sourceApp: { name: "Editor", executable: "/different" } }),
      item({ id: "unknown" }),
    ];
    expect(selectHistoryItems(clips, "all", "", { app: " C:/Apps/EDITOR.exe " }).map(({ id }) => id)).toEqual(["files"]);
    expect(selectHistoryItems(clips, "all", "", { format: ".PNG" }).map(({ id }) => id)).toEqual(["files"]);
    expect(selectHistoryItems(clips, "all", "", { app: "/different", format: "png" })).toEqual([]);
    expect(selectHistoryItems(clips, "all", "", { app: "", format: "" })).toHaveLength(3);
  });
  it("filters category and query before sorting pinned and recent items", () => {
    const items = [
      item({ id: "old", type: "text", content: "alpha old", timestamp: 1 }),
      item({ id: "new", type: "text", content: "alpha new", timestamp: 3 }),
      item({
        id: "pinned",
        type: "text",
        content: "alpha pinned",
        timestamp: 2,
        isPinned: true,
      }),
      item({
        id: "link",
        type: "link",
        content: "https://alpha.test",
        timestamp: 4,
      }),
    ];
    expect(
      selectHistoryItems(items, "text", "alpha").map(({ id }) => id),
    ).toEqual(["pinned", "new", "old"]);
  });

  it("keeps exclusive custom items out of All and in their category", () => {
    const exclusive = item({ exclusiveCategory: "Secrets" });
    expect(matchesHistoryCategory(exclusive, "all")).toBe(false);
    expect(matchesHistoryCategory(exclusive, "Secrets")).toBe(true);
    expect(matchesHistoryCategory(exclusive, "text")).toBe(false);
  });

  it("keeps stable input order when pin and timestamp are equal", () => {
    const items = [
      item({ id: "first", timestamp: 10 }),
      item({ id: "second", timestamp: 10 }),
    ];
    expect(selectHistoryItems(items).map(({ id }) => id)).toEqual([
      "first",
      "second",
    ]);
  });

  it("selects from cached category buckets without rebuilding or resorting", () => {
    const items = [
      item({ id: "old-link", type: "link", content: "https://alpha.test", timestamp: 1 }),
      item({ id: "new-text", type: "text", content: "alpha text", timestamp: 3 }),
      item({
        id: "pinned-link",
        type: "link",
        content: "https://beta.test",
        timestamp: 2,
        isPinned: true,
      }),
    ];
    const model = createHistoryViewModel(items);
    const links = selectHistoryItemsFromModel(model, "link");

    expect(links.map(({ id }) => id)).toEqual(["pinned-link", "old-link"]);
    expect(selectHistoryItemsFromModel(model, "link", "alpha").map(({ id }) => id)).toEqual([
      "old-link",
    ]);
    expect(selectHistoryItemsFromModel(model, "all")).toBe(
      model.buckets.get("all"),
    );
  });

  it("uses fuzzy search across source context and keeps pin and timestamp tie-breakers", () => {
    const model = createHistoryViewModel([
      item({
        id: "old",
        content: "meeting notes",
        timestamp: 1,
        sourceContext: { domain: "docs.example", pageTitle: "Alpha project" },
      }),
      item({
        id: "new",
        content: "meeting notes",
        timestamp: 3,
        sourceContext: { domain: "docs.example", pageTitle: "Alpha project" },
      }),
      item({
        id: "pinned",
        content: "meeting notes",
        timestamp: 2,
        isPinned: true,
        sourceContext: { domain: "docs.example", pageTitle: "Alpha project" },
      }),
    ]);

    const result = selectHistoryItemsWithMetaFromModel(model, "all", "alfa");

    expect(result.items.map(({ id }) => id)).toEqual(["pinned", "new", "old"]);
    expect(result.matchesByItemId.pinned.pageTitle?.indices.length).toBeGreaterThan(0);
  });

  it("applies date, pin, source, and language filters together", () => {
    const now = new Date("2026-06-25T12:00:00").getTime();
    const model = createHistoryViewModel([
      item({
        id: "match",
        type: "code",
        language: "typescript",
        source: "desktop",
        isPinned: true,
        timestamp: now,
      }),
      item({
        id: "wrong-source",
        type: "code",
        language: "typescript",
        source: "extension",
        isPinned: true,
        timestamp: now,
      }),
      item({
        id: "old",
        type: "code",
        language: "typescript",
        source: "desktop",
        isPinned: true,
        timestamp: now - 8 * 24 * 60 * 60 * 1000,
      }),
    ]);

    expect(
      selectHistoryItemsWithMetaFromModel(
        model,
        "code",
        "",
        {
          date: "7d",
          pin: "pinned",
          source: "desktop",
          language: "typescript",
        },
        now,
      ).items.map(({ id }) => id),
    ).toEqual(["match"]);
  });

  it("counts tabs before search", () => {
    const model = createHistoryViewModel([
      item({ id: "pinned", type: "text", isPinned: true }),
      item({ id: "recent", type: "link" }),
    ]);

    expect(createHistoryTabCounts(model)).toMatchObject({
      all: 2,
      text: 1,
      link: 1,
    });
  });

  it("creates highlighted text parts from fuse indices or a direct query fallback", () => {
    expect(
      createHighlightedTextParts("Alpha Beta", { indices: [[0, 4]] }),
    ).toEqual([
      { text: "Alpha", highlighted: true },
      { text: " Beta", highlighted: false },
    ]);
    expect(createHighlightedTextParts("Alpha Beta", undefined, "beta")).toEqual([
      { text: "Alpha ", highlighted: false },
      { text: "Beta", highlighted: true },
    ]);
  });
});

describe("createHistoryTabs", () => {
  it("hides empty built-ins while preserving all and custom tabs", () => {
    const rules = [{ id: "custom", name: "Empty", regex: "empty", flags: "i", targetCategory: "custom" as const, customCategoryName: "Empty", exclusive: false }];
    expect(createHistoryTabs(rules, { colorCategory: true, counts: { all: 1, text: 1, file: 0, color: 0 } }).map(tab => tab.name)).toEqual(["all", "text", "Empty"]);
    expect(createHistoryTabs([], { counts: { all: 0 } }).map(tab => tab.name)).toEqual(["all"]);
    expect(createHistoryTabs([], { counts: { file: 1 } }).map(tab => tab.name)).toEqual(["all", "file"]);
  });
  it("shows the optional non-exclusive Color tab only when enabled", () => {
    expect(createHistoryTabs().some(({ name }) => name === "color")).toBe(false);
    expect(createHistoryTabs([], { colorCategory: true }).find(({ name }) => name === "color")?.label).toBe("Colori");
    const clip = item({ id: "color", content: " #ABC " });
    expect(matchesHistoryCategory(clip, "color")).toBe(true);
    expect(matchesHistoryCategory(clip, "text")).toBe(true);
    expect(selectHistoryItemsFromModel(createHistoryViewModel([clip]), "color")).toEqual([clip]);
    expect(matchesHistoryCategory(item({ content: "#abc trailing" }), "color")).toBe(false);
    expect(matchesHistoryCategory(item({ content: "ordinary text", customCategory: "color" }), "color")).toBe(true);
  });
  it("places ordered custom categories after the standard categories", () => {
    const tabs = createHistoryTabs([
      {
        id: "rule-1",
        name: "Errors rule",
        regex: "error",
        flags: "i",
        targetCategory: "custom",
        customCategoryName: "Errors",
        exclusive: false,
      },
      {
        id: "rule-2",
        name: "Tickets",
        regex: "TKT-",
        flags: "i",
        targetCategory: "text",
        exclusive: false,
      },
    ]);

    expect(tabs.map((tab) => tab.name)).toEqual([
      "all",
      "text",
      "link",
      "code",
      "image",
      "file",
      "Errors",
      "Tickets",
    ]);
    expect(tabs[tabs.length - 1]).toMatchObject({
      label: "Tickets",
      icon: "category",
      colorVar: "--cb-text-muted",
    });
  });

  it("ignores empty and duplicate custom category names", () => {
    const tabs = createHistoryTabs([
      {
        id: "empty",
        name: "   ",
        regex: "empty",
        flags: "",
        targetCategory: "text",
        exclusive: false,
      },
      {
        id: "first",
        name: "First",
        regex: "first",
        flags: "",
        targetCategory: "custom",
        customCategoryName: "Shared",
        exclusive: false,
      },
      {
        id: "duplicate",
        name: "Second",
        regex: "second",
        flags: "",
        targetCategory: "custom",
        customCategoryName: " Shared ",
        exclusive: false,
      },
      {
        id: "standard-duplicate",
        name: "text",
        regex: "text",
        flags: "",
        targetCategory: "text",
        exclusive: false,
      },
    ]);

    expect(tabs.map((tab) => tab.name)).toEqual([
      "all",
      "text",
      "link",
      "code",
      "image",
      "file",
      "Shared",
    ]);
  });

  it("trims names consistently and ignores malformed rules", () => {
    const tabs = createHistoryTabs([
      {
        id: "trimmed",
        name: " Ticket rule ",
        regex: "TKT-",
        flags: "i",
        targetCategory: "custom",
        customCategoryName: " Tickets ",
        exclusive: false,
      },
      {
        id: "missing-name",
        name: undefined,
        regex: ".*",
        flags: "",
        targetCategory: "text",
        exclusive: false,
      } as any,
      {
        id: "empty-custom-name",
        name: "   ",
        regex: ".*",
        flags: "",
        targetCategory: "custom",
        customCategoryName: "   ",
        exclusive: false,
      },
    ]);

    expect(tabs.map((tab) => tab.name)).toContain("Tickets");
    expect(tabs.map((tab) => tab.name)).not.toContain("");
    expect(tabs.map((tab) => tab.name)).not.toContain("Ticket rule");
  });
});
