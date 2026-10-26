import { describe, expect, it } from "vitest";
import { CLIP_FIELD_LIMITS, createDefaultUserSettings, hasValidClipFeatureFields, isHistoryDensity, normalizeClipboardItems, normalizeSnippetTag, normalizeUserSettings } from "../../../src/shared/data-contracts";
import { createDefaultDesktopSettings, mergeSharedSettings, normalizeDesktopSettings, normalizeIgnoredApps, splitUserSettings } from "../../../src/shared/desktop-settings";
import { createHistoryCatalogEntry } from "../../../src/shared/history-repository";
import { loadSearchDocuments } from "../../../src-bex/history-search-engine";
import { TrigramHistorySearchEngine } from "../../../src-bex/history-search-trigram";
import { getHistoryCategoryDefinition, matchesHistoryQuery } from "../../../src/shared/history-view";
import { addHistoryItem } from "../../../src/shared/history-engine";
import type { ClipboardItem } from "../../../src/shared/types";

const file = { path: "C:/work/readme.txt", name: "readme.txt", size: 42, extension: "txt", modifiedAt: 100, preview: { kind: "text" as const, text: "preview sentinel" } };
const item: ClipboardItem = { id: "f", timestamp: 100, type: "file", content: file.path, files: [file], isPinned: false, source: "desktop", sourceApp: { name: "Explorer", executable: "explorer.exe", windowTitle: "Private folder" } };

