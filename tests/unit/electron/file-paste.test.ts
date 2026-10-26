import { describe, expect, it, vi } from "vitest";
import { createPasteTransactionService } from "../../../src-electron/paste/paste-transaction-service";
import { createWriteSuppression } from "../../../src-electron/clipboard/write-suppression";
import type { PasteTransactionRequest } from "../../../src/shared/paste-contracts";

function setup(available: boolean, native = true, readback = "/tmp/a  b.txt ") {
  const writeText = vi.fn();
  const writeFiles = vi.fn();
  const injectPaste = vi.fn(async () => "confirmed" as const);
  const hideTooltip = vi.fn();
  const service = createPasteTransactionService({
    clipboard: { writeText, writeImage: vi.fn(), readText: () => "", readImage: () => "",
      snapshot: () => ({ type: "text", content: "original clipboard" }),
      filesAvailable: async () => available, ...(native ? { writeFiles, readFiles: async () => [readback] } : {}) },
    suppression: createWriteSuppression(),
    adapter: { capture: async () => null, isValid: async () => true,
      reactivate: async () => true, injectPaste },
    overlays: { hideTooltip, hideArmory: vi.fn() }, delayMs: 0, sleep: async () => {},
  });
  const request: PasteTransactionRequest = { payload: { id: "file", type: "file", content: "/tmp/a  b.txt ",
    files: [{ path: "/tmp/a  b.txt ", name: "a  b.txt ", size: 2, extension: "txt" }] },
    source: "tooltip", lease: { id: "lease", generation: 1, platform: "win32", windowId: "1", processId: 2, displayId: "display", adapter: "window-keystroke", capturedAt: Date.now() },
    retainConfirmedItemInClipboard: true };
  return { service, request, writeText, writeFiles, injectPaste, hideTooltip };
}

describe("file paste transaction", () => {
  it("restores the original clipboard after nonretained native file paste", async () => {
    const f = setup(true);
    f.request.source = "quick-armory";
    f.request.retainConfirmedItemInClipboard = false;
    expect((await f.service.paste(f.request)).injected).toBe(true);
    expect(f.writeText).toHaveBeenCalledWith("original clipboard");
  });
  it("does not restore over an externally changed file list", async () => {
    const f = setup(true, true, "/tmp/other.txt");
    f.request.source = "quick-armory";
    f.request.retainConfirmedItemInClipboard = false;
    await f.service.paste(f.request);
    expect(f.writeText).not.toHaveBeenCalled();
  });
  it("stages the exact file list before injecting paste", async () => {
    const f = setup(true);
    expect((await f.service.paste(f.request)).injected).toBe(true);
    expect(f.writeFiles).toHaveBeenCalledWith(f.request.payload.files);
    expect(f.writeText).not.toHaveBeenCalled();
  });
  it("copies exact paths as text on platforms without native file-list support", async () => {
    const f = setup(true, false);
    expect((await f.service.paste(f.request)).injected).toBe(true);
    expect(f.writeText).toHaveBeenCalledWith(f.request.payload.content);
  });
  it("copies paths only and keeps the overlay visible when a file is missing", async () => {
    const f = setup(false);
    expect(await f.service.paste(f.request)).toMatchObject({ status: "copied-only", copied: true, injected: false, diagnosticCode: "file.unavailable" });
    expect(f.writeText).toHaveBeenCalledWith(f.request.payload.content);
    expect(f.writeFiles).not.toHaveBeenCalled();
    expect(f.injectPaste).not.toHaveBeenCalled();
    expect(f.hideTooltip).not.toHaveBeenCalled();
  });
});
