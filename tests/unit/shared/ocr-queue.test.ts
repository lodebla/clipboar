import { afterEach, describe, expect, it, vi } from "vitest";
import { createOcrQueue, OCR_IDLE_MS, OCR_JOB_TIMEOUT_MS, OCR_QUEUE_LIMIT } from "../../../src/shared/ocr-queue";

function harness() {
  let enabled = true;
  let locked = false;
  const images = new Set(Array.from({ length: 40 }, (_, index) => String(index)));
  const pending: Array<{ promise: Promise<string>; resolve(value: string): void }> = [];
  const recognize = vi.fn(async (_content: string) => {
    const result = Promise.withResolvers<string>();
    pending.push(result);
    return result.promise;
  });
  const terminate = vi.fn(async () => {});
  const setOcrText = vi.fn(async (_id: string, _text: string) => {});
  const getImage = vi.fn(async (id: string) => images.has(id) ? `image:${id}` : null);
  const queue = createOcrQueue({
    enabled: async () => enabled && !locked,
    getImage,
    exists: async (id) => images.has(id),
    setOcrText,
    recognizer: { recognize, terminate },
  });
  return { queue, recognize, terminate, setOcrText, getImage, pending, images,
    disable: () => { enabled = false; }, lock: () => { locked = true; } };
}

afterEach(() => vi.useRealTimers());

describe("new-capture OCR queue", () => {
  it("runs serially, deduplicates pending ids and writes metadata without recapture", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.queue.enqueue("0"); h.queue.enqueue("0"); h.queue.enqueue("1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.recognize).toHaveBeenCalledTimes(1);
    h.pending[0]!.resolve("  Ciao\t mondo\n\n Hello  ");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.setOcrText).toHaveBeenCalledWith("0", "Ciao mondo Hello");
    expect(h.recognize).toHaveBeenCalledTimes(2);
    h.pending[1]!.resolve("second");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.setOcrText).toHaveBeenCalledTimes(2);
    await h.queue.stop();
  });

  it.each(["deleted", "disabled", "locked"])("skips %s clips before reading original bytes", async (state) => {
    vi.useFakeTimers();
    const h = harness(); h.queue.enqueue("0");
    if (state === "deleted") h.images.delete("0");
    if (state === "disabled") h.disable();
    if (state === "locked") h.lock();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.recognize).not.toHaveBeenCalled();
    expect(h.getImage).not.toHaveBeenCalled();
    expect(h.setOcrText).not.toHaveBeenCalled();
    await h.queue.stop();
  });

  it.each(["deleted", "disabled", "locked"])("discards a result when %s during recognition", async (state) => {
    vi.useFakeTimers();
    const h = harness(); h.queue.enqueue("0");
    await vi.advanceTimersByTimeAsync(1000);
    if (state === "deleted") h.images.delete("0");
    if (state === "disabled") h.disable();
    if (state === "locked") h.lock();
    h.pending[0]!.resolve("private text");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.setOcrText).not.toHaveBeenCalled();
    await h.queue.stop();
  });

  it("caps text at 20,000 UTF-16 units and releases idle worker memory", async () => {
    vi.useFakeTimers();
    const h = harness(); h.queue.enqueue("0");
    await vi.advanceTimersByTimeAsync(1000);
    h.pending[0]!.resolve("x".repeat(20010));
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.setOcrText).toHaveBeenCalledWith("0", "x".repeat(20000));
    await vi.advanceTimersByTimeAsync(OCR_IDLE_MS);
    expect(h.terminate).toHaveBeenCalledTimes(1);
    await h.queue.stop();
  });

  it("bounds pending work and cancels without storing a stale result", async () => {
    vi.useFakeTimers();
    const h = harness();
    for (let i = 0; i < 40; i++) h.queue.enqueue(String(i));
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < OCR_QUEUE_LIMIT; i++) {
      h.pending[i]!.resolve("text");
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(h.recognize).toHaveBeenCalledTimes(OCR_QUEUE_LIMIT);
    h.queue.enqueue("39");
    await vi.advanceTimersByTimeAsync(1000);
    await h.queue.stop();
    h.pending[OCR_QUEUE_LIMIT]!.resolve("stale");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.setOcrText).toHaveBeenCalledTimes(OCR_QUEUE_LIMIT);
  });

  it("never cuts a surrogate pair when capping", async () => {
    vi.useFakeTimers();
    const h = harness(); h.queue.enqueue("0");
    await vi.advanceTimersByTimeAsync(1000);
    h.pending[0]!.resolve(`${"x".repeat(19_999)}😀 tail`);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.setOcrText).toHaveBeenCalledWith("0", "x".repeat(19_999));
    await h.queue.stop();
  });

  it("abandons a hung recognition at the job deadline, releases the engine and continues", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.queue.enqueue("0"); h.queue.enqueue("1");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.recognize).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(OCR_JOB_TIMEOUT_MS);
    expect(h.terminate).toHaveBeenCalledTimes(1);
    expect(h.setOcrText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.recognize).toHaveBeenCalledTimes(2);
    h.pending[1]!.resolve("next clip");
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.setOcrText).toHaveBeenCalledWith("1", "next clip");
    await h.queue.stop();
  });
});
