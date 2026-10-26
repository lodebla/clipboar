// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }));

import { parseHistoryExport } from "../../../src-electron/runtime/app-runtime";

const document = (items: unknown[]) =>
  JSON.stringify({ format: "clipboard-manager-history", version: 1, items });

describe("desktop history import", () => {
  it("keeps OCR text, file references, source app, snippet tag and list position", () => {
    const files = [
      { path: "C:/Docs/a.txt", name: "a.txt", size: 3, extension: "txt", modifiedAt: 5, preview: { kind: "text", text: "abc" } },
      { path: "C:/Docs/b.png", name: "b.png", size: 9, extension: "png", preview: { kind: "image" } },
    ];
    const sourceApp = { name: "Esplora file", executable: "C:/Windows/explorer.exe", windowTitle: "Docs" };
    const items = [
      { type: "image", content: "data:image/png;base64,AAAA", timestamp: 1, isPinned: false, source: "desktop", ocrText: "Fattura 42" },
      { type: "file", content: "C:/Docs/a.txt\nC:/Docs/b.png", timestamp: 2, isPinned: true, source: "desktop", files, sourceApp },
      { type: "text", content: "Cordiali saluti", timestamp: 3, isPinned: false, source: "extension", snippetTag: "firma", positionId: "c-original-id" },
    ];

    expect(parseHistoryExport(document(items))).toEqual(items);
  });

  it("skips whole clips whose new fields break the shared contract", () => {
    const base = { content: "testo", timestamp: 1, isPinned: false, source: "desktop" };
    const items = [
      { ...base, type: "text", ocrText: "only images carry OCR" },
      { ...base, type: "text", snippetTag: "Firma" },
      { ...base, type: "text", snippetTag: "firma--mail" },
      { ...base, type: "image", content: "data:image/png;base64,AAAA", snippetTag: "logo" },
      { ...base, type: "text", sourceApp: { name: "", executable: "x.exe" } },
      { ...base, type: "text", positionId: "" },
      { ...base, type: "file", content: "C:/a.txt", files: [{ path: "C:/b.txt", name: "b.txt", size: 1, extension: "txt" }] },
      { ...base, type: "file", content: "C:/a.txt" },
    ];

    expect(parseHistoryExport(document(items))).toEqual(items.map(() => null));
  });
});
