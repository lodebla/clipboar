import browser, { type Runtime } from "webextension-polyfill";
import type { OcrRecognizer } from "../src/shared/ocr-queue";

interface OffscreenApi {
  hasDocument(): Promise<boolean>;
  createDocument(options: { url: string; reasons: string[]; justification: string }): Promise<void>;
  closeDocument(): Promise<void>;
}

export function createBrowserOcrRecognizer(): OcrRecognizer {
  const url = browser.runtime.getURL("assets/ocr/offscreen.html");
  const offscreen = Reflect.get(chrome, "offscreen") as OffscreenApi | undefined;
  let port: Runtime.Port | null = null;
  let iframe: HTMLIFrameElement | null = null;
  let connected: ((port: Runtime.Port) => void) | null = null;
  let initializing: Promise<Runtime.Port> | null = null;
  let rejectActive: ((error: Error) => void) | null = null;
  let generation = 0;
  browser.runtime.onConnect.addListener((candidate) => {
    if (candidate.name !== "clipboard-ocr" || candidate.sender?.url !== url) return;
    port = candidate;
    candidate.onDisconnect.addListener(() => {
      port = null;
      rejectActive?.(new Error("OCR_DISCONNECTED"));
      rejectActive = null;
    });
    connected?.(candidate);
    connected = null;
  });
  const open = async () => {
    if (port) return port;
    if (initializing) return initializing;
    initializing = (async () => {
      const connection = Promise.withResolvers<Runtime.Port>();
      connected = connection.resolve;
      const timeout = setTimeout(() => connection.reject(new Error("OCR_UNAVAILABLE")), 10_000);
      try {
        if (offscreen) {
          if (await offscreen.hasDocument()) await offscreen.closeDocument();
          await offscreen.createDocument({ url, reasons: ["WORKERS"], justification: "Riconoscimento locale del testo nelle nuove immagini copiate" });
        } else {
          // Firefox background pages have DOM APIs but not Chrome offscreen.
          iframe = document.createElement("iframe"); iframe.hidden = true; iframe.src = url;
          document.body.append(iframe);
        }
        return await connection.promise;
      } finally {
        clearTimeout(timeout); connected = null; initializing = null;
      }
    })();
    return initializing;
  };
  return {
    async recognize(image) {
      const epoch = generation;
      const current = await open();
      if (epoch !== generation) throw new Error("OCR_STOPPED");
      return new Promise<string>((resolve, reject) => {
        rejectActive = reject;
        const result = (message: unknown) => {
          if (typeof message !== "object" || message === null) return;
          const value = message as { text?: string; error?: boolean; heartbeat?: boolean };
          if (value.heartbeat) return;
          current.onMessage.removeListener(result); rejectActive = null;
          if (typeof value.text === "string") resolve(value.text);
          else reject(new Error("OCR_FAILED"));
        };
        current.onMessage.addListener(result);
        current.postMessage(image);
      });
    },
    async terminate() {
      generation++;
      await initializing?.catch(() => undefined);
      rejectActive?.(new Error("OCR_STOPPED")); rejectActive = null;
      port?.disconnect(); port = null;
      iframe?.remove(); iframe = null;
      if (offscreen && await offscreen.hasDocument()) await offscreen.closeDocument();
    },
  };
}
