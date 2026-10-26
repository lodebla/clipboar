import { afterEach, describe, expect, it, vi } from "vitest";
import { createBrowserOcrRecognizer } from "../../../src-bex/ocr-recognizer";

const runtime = vi.hoisted(() => ({
  getURL: (path: string) => `chrome-extension://ocr-test/${path}`,
  onConnect: { addListener: vi.fn() },
}));
vi.mock("webextension-polyfill", () => ({ default: { runtime } }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("offscreen recognition lifecycle", () => {
  it("does not send private image bytes if stopped while the document opens", async () => {
    const opening = Promise.withResolvers<void>();
    const offscreen = {
      hasDocument: vi.fn().mockResolvedValue(false),
      createDocument: vi.fn(() => opening.promise),
      closeDocument: vi.fn(async () => {}),
    };
    vi.stubGlobal("chrome", { offscreen });
    const recognizer = createBrowserOcrRecognizer();
    const result = recognizer.recognize("data:image/png;base64,private").catch((error: Error) => error.message);
    await vi.waitFor(() => expect(offscreen.createDocument).toHaveBeenCalled());
    const stopping = recognizer.terminate();
    const candidate = {
      name: "clipboard-ocr", sender: { url: runtime.getURL("assets/ocr/offscreen.html") },
      onDisconnect: { addListener: vi.fn() },
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      disconnect: vi.fn(), postMessage: vi.fn(),
    };
    runtime.onConnect.addListener.mock.calls[0]![0](candidate);
    opening.resolve();
    offscreen.hasDocument.mockResolvedValue(true);
    await stopping;
    expect(await result).toBe("OCR_STOPPED");
    expect(candidate.postMessage).not.toHaveBeenCalled();
    expect(candidate.disconnect).toHaveBeenCalled();
    expect(offscreen.closeDocument).toHaveBeenCalled();
  });
});
