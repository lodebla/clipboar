import type { Worker as TesseractWorker } from "tesseract.js";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  OCR_BACKOFF_MS,
  OCR_HEARTBEAT_MS,
  OCR_TEXT_LIMIT,
  type OcrReply,
} from "../../../src/ocr-runtime/protocol";
import { createOcrRuntime, type OcrRuntimeDeps } from "../../../src/ocr-runtime/runtime";

type RecognizeResult = { data: { text: unknown } };
type Invoke = OcrRuntimeDeps["invoke"];

const IMAGE = "data:image/png;base64,AA==";

const flush = () => vi.advanceTimersByTimeAsync(0);

interface FakeEngine {
  recognize: Mock<() => Promise<RecognizeResult>>;
  terminate: Mock<() => Promise<undefined>>;
}

function fakeEngine(recognize: () => Promise<RecognizeResult> = async () => ({ data: { text: "ok" } })): FakeEngine {
  return { recognize: vi.fn(recognize), terminate: vi.fn(async () => undefined) };
}

function harness(
  options: {
    engine?: FakeEngine;
    createWorker?: OcrRuntimeDeps["createWorker"];
    invoke?: Invoke;
  } = {},
) {
  const engine = options.engine ?? fakeEngine();
  const createWorker = vi.fn<OcrRuntimeDeps["createWorker"]>(
    options.createWorker ?? (async () => engine as unknown as TesseractWorker),
  );
  const invoke = vi.fn<Invoke>(options.invoke ?? (async () => undefined));
  const runtime = createOcrRuntime({ createWorker, lstmOnly: 1, invoke });
  return { engine, createWorker, invoke, runtime };
}

/** The decoded `ocr_complete` calls, in order. */
function reports(invoke: { mock: { calls: Parameters<Invoke>[] } }) {
  return invoke.mock.calls.map(([command, args]) => ({
    command,
    jobId: args.jobId,
    reply: JSON.parse(args.replyJson) as OcrReply,
  }));
}

const kinds = (invoke: { mock: { calls: Parameters<Invoke>[] } }) => reports(invoke).map((report) => report.reply.kind);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ocr runtime: engine and reports", () => {
  it("starts a local-only ita+eng engine and reports the text through ocr_complete", async () => {
    const { createWorker, engine, invoke, runtime } = harness();
    runtime.submit("ocr-1", IMAGE);
    await flush();

    expect(createWorker).toHaveBeenCalledTimes(1);
    const [languages, oem, options] = createWorker.mock.calls[0];
    expect(languages).toBe("ita+eng");
    expect(oem).toBe(1);
    expect(options).toEqual({
      workerPath: "ocr/worker.min.js",
      corePath: "ocr/tesseract-core-lstm.wasm.js",
      langPath: "ocr",
      workerBlobURL: false,
      cacheMethod: "none",
      gzip: true,
      errorHandler: expect.any(Function),
    });
    for (const value of Object.values(options)) {
      if (typeof value === "string") expect(value).not.toMatch(/^[a-z][a-z0-9+.-]*:/iu);
    }
    expect(() => options.errorHandler?.(new Error("private"))).not.toThrow();
    expect(engine.recognize).toHaveBeenCalledWith(IMAGE, {}, { text: true });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("ocr_complete", {
      jobId: "ocr-1",
      replyJson: '{"kind":"result","text":"ok"}',
    });
  });

  it("reuses one engine for consecutive jobs", async () => {
    const { createWorker, engine, invoke, runtime } = harness();
    runtime.submit("ocr-1", IMAGE);
    await flush();
    runtime.submit("ocr-2", IMAGE);
    await flush();

    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(engine.recognize).toHaveBeenCalledTimes(2);
    expect(reports(invoke).map((report) => report.jobId)).toEqual(["ocr-1", "ocr-2"]);
  });

  it("encodes text losslessly, including characters that need escaping", async () => {
    const text = 'quote " backslash \\ newline \n astral \u{1F600} lone \ud800';
    const { invoke, runtime } = harness({ engine: fakeEngine(async () => ({ data: { text } })) });
    runtime.submit("ocr-1", IMAGE);
    await flush();

    const [report] = reports(invoke);
    expect(report.reply).toEqual({ kind: "result", text });
  });

  it("reports a bare failure without any recognized or error text", async () => {
    const secret = "SECRET recognized text";
    const { invoke, runtime } = harness({
      engine: fakeEngine(async () => {
        throw new Error(secret);
      }),
    });
    runtime.submit("ocr-1", IMAGE);
    await flush();

    expect(invoke).toHaveBeenCalledWith("ocr_complete", { jobId: "ocr-1", replyJson: '{"kind":"failure"}' });
    expect(JSON.stringify(invoke.mock.calls)).not.toContain(secret);
  });

  it("reports a failure when the engine returns no text", async () => {
    for (const text of [undefined, null, 42, { toString: () => "x" }]) {
      const { invoke, runtime } = harness({ engine: fakeEngine(async () => ({ data: { text } })) });
      runtime.submit("ocr-1", IMAGE);
      await flush();
      expect(kinds(invoke)).toEqual(["failure"]);
    }
  });

  it("passes empty text through: an image without text is a result, not a failure", async () => {
    const { invoke, runtime } = harness({ engine: fakeEngine(async () => ({ data: { text: "" } })) });
    runtime.submit("ocr-1", IMAGE);
    await flush();
    expect(reports(invoke)[0].reply).toEqual({ kind: "result", text: "" });
  });
});

