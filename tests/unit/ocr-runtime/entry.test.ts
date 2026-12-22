import { describe, expect, it, vi } from "vitest";
// The entry installs a non-configurable global, so it is evaluated exactly once for this file.
import "../../../src/ocr-runtime/ocr-worker";

type OcrInvoke = (command: string, args: { jobId: string; replyJson: string }) => Promise<undefined>;

const mocks = vi.hoisted(() => ({
  invoke: vi.fn<OcrInvoke>(async () => undefined),
  createWorker: vi.fn(),
  terminate: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("tesseract.js", () => ({ createWorker: mocks.createWorker, OEM: { LSTM_ONLY: 1 } }));

declare global {
  interface Window {
    /** Installed by the page entry under test. */
    __ocrRuntime: { submit(jobId: unknown, image: unknown): void };
  }
}

/** Deliberately invalid operations on the page globals. */
const asRecord = (value: unknown) => value as Record<string, unknown>;

describe("ocr-runtime page entry", () => {
  it("installs one frozen, hidden, permanent global with a single submit function", () => {
    expect(Object.getOwnPropertyDescriptor(window, "__ocrRuntime")).toMatchObject({
      writable: false,
      enumerable: false,
      configurable: false,
    });
    expect(Object.isFrozen(window.__ocrRuntime)).toBe(true);
    expect(Object.keys(window.__ocrRuntime)).toEqual(["submit"]);
    expect(typeof window.__ocrRuntime.submit).toBe("function");
    expect(Object.keys(window)).not.toContain("__ocrRuntime");
  });

  it("cannot be replaced, deleted or extended by page script", () => {
    expect(() => {
      asRecord(window).__ocrRuntime = {};
    }).toThrow(TypeError);
    expect(() => Object.defineProperty(window, "__ocrRuntime", { value: {} })).toThrow(TypeError);
    expect(() => {
      delete asRecord(window).__ocrRuntime;
    }).toThrow(TypeError);
    expect(() => {
      asRecord(window.__ocrRuntime).submit = () => undefined;
    }).toThrow(TypeError);
    expect(() => {
      asRecord(window.__ocrRuntime).extra = 1;
    }).toThrow(TypeError);
  });

  it("runs a submitted job on the local engine and reports only through ocr_complete", async () => {
    const engine = { recognize: vi.fn(async () => ({ data: { text: "hello" } })), terminate: mocks.terminate };
    mocks.createWorker.mockResolvedValue(engine);

    window.__ocrRuntime.submit("ocr-1", "data:image/png;base64,AA==");
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalled());

    expect(mocks.createWorker).toHaveBeenCalledWith(
      "ita+eng",
      1,
      expect.objectContaining({ workerPath: "ocr/worker.min.js", langPath: "ocr", workerBlobURL: false }),
    );
    expect(mocks.invoke.mock.calls).toEqual([
      ["ocr_complete", { jobId: "ocr-1", replyJson: '{"kind":"result","text":"hello"}' }],
    ]);
  });

  it("terminates the engine when the page goes away", async () => {
    window.dispatchEvent(new Event("pagehide"));
    await vi.waitFor(() => expect(mocks.terminate).toHaveBeenCalledTimes(1));
  });
});
