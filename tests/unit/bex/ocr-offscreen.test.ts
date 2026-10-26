import { afterEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ receive: (_image: unknown) => {}, disconnect: () => {}, postMessage: vi.fn(), createWorker: vi.fn() }));
vi.mock("tesseract.js", () => ({ createWorker: h.createWorker, OEM: { LSTM_ONLY: 1 } }));
vi.mock("webextension-polyfill", () => ({ default: { runtime: {
  getURL: (value: string) => `chrome-extension://test/${value}`,
  connect: () => ({ postMessage: h.postMessage, onMessage: { addListener: (fn: typeof h.receive) => { h.receive = fn; } }, onDisconnect: { addListener: (fn: typeof h.disconnect) => { h.disconnect = fn; } } }),
} } }));
import "../../../src-bex/ocr-offscreen";
afterEach(() => { h.disconnect(); vi.useRealTimers(); });
describe("offscreen OCR initialization", () => {
  it("clears failed initialization and retries after backoff using local assets", async () => {
    vi.useFakeTimers();
    const engine = { recognize: vi.fn(async () => ({ data: { text: "ok" } })), terminate: vi.fn(async () => {}) };
    h.createWorker.mockRejectedValueOnce(new Error("private")).mockResolvedValue(engine);
    h.receive("data:image/png;base64,test");
    await vi.advanceTimersByTimeAsync(0);
    h.receive("data:image/png;base64,test");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.createWorker).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    h.receive("data:image/png;base64,test");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.createWorker).toHaveBeenCalledTimes(2);
    expect(h.postMessage).toHaveBeenLastCalledWith({ text: "ok" });
    expect(h.createWorker).toHaveBeenLastCalledWith("ita+eng", 1, expect.objectContaining({ workerBlobURL: false, langPath: "chrome-extension://test/assets/ocr" }));
  });
});