describe("ocr runtime: heartbeats", () => {
  it("beats every 20 s while a job runs and stops when it ends", async () => {
    const recognition = Promise.withResolvers<RecognizeResult>();
    const { invoke, runtime } = harness({ engine: fakeEngine(() => recognition.promise) });
    runtime.submit("ocr-1", IMAGE);

    await vi.advanceTimersByTimeAsync(OCR_HEARTBEAT_MS - 1);
    expect(kinds(invoke)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(kinds(invoke)).toEqual(["heartbeat"]);
    await vi.advanceTimersByTimeAsync(2 * OCR_HEARTBEAT_MS);
    expect(kinds(invoke)).toEqual(["heartbeat", "heartbeat", "heartbeat"]);
    expect(reports(invoke).every((report) => report.jobId === "ocr-1")).toBe(true);

    recognition.resolve({ data: { text: "done" } });
    await flush();
    expect(kinds(invoke)).toEqual(["heartbeat", "heartbeat", "heartbeat", "result"]);
    await vi.advanceTimersByTimeAsync(10 * OCR_HEARTBEAT_MS);
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("also covers a slow engine initialization", async () => {
    const init = Promise.withResolvers<TesseractWorker>();
    const { engine, invoke, runtime } = harness({ createWorker: () => init.promise });
    runtime.submit("ocr-1", IMAGE);
    await vi.advanceTimersByTimeAsync(2 * OCR_HEARTBEAT_MS);
    expect(kinds(invoke)).toEqual(["heartbeat", "heartbeat"]);

    init.resolve(engine as unknown as TesseractWorker);
    await flush();
    expect(kinds(invoke)).toEqual(["heartbeat", "heartbeat", "result"]);
  });

  it("stops beating after a failed job too", async () => {
    const { invoke, runtime } = harness({
      createWorker: async () => {
        throw new Error("no engine");
      },
    });
    runtime.submit("ocr-1", IMAGE);
    await flush();
    expect(kinds(invoke)).toEqual(["failure"]);
    await vi.advanceTimersByTimeAsync(5 * OCR_HEARTBEAT_MS);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

describe("ocr runtime: initialization recovery", () => {
  // Port of tests/unit/electron/ocr-worker.test.ts: a rejected init is dropped, the engine backs
  // off, and only then tries a fresh one.
  it("drops a rejected initialization and backs off before trying a fresh engine", async () => {
    const engine = fakeEngine();
    const createWorker = vi
      .fn<OcrRuntimeDeps["createWorker"]>()
      .mockRejectedValueOnce(new Error("private"))
      .mockResolvedValue(engine as unknown as TesseractWorker);
    const { invoke, runtime } = harness({ createWorker });

    runtime.submit("ocr-1", IMAGE);
    await flush();
    runtime.submit("ocr-2", IMAGE);
    await flush();
    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(kinds(invoke)).toEqual(["failure", "failure"]);

    await vi.advanceTimersByTimeAsync(OCR_BACKOFF_MS - 1);
    runtime.submit("ocr-3", IMAGE);
    await flush();
    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(kinds(invoke)).toEqual(["failure", "failure", "failure"]);

    await vi.advanceTimersByTimeAsync(1);
    runtime.submit("ocr-4", IMAGE);
    await flush();
    expect(createWorker).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith("ocr_complete", {
      jobId: "ocr-4",
      replyJson: '{"kind":"result","text":"ok"}',
    });
  });

  it("does not back off after a recognition failure: the engine stays warm", async () => {
    const recognize = vi
      .fn<() => Promise<RecognizeResult>>()
      .mockRejectedValueOnce(new Error("bad image"))
      .mockResolvedValue({ data: { text: "fine" } });
    const { createWorker, invoke, runtime } = harness({ engine: { recognize, terminate: vi.fn(async () => undefined) } });

    runtime.submit("ocr-1", IMAGE);
    await flush();
    runtime.submit("ocr-2", IMAGE);
    await flush();
    expect(kinds(invoke)).toEqual(["failure", "result"]);
    expect(createWorker).toHaveBeenCalledTimes(1);
  });
});

describe("ocr runtime: job admission", () => {
  it("refuses a second job while one runs without disturbing the first", async () => {
    const recognition = Promise.withResolvers<RecognizeResult>();
    const { createWorker, engine, invoke, runtime } = harness({ engine: fakeEngine(() => recognition.promise) });
    runtime.submit("ocr-1", IMAGE);
    await flush();
    runtime.submit("ocr-2", IMAGE);
    await flush();
    expect(reports(invoke)).toEqual([{ command: "ocr_complete", jobId: "ocr-2", reply: { kind: "failure" } }]);

    recognition.resolve({ data: { text: "first" } });
    await flush();
    expect(reports(invoke).slice(1)).toEqual([
      { command: "ocr_complete", jobId: "ocr-1", reply: { kind: "result", text: "first" } },
    ]);
    expect(createWorker).toHaveBeenCalledTimes(1);
    expect(engine.recognize).toHaveBeenCalledTimes(1);
  });

  it("refuses anything that is not a data:image URL without starting the engine", async () => {
    const { createWorker, invoke, runtime } = harness();
    const refused = [
      "https://example.com/a.png",
      "http://127.0.0.1/a.png",
      "file:///etc/passwd",
      "blob:null/00000000",
      "data:text/html,<script>alert(1)</script>",
      "",
      42,
      null,
      undefined,
      { href: "data:image/png;base64,AA==" },
    ];
    for (const [index, image] of refused.entries()) runtime.submit(`ocr-${index}`, image);
    await flush();

    expect(createWorker).not.toHaveBeenCalled();
    expect(kinds(invoke)).toEqual(refused.map(() => "failure"));

    // The refusals did not wedge the runtime.
    runtime.submit("ocr-ok", IMAGE);
    await flush();
    expect(invoke).toHaveBeenLastCalledWith("ocr_complete", {
      jobId: "ocr-ok",
      replyJson: '{"kind":"result","text":"ok"}',
    });
  });

  it("ignores a submission without a usable job id: there is nothing to report against", async () => {
    const { createWorker, invoke, runtime } = harness();
    for (const jobId of ["", undefined, null, 7, {}]) runtime.submit(jobId, IMAGE);
    await flush();
    expect(invoke).not.toHaveBeenCalled();
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("never throws into the caller", () => {
    const { runtime } = harness({ invoke: async () => Promise.reject(new Error("refused")) });
    expect(() => runtime.submit("ocr-1", IMAGE)).not.toThrow();
    expect(() => runtime.submit("ocr-2", "nope")).not.toThrow();
  });
});

describe("ocr runtime: result size", () => {
  it("passes text of exactly the limit through verbatim, whitespace included", async () => {
    const text = "a b\n".repeat(OCR_TEXT_LIMIT / 4);
    expect(text.length).toBe(OCR_TEXT_LIMIT);
    const { invoke, runtime } = harness({ engine: fakeEngine(async () => ({ data: { text } })) });
    runtime.submit("ocr-1", IMAGE);
    await flush();
    expect(reports(invoke)[0].reply).toEqual({ kind: "result", text });
  });

  it("normalizes and cuts longer text exactly like the history queue does", async () => {
    const text = `  ${"word  \n".repeat(10_000)}`;
    expect(text.length).toBeGreaterThan(OCR_TEXT_LIMIT);
    const { invoke, runtime } = harness({ engine: fakeEngine(async () => ({ data: { text } })) });
    runtime.submit("ocr-1", IMAGE);
    await flush();

    const expected = text.replace(/\s+/gu, " ").trim().slice(0, OCR_TEXT_LIMIT);
    expect(expected.length).toBe(OCR_TEXT_LIMIT);
    expect(reports(invoke)[0].reply).toEqual({ kind: "result", text: expected });
  });

  it("never leaves half of a surrogate pair at the cut", async () => {
    const text = `a${"\u{1F600}".repeat(15_000)}`;
    const { invoke, runtime } = harness({ engine: fakeEngine(async () => ({ data: { text } })) });
    runtime.submit("ocr-1", IMAGE);
    await flush();

    const reply = reports(invoke)[0].reply;
    expect(reply.kind).toBe("result");
    if (reply.kind !== "result") return;
    expect(reply.text.length).toBe(OCR_TEXT_LIMIT - 1);
    const last = reply.text.charCodeAt(reply.text.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    expect(reply.text.length).toBeLessThanOrEqual(OCR_TEXT_LIMIT);
  });
});

describe("ocr runtime: reports and disposal", () => {
  it("ignores rejected reports: a refused reply has nobody to tell", async () => {
    const { createWorker, invoke, runtime } = harness({
      invoke: async () => {
        throw new Error("stale job");
      },
    });
    runtime.submit("ocr-1", IMAGE);
    await flush();
    runtime.submit("ocr-2", IMAGE);
    await flush();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(createWorker).toHaveBeenCalledTimes(1);
  });

  it("ignores rejected heartbeats", async () => {
    const recognition = Promise.withResolvers<RecognizeResult>();
    const { invoke, runtime } = harness({
      engine: fakeEngine(() => recognition.promise),
      invoke: async () => {
        throw new Error("stale job");
      },
    });
    runtime.submit("ocr-1", IMAGE);
    await vi.advanceTimersByTimeAsync(2 * OCR_HEARTBEAT_MS);
    expect(invoke).toHaveBeenCalledTimes(2);
    recognition.resolve({ data: { text: "late" } });
    await flush();
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("dispose terminates the engine once, and a later job builds a fresh one", async () => {
    const { createWorker, engine, runtime } = harness();
    runtime.submit("ocr-1", IMAGE);
    await flush();

    runtime.dispose();
    runtime.dispose();
    await flush();
    expect(engine.terminate).toHaveBeenCalledTimes(1);

    runtime.submit("ocr-2", IMAGE);
    await flush();
    expect(createWorker).toHaveBeenCalledTimes(2);
  });

  it("dispose before any job is a no-op", async () => {
    const { createWorker, runtime } = harness();
    expect(() => runtime.dispose()).not.toThrow();
    await flush();
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("dispose during initialization terminates the engine as soon as it exists", async () => {
    const init = Promise.withResolvers<TesseractWorker>();
    const { engine, runtime } = harness({ createWorker: () => init.promise });
    runtime.submit("ocr-1", IMAGE);
    await flush();
    runtime.dispose();
    expect(engine.terminate).not.toHaveBeenCalled();
    init.resolve(engine as unknown as TesseractWorker);
    await flush();
    expect(engine.terminate).toHaveBeenCalledTimes(1);
  });

  it("dispose swallows a failed termination and a failed initialization", async () => {
    const stubborn = fakeEngine();
    stubborn.terminate.mockRejectedValue(new Error("worker already gone"));
    const first = harness({ engine: stubborn });
    first.runtime.submit("ocr-1", IMAGE);
    await flush();
    expect(() => first.runtime.dispose()).not.toThrow();

    const failing = harness({
      createWorker: async () => {
        throw new Error("no engine");
      },
    });
    failing.runtime.submit("ocr-1", IMAGE);
    await flush();
    expect(() => failing.runtime.dispose()).not.toThrow();
    await flush();
  });
});