describe("feature data contracts", () => {
  it("accepts bounded file references and source app metadata", () => {
    expect(hasValidClipFeatureFields({ ...item })).toBe(true);
    expect(hasValidClipFeatureFields({ ...item, content: "different" })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, files: [] })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, files: Array.from({ length: 101 }, () => file) })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, files: [{ ...file, path: "a\nb" }] })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, files: [{ ...file, size: -1 }] })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, files: [{ ...file, preview: { kind: "none", text: "bad" } }] })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, sourceApp: { ...item.sourceApp, windowTitle: "x".repeat(513) } })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, sourceApp: { ...item.sourceApp, icon: "data:image/png;base64,secret" } })).toBe(false);
  });

  it("validates the internal stable ordering identity", () => {
    expect(hasValidClipFeatureFields({ ...item, positionId: "original" })).toBe(true);
    for (const positionId of ["", " ", "nul\0id", "x".repeat(513), 3]) {
      expect(hasValidClipFeatureFields({ ...item, positionId })).toBe(false);
    }
    expect(createHistoryCatalogEntry({ ...item, positionId: "original" }).positionId).toBe("original");
  });

  it("bounds OCR and confines it to images", () => {
    expect(hasValidClipFeatureFields({ type: "image", ocrText: "x".repeat(CLIP_FIELD_LIMITS.ocrText) })).toBe(true);
    expect(hasValidClipFeatureFields({ type: "image", ocrText: "x".repeat(CLIP_FIELD_LIMITS.ocrText + 1) })).toBe(false);
    expect(hasValidClipFeatureFields({ type: "text", ocrText: "wrong" })).toBe(false);
  });

  it("normalizes valid snippet tags and rejects hostile tags", () => {
    expect(normalizeSnippetTag("Hello-123")).toBe("hello-123");
    for (const tag of ["", " space", "a--b", "-a", "a_1", "a".repeat(33), null, 4]) expect(normalizeSnippetTag(tag)).toBeNull();
    expect(hasValidClipFeatureFields({ snippetTag: "Hello" })).toBe(false);
    expect(hasValidClipFeatureFields({ snippetTag: "hello" })).toBe(true);
    expect(hasValidClipFeatureFields({ type: "image", snippetTag: "hello" })).toBe(false);
    expect(hasValidClipFeatureFields({ ...item, snippetTag: "hello" })).toBe(false);
  });

  it("copies new metadata independently into normalized clips and catalog", () => {
    const [normalized] = normalizeClipboardItems([{ ...item, snippetTag: "FOLDER" }]);
    expect(normalized.snippetTag).toBeUndefined();
    expect(normalizeClipboardItems([{ ...item, type: "text", files: undefined, snippetTag: "FOLDER" }])[0]!.snippetTag).toBe("folder");
    const entry = createHistoryCatalogEntry(normalized);
    expect(entry.files).toEqual(item.files);
    expect(entry.sourceApp).toEqual(item.sourceApp);
    entry.files![0]!.name = "changed";
    expect(item.files![0]!.name).toBe("readme.txt");
  });

  it("preserves omitted feature metadata on shared same-content recapture", () => {
    const [captured] = addHistoryItem([item], { id: "incoming", type: "file", content: item.content, timestamp: 101, files: undefined, sourceApp: undefined, snippetTag: undefined });
    expect(captured).toMatchObject({ id: item.id, files: item.files, sourceApp: item.sourceApp, timestamp: 101 });
    const image: ClipboardItem = { id: "i", type: "image", content: "same image", timestamp: 1, isPinned: false, source: "extension", ocrText: "recognized" };
    expect(addHistoryItem([image], { type: "image", content: image.content, ocrText: undefined })[0]!.ocrText).toBe("recognized");
  });

  it("validates defaults and keeps browser preferences out of shared settings", () => {
    const defaults = createDefaultUserSettings();
    expect(defaults).toMatchObject({ ocrEnabled: true, colorCategory: false, multiPasteSeparator: "newline", snippetsEnabled: true });
    const normalized = normalizeUserSettings({ ocrEnabled: "no", colorCategory: true, multiPasteSeparator: "space", snippetsEnabled: false, popupDensity: "cards", tooltipDensity: "cards" });
    expect(normalized).toMatchObject({ ocrEnabled: true, colorCategory: true, multiPasteSeparator: "space", snippetsEnabled: false, popupDensity: "cards", tooltipDensity: "cards" });
    expect(isHistoryDensity("cards")).toBe(true);
    const split = splitUserSettings(normalized);
    expect(split.browser.snippetsEnabled).toBe(false);
    expect("snippetsEnabled" in split.shared).toBe(false);
    expect(mergeSharedSettings(split.shared, { ocrEnabled: false, colorCategory: false, multiPasteSeparator: "none" })).toMatchObject({ ocrEnabled: false, colorCategory: false, multiPasteSeparator: "none" });
    expect(mergeSharedSettings(split.shared, { multiPasteSeparator: "invalid" }).multiPasteSeparator).toBe("space");
  });

  it("bounds and normalizes desktop ignored executable identities", () => {
    expect(normalizeIgnoredApps([" C:\\Apps\\EDITOR.EXE ", "c:/apps/editor.exe"])).toEqual(["c:/apps/editor.exe"]);
    expect(normalizeIgnoredApps(Array.from({ length: 101 }, () => "a.exe"))).toBeNull();
    expect(normalizeDesktopSettings({ ignoredApps: [" Editor.exe "] }).ignoredApps).toEqual(["editor.exe"]);
    const first = createDefaultDesktopSettings();
    first.ignoredApps.push("a.exe");
    expect(createDefaultDesktopSettings().ignoredApps).toEqual([]);
  });

  it("indexes private clip metadata and image OCR without image bytes", async () => {
    const image = createHistoryCatalogEntry({ id: "image", timestamp: 1, type: "image", content: "data:image/png;base64,RAW", ocrText: "recognized sentinel", isPinned: false, source: "extension" });
    const result = await loadSearchDocuments({
      getCatalogSnapshot: async () => ({ schemaVersion: 2, revision: 1, mediaRevision: 0, entries: [createHistoryCatalogEntry(item), image] }),
      async *streamTextPayloads() { yield { id: item.id, text: item.content }; },
      getDerivedIndex: async () => null,
      putDerivedIndex: async () => undefined,
    });
    expect(result.documents[0]!.metadataText).toContain("Private folder");
    expect(result.documents[0]!.metadataText).toContain("preview sentinel");
    expect(result.documents[1]!.fullText).toBe("recognized sentinel");
    expect(JSON.stringify(result.documents)).not.toContain("RAW");
  });
  it("keeps incremental search updates aligned with initial metadata indexing", async () => {
    const engine = new TrigramHistorySearchEngine();
    await engine.apply({ type: "upsert", entry: createHistoryCatalogEntry(item), payload: { id: item.id, text: item.content } });
    const request = { query: "private folder", offset: 0, limit: 10, exactOnly: true };
    expect((await engine.search(request)).ids).toEqual([item.id]);
    const image = createHistoryCatalogEntry({ id: "image", timestamp: 1, type: "image", content: "RAW", ocrText: "recognized sentinel", isPinned: false, source: "extension" });
    await engine.apply({ type: "upsert", entry: image });
    expect((await engine.search({ ...request, query: "recognized" })).ids).toEqual(["image"]);
    expect((await engine.search({ ...request, query: "RAW" })).ids).toEqual([]);
    expect(getHistoryCategoryDefinition("file").label).toBe("File");
    expect(matchesHistoryQuery(item, "preview sentinel")).toBe(true);
    expect(matchesHistoryQuery(item, "Private folder")).toBe(true);
  });
});
