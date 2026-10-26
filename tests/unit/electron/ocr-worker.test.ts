import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
describe("desktop OCR initialization recovery", () => {
  it("drops rejected initialization and backs off before trying a fresh engine", async () => {
    let handle: (image: unknown) => Promise<void> = async () => {};
    let now = 0;
    const postMessage = vi.fn();
    const engine = { recognize: vi.fn(async () => ({ data: { text: "ok" } })), terminate: vi.fn(async () => {}) };
    const createWorker = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValue(engine);
    runInNewContext(readFileSync("src-electron/ocr/recognition-worker.cjs", "utf8"), {
      __dirname: "/ocr", Date: { now: () => now },
      require: (name: string) => name === "node:path" ? path : name === "tesseract.js" ? { createWorker, OEM: { LSTM_ONLY: 1 } } : {
        parentPort: { on: (_event: string, callback: typeof handle) => { handle = callback; }, postMessage },
      },
    });
    await handle("image");
    await handle("image");
    expect(createWorker).toHaveBeenCalledTimes(1);
    now = 1000;
    await handle("image");
    expect(createWorker).toHaveBeenCalledTimes(2);
    expect(postMessage).toHaveBeenLastCalledWith({ text: "ok" });
    await handle(null);
    expect(engine.terminate).toHaveBeenCalledTimes(1);
  });
});
