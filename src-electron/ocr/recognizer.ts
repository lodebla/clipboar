import { Worker } from "node:worker_threads";
import path from "node:path";
import { existsSync } from "node:fs";
import { app } from "electron";
import type { OcrRecognizer } from "../../src/shared/ocr-queue";

export function resolveOcrAssets(): string {
  if (app.isPackaged) return path.join(process.resourcesPath, "ocr");
  const unpackaged = path.join(app.getAppPath(), "ocr");
  return existsSync(unpackaged) ? unpackaged : path.resolve("vendor/ocr-desktop");
}

export function createDesktopOcrRecognizer(): OcrRecognizer {
  let worker: Worker | null = null;
  let active: { resolve(text: string): void; reject(error: Error): void } | null = null;
  let retryAfter = 0;
  return {
    recognize(image) {
      if (Date.now() < retryAfter) return Promise.reject(new Error("OCR_BACKOFF"));
      if (active) return Promise.reject(new Error("OCR_BUSY"));
      if (!worker) {
        try {
          const created = new Worker(path.join(resolveOcrAssets(), "recognition-worker.cjs"));
          worker = created;
          const fail = () => {
            if (worker !== created) return;
            worker = null;
            retryAfter = Date.now() + 1000;
            active?.reject(new Error("OCR_FAILED"));
            active = null;
            void created.terminate().catch(() => undefined);
          };
          // Permanent listeners also cover crashes between recognition jobs.
          created.on("error", fail);
          created.on("exit", fail);
          created.on("message", (value: unknown) => {
            if (worker !== created || !active) return;
            if (!value || typeof value !== "object") { fail(); return; }
            if ("stopped" in value) return;
            if (!("text" in value) || typeof value.text !== "string") { fail(); return; }
            const job = active;
            active = null;
            job.resolve(value.text);
          });
        } catch {
          retryAfter = Date.now() + 1000;
          return Promise.reject(new Error("OCR_FAILED"));
        }
      }
      const current = worker;
      return new Promise<string>((resolve, reject) => {
        active = { resolve, reject };
        try { current.postMessage(image); }
        catch {
          active = null;
          worker = null;
          retryAfter = Date.now() + 1000;
          void current.terminate().catch(() => undefined);
          reject(new Error("OCR_FAILED"));
        }
      });
    },
    async terminate() {
      const current = worker;
      worker = null;
      active?.reject(new Error("OCR_STOPPED"));
      active = null;
      if (!current) return;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          current.off("exit", finish);
          current.off("message", stopped);
          resolve();
        };
        const stopped = (value: unknown) => {
          if (value && typeof value === "object" && "stopped" in value && value.stopped === true) finish();
        };
        const timer = setTimeout(finish, 5000);
        current.once("exit", finish);
        current.on("message", stopped);
        try { current.postMessage(null); } catch { finish(); }
      });
      await current.terminate().catch(() => undefined);
    },
  };
}
