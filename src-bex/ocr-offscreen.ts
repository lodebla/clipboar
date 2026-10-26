import { createWorker, OEM, type Worker } from "tesseract.js";
import browser from "webextension-polyfill";

const port = browser.runtime.connect({ name: "clipboard-ocr" });
let engine: Promise<Worker> | null = null;
let retryAfter = 0;
port.onMessage.addListener((image: unknown) => {
  if (typeof image !== "string" || !image.startsWith("data:image/")) return;
  const heartbeat = setInterval(() => port.postMessage({ heartbeat: true }), 20_000);
  void (async () => {
    try {
      if (Date.now() < retryAfter) throw new Error("OCR_BACKOFF");
      engine ??= createWorker("ita+eng", OEM.LSTM_ONLY, {
        workerPath: browser.runtime.getURL("assets/ocr/worker.min.js"),
        corePath: browser.runtime.getURL("assets/ocr/tesseract-core-lstm.wasm.js"),
        langPath: browser.runtime.getURL("assets/ocr"),
        workerBlobURL: false,
        cacheMethod: "none",
        gzip: true,
        errorHandler: () => {},
      }).catch(() => {
        engine = null;
        retryAfter = Date.now() + 1000;
        throw new Error("OCR_FAILED");
      });
      const worker = await engine;
      const result = await worker.recognize(image, {}, { text: true });
      port.postMessage({ text: result.data.text });
    } catch {
      port.postMessage({ error: true });
    } finally {
      clearInterval(heartbeat);
    }
  })();
});
port.onDisconnect.addListener(() => {
  void engine?.then((worker) => worker.terminate()).catch(() => undefined);
  engine = null;
});
