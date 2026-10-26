import type { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ workers: [] as EventEmitter[] }));
Object.defineProperty(process, "resourcesPath", { value: "/resources", configurable: true });
vi.mock("electron", () => ({ app: { isPackaged: false, getAppPath: () => "/missing" } }));
vi.mock("node:worker_threads", async () => {
  // Vitest hoists mock factories before static imports initialize.
  const { EventEmitter } = await import("node:events");
  class Worker extends EventEmitter {
    postMessage = vi.fn((value: unknown) => { if (value === null) this.emit("message", { stopped: true }); });
    terminate = vi.fn(async () => 0);
    constructor() { super(); h.workers.push(this); }
  }
  return { Worker, default: { Worker } };
});
import { createDesktopOcrRecognizer } from "../../../src-electron/ocr/recognizer";
afterEach(() => { h.workers.length = 0; vi.useRealTimers(); });
describe("desktop OCR worker lifecycle", () => {
  it("handles idle crashes and retries only after backoff", async () => {
    vi.useFakeTimers();
    const recognizer = createDesktopOcrRecognizer();
    const first = recognizer.recognize("image");
    h.workers[0].emit("message", { text: "hello" });
    await expect(first).resolves.toBe("hello");
    expect(() => h.workers[0].emit("error", new Error("private"))).not.toThrow();
    await expect(recognizer.recognize("next")).rejects.toThrow("OCR_BACKOFF");
    await vi.advanceTimersByTimeAsync(1000);
    const next = recognizer.recognize("next");
    h.workers[0].emit("exit", 1);
    h.workers[1].emit("message", { text: "next" });
    await expect(next).resolves.toBe("next");
    await recognizer.terminate();
  });
  it.each(["error", "exit", "message"])("rejects active %s and permits later initialization", async event => {
    vi.useFakeTimers();
    const recognizer = createDesktopOcrRecognizer();
    const pending = recognizer.recognize("image");
    const assertion = expect(pending).rejects.toThrow("OCR_FAILED");
    h.workers[0].emit(event, event === "error" ? new Error("private") : event === "message" ? { error: true } : 1);
    await assertion;
    await vi.advanceTimersByTimeAsync(1000);
    const next = recognizer.recognize("next");
    h.workers[1].emit("message", { text: "ok" });
    await expect(next).resolves.toBe("ok");
    await recognizer.terminate();
  });
  it("cancels active recognition and ignores stale worker replies", async () => {
    const recognizer = createDesktopOcrRecognizer();
    const pending = recognizer.recognize("image");
    const assertion = expect(pending).rejects.toThrow("OCR_STOPPED");
    await recognizer.terminate();
    await assertion;
    const next = recognizer.recognize("next");
    h.workers[0].emit("message", { text: "stale" });
    h.workers[1].emit("message", { text: "fresh" });
    await expect(next).resolves.toBe("fresh");
    await recognizer.terminate();
  });
});
