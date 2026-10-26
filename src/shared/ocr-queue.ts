import { CLIP_FIELD_LIMITS } from "./data-contracts";

export const OCR_QUEUE_LIMIT = 16;
export const OCR_IDLE_MS = 30_000;
export const OCR_JOB_TIMEOUT_MS = 120_000;
const OCR_YIELD_MS = 500;

export interface OcrRecognizer {
  recognize(image: string): Promise<string>;
  terminate(): Promise<void>;
}
export interface OcrQueue {
  enqueue(id: string): void;
  stop(): Promise<void>;
}
export interface OcrQueueOptions {
  enabled(): Promise<boolean>;
  exists(id: string): Promise<boolean>;
  getImage(id: string): Promise<string | null>;
  setOcrText(id: string, text: string): Promise<unknown>;
  recognizer: OcrRecognizer;
}

/** IDs only in pending memory; originals are read immediately before recognition. */
export function createOcrQueue(options: OcrQueueOptions): OcrQueue {
  const pending: string[] = [];
  const queued = new Set<string>();
  let active = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let releasing: Promise<void> | null = null;

  const release = () => {
    releasing ??= options.recognizer.terminate().catch(() => undefined).finally(() => {
      releasing = null;
    });
    return releasing;
  };
  const schedule = () => {
    if (active || timer !== undefined) return;
    if (!pending.length) {
      idleTimer = setTimeout(() => { idleTimer = undefined; void release(); }, OCR_IDLE_MS);
      return;
    }
    timer = setTimeout(() => { timer = undefined; void run(); }, OCR_YIELD_MS);
  };
  const run = async () => {
    const id = pending.shift();
    if (id === undefined) return;
    active = true;
    const epoch = generation;
    try {
      await releasing;
      if (epoch !== generation || !await options.enabled() || !await options.exists(id)) return;
      const image = await options.getImage(id);
      if (!image || epoch !== generation || !await options.enabled()) return;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let text: string | null;
      try {
        text = await Promise.race([
          options.recognizer.recognize(image),
          new Promise<null>((resolve) => {
            deadline = setTimeout(() => resolve(null), OCR_JOB_TIMEOUT_MS);
          }),
        ]);
      } finally {
        clearTimeout(deadline);
      }
      if (text === null) {
        await release();
        return;
      }
      if (epoch !== generation || !await options.enabled() || !await options.exists(id)) return;
      let normalized = text.replace(/\s+/gu, " ").trim().slice(0, CLIP_FIELD_LIMITS.ocrText);
      const last = normalized.charCodeAt(normalized.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) normalized = normalized.slice(0, -1);
      await options.setOcrText(id, normalized);
    } catch {
      // OCR is optional derived work. Never log the image, result or engine error.
    } finally {
      if (epoch === generation) queued.delete(id);
      active = false;
      if (epoch === generation || pending.length) schedule();
    }
  };
  return {
    enqueue(id) {
      if (queued.has(id) || pending.length >= OCR_QUEUE_LIMIT) return;
      clearTimeout(idleTimer);
      idleTimer = undefined;
      queued.add(id);
      pending.push(id);
      schedule();
    },
    async stop() {
      generation++;
      clearTimeout(timer); clearTimeout(idleTimer);
      timer = undefined; idleTimer = undefined;
      pending.length = 0; queued.clear();
      await release();
    },
  };
}
