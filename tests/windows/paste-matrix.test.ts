import { runMatrix, withPreparedMatrixAdapter } from "./paste-matrix";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  aggregateResults,
  evaluateGate,
  expandRuns,
  matrixIsPartial,
  parseArgs,
  parseMatrix,
  percentile,
} from "./paste-matrix-core";
import type { MatrixAttempt, MatrixOptions } from "./paste-matrix-core";

const matrix = parseMatrix(
  JSON.parse(readFileSync(join(__dirname, "paste-matrix-cases.json"), "utf8")),
);
const options: MatrixOptions = {
  adapter: "window-keystroke",
  report: "unused-matrix-report.json",
  dryRun: true,
  simulateFailureRate: 0,
};

function attempts(
  n: number,
  fails: number,
  appId = "notepad",
  latencyMs = 449,
): MatrixAttempt[] {
  return Array.from({ length: n }, (_, index) => ({
    appId,
    caseId: "plain-text",
    repetition: index + 1,
    passed: index >= fails,
    latencyMs,
    ...(index < fails ? { reason: "status mismatch" } : {}),
  }));
}

describe("paste matrix contract", () => {
  it("rejects missing fields, malformed expectations, and duplicate identities", () => {
    const raw = JSON.parse(JSON.stringify(matrix));
    delete raw.apps[0].required;
    expect(() => parseMatrix(raw)).toThrow();
    raw.apps[0].required = true;
    raw.cases[0].expected.injections = -1;
    expect(() => parseMatrix(raw)).toThrow();
    raw.cases[0].expected.injections = 1;
    raw.cases[1].id = raw.cases[0].id;
    expect(() => parseMatrix(raw)).toThrow();
    raw.cases[1].id = "unicode";
    raw.cases[0].payload = 12;
    expect(() => parseMatrix(raw)).toThrow();
  });

  it("expands 30 text repetitions and 10 image repetitions only where accepted", () => {
    const runs = expandRuns(matrix, options);
    expect(runs).toHaveLength(7 * 14 * 30 + 5 * 10);
    expect(runs.filter((run) => run.case.id === "image")).toHaveLength(50);
    expect(
      runs.every((run) => run.case.id !== "image" || run.app.acceptsImages),
    ).toBe(true);
    expect(runs.slice(0, 30).map((run) => run.repetition)).toEqual(
      Array.from({ length: 30 }, (_, i) => i + 1),
    );
    expect(
      expandRuns(matrix, {
        ...options,
        apps: ["notepad"],
        cases: ["image", "unicode"],
        repetitions: 2,
      }).map((run) => run.case.id),
    ).toEqual(["unicode", "unicode"]);
    expect(() =>
      expandRuns(matrix, { ...options, apps: ["unknown"] }),
    ).toThrow();
  });

  it("parses strict command arguments", () => {
    expect(
      parseArgs([
        "--adapter",
        "window-keystroke",
        "--report",
        "out.json",
        "--apps",
        "edge,chrome",
        "--cases",
        "unicode",
        "--repetitions",
        "2",
        "--dry-run",
        "--simulate-failure-rate",
        "0.05",
      ]),
    ).toMatchObject({
      apps: ["edge", "chrome"],
      cases: ["unicode"],
      repetitions: 2,
      simulateFailureRate: 0.05,
      dryRun: true,
    });
    expect(() => parseArgs(["--adapter", "unknown"])).toThrow();
    expect(() => parseArgs(["--repetitions", "0"])).toThrow();
    expect(() => parseArgs(["--unknown"])).toThrow();
  });

  it("uses nearest-rank percentile and excludes raw payloads from report", () => {
    expect(percentile([1, 2, 3, 4, 5, 100], 95)).toBe(100);
    expect(percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 95)).toBe(100);
    const report = aggregateResults(
      "window-keystroke",
      "dry-run",
      "2026-01-01T00:00:00.000Z",
      attempts(20, 1),
    );
    expect(report.overall).toMatchObject({
      attempts: 20,
      passes: 19,
      rate: 95,
      p95Ms: 449,
    });
    expect(report.perApp.notepad).toMatchObject({
      attempts: 20,
      passes: 19,
      rate: 95,
    });
    expect(report.perCase["plain-text"].attempts).toBe(20);
    expect(report.failures).toEqual([
      {
        appId: "notepad",
        caseId: "plain-text",
        repetition: 1,
        reason: "status mismatch",
      },
    ]);
    const leaked = aggregateResults("window-keystroke", "dry-run", "now", [
      { ...attempts(1, 1)[0], reason: "secret clipboard text: 東京 café 🦊" },
    ]);
    expect(JSON.stringify(leaked)).not.toContain("東京 café 🦊");
  });

  it("does not treat a no-injection case as a zero-millisecond paste", () => {
    const report = aggregateResults("window-keystroke", "win32", "now", [
      ...attempts(100, 2),
      {
        appId: "notepad",
        caseId: "escape",
        repetition: 1,
        passed: true,
        latencyMs: null,
        required: true,
      },
    ]);
    expect(report.overall).toMatchObject({
      attempts: 101,
      latencySamples: 100,
      p95Ms: 449,
    });
  });

  it("gates at exactly 98 percent, app 95 percent, P95 strictly under 450 ms", () => {
    const boundary = aggregateResults(
      "window-keystroke",
      "dry-run",
      "now",
      attempts(100, 2, "notepad", 449),
    );
    expect(evaluateGate(boundary)).toEqual({ pass: true, reasons: [] });
    const slow = aggregateResults(
      "window-keystroke",
      "dry-run",
      "now",
      attempts(100, 2, "notepad", 450),
    );
    expect(evaluateGate(slow).pass).toBe(false);
    const lowApp = aggregateResults("window-keystroke", "dry-run", "now", [
      ...attempts(2000, 0, "edge"),
      ...attempts(1000, 51, "notepad"),
    ]);
    expect(lowApp.overall.rate).toBeGreaterThan(98);
    expect(lowApp.perApp.notepad.rate).toBeCloseTo(94.9, 5);
    expect(evaluateGate(lowApp).reasons).toEqual(
      expect.arrayContaining([expect.stringContaining("notepad")]),
    );
  });

  it("excludes manual attempts from automated latency and rate, requiring recorded manual verification", () => {
    const report = aggregateResults("window-keystroke", "win32", "now", [
      ...attempts(100, 2),
      {
        appId: "collaboration",
        caseId: "plain-text",
        repetition: 1,
        passed: true,
        latencyMs: null,
        manual: true,
        required: true,
      },
    ]);
    expect(report.overall).toMatchObject({
      attempts: 100,
      passes: 98,
      rate: 98,
      p95Ms: 449,
    });
    expect(report.perApp.collaboration).toMatchObject({
      attempts: 0,
      manualAttempts: 1,
      manualPasses: 1,
    });
    expect(evaluateGate(report).reasons).toEqual(
      expect.arrayContaining([expect.stringContaining("collaboration")]),
    );
    report.manualVerification = ["collaboration"];
    expect(evaluateGate(report)).toEqual({
      pass: true,
      reasons: ["collaboration verified manually"],
    });
    report.perApp.collaboration.manualAttempts = 0;
    expect(evaluateGate(report).pass).toBe(false);
  });

  it("rejects a subset gate even when all selected attempts pass", () => {
    expect(matrixIsPartial(matrix, options)).toBe(false);
    expect(matrixIsPartial(matrix, { ...options, apps: ["notepad"] })).toBe(
      true,
    );
    expect(matrixIsPartial(matrix, { ...options, cases: ["plain-text"] })).toBe(
      true,
    );
    expect(
      matrixIsPartial({ apps: [matrix.apps[0]], cases: matrix.cases }, options),
    ).toBe(true);
    expect(matrixIsPartial(matrix, { ...options, repetitions: 2 })).toBe(true);
    const report = aggregateResults(
      "window-keystroke",
      "dry-run",
      "now",
      attempts(100, 0),
    );
    report.partial = true;
    expect(evaluateGate(report)).toEqual({
      pass: false,
      reasons: ["partial matrix"],
    });
  });
});

describe("transaction-backed dry run", () => {
  it("exercises every text case through capture, coordinator, and the real transaction service", async () => {
    const directory = mkdtempSync(join(tmpdir(), "paste-matrix-test-"));
    try {
      const reduced = {
        ...matrix,
        apps: [matrix.apps[0]],
        cases: matrix.cases.filter((entry) => entry.kind === "text"),
      };
      const report = await runMatrix(
        { ...options, report: join(directory, "text.json"), repetitions: 2 },
        reduced,
      );
      expect(report.overall).toMatchObject({
        attempts: 28,
        passes: 28,
        rate: 100,
      });
      expect(report.partial).toBe(true);
      expect(report.perCase["empty-input"].passes).toBe(2);
      expect(report.perCase["closed-target"].passes).toBe(2);
      expect(report.perCase["changed-target"].passes).toBe(2);
      expect(report.perCase["double-enter"].passes).toBe(2);
      expect(report.perCase.escape.passes).toBe(2);
      expect(report.perCase["copy-only-fallback"].passes).toBe(2);
      expect(report.perCase["retained-armory"].passes).toBe(2);
      expect(report.perCase["restored-clipboard"].passes).toBe(2);
      expect(report.perCase["external-mutation"].passes).toBe(2);
      expect(report.failures).toEqual([]);
      const persisted = JSON.parse(
        readFileSync(join(directory, "text.json"), "utf8"),
      );
      expect(persisted.overall).toEqual(report.overall);
      expect(persisted.gate).toMatchObject({
        pass: false,
        reasons: expect.arrayContaining(["partial matrix"]),
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("exercises image injection in an accepting app", async () => {
    const directory = mkdtempSync(join(tmpdir(), "paste-matrix-test-"));
    try {
      const report = await runMatrix(
        {
          ...options,
          report: join(directory, "image.json"),
          apps: ["chrome"],
          cases: ["image"],
          repetitions: 2,
        },
        matrix,
      );
      expect(report.overall).toMatchObject({
        attempts: 2,
        passes: 2,
        rate: 100,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects observable mismatches rather than merely completing the transaction", async () => {
    const directory = mkdtempSync(join(tmpdir(), "paste-matrix-test-"));
    try {
      const wrongTarget = {
        ...matrix.cases.find((entry) => entry.id === "caret-insertion")!,
      };
      wrongTarget.expected = {
        ...wrongTarget.expected,
        targetText: "incorrect",
      };
      const wrongCount = {
        ...matrix.cases.find((entry) => entry.id === "double-enter")!,
      };
      wrongCount.expected = { ...wrongCount.expected, injections: 2 };
      const wrongClipboard = {
        ...matrix.cases.find((entry) => entry.id === "external-mutation")!,
      };
      wrongClipboard.expected = {
        ...wrongClipboard.expected,
        clipboardAfter: "previous",
      };
      const altered = {
        apps: [matrix.apps[0]],
        cases: [wrongTarget, wrongCount, wrongClipboard],
      };
      const report = await runMatrix(
        { ...options, report: join(directory, "failure.json"), repetitions: 1 },
        altered,
      );
      expect(report.overall).toMatchObject({ attempts: 3, passes: 0 });
      expect(report.failures.map((failure) => failure.reason)).toEqual([
        "target mismatch",
        "injection mismatch",
        "clipboard mismatch",
      ]);
      expect(JSON.stringify(report)).not.toContain("transient");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not accept an empty paste when the selected sentinel remains", async () => {
    const directory = mkdtempSync(join(tmpdir(), "paste-matrix-test-"));
    try {
      const empty = {
        ...matrix.cases.find((entry) => entry.id === "empty-input")!,
      };
      empty.expected = {
        ...empty.expected,
        targetText: empty.initialTarget.text,
      };
      const report = await runMatrix(
        { ...options, report: join(directory, "empty.json"), repetitions: 1 },
        { apps: [matrix.apps[0]], cases: [empty] },
      );
      expect(report.perCase["empty-input"].passes).toBe(0);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not let the expected clipboard state control Armory retention", async () => {
    const directory = mkdtempSync(join(tmpdir(), "paste-matrix-test-"));
    try {
      const retained = {
        ...matrix.cases.find((entry) => entry.id === "retained-armory")!,
      };
      retained.expected = { ...retained.expected, clipboardAfter: "previous" };
      const report = await runMatrix(
        { ...options, report: join(directory, "oracle.json"), repetitions: 1 },
        { apps: [matrix.apps[0]], cases: [retained] },
      );
      expect(report.failures).toEqual([
        {
          appId: "notepad",
          caseId: "retained-armory",
          repetition: 1,
          reason: "clipboard mismatch",
        },
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("native adapter matrix lifecycle", () => {
  it("warms one adapter before sharing it across repetitions and disposes it", async () => {
    let ready = false;
    const adapter = {
      async warm() {
        await Promise.resolve();
        ready = true;
      },
      dispose: async () => undefined,
      capture: async () => null,
      isValid: async () => false,
      reactivate: async () => false,
      injectPaste: async () => "failed" as const,
    };
    const createAdapter = vi.fn(() => adapter);
    const warm = vi.spyOn(adapter, "warm");
    const dispose = vi.spyOn(adapter, "dispose");

    const repetitions = await withPreparedMatrixAdapter(
      createAdapter,
      async (sharedAdapter) => {
        expect(ready).toBe(true);
        await sharedAdapter.capture();
        await sharedAdapter.capture();
        return 2;
      },
    );

    expect(repetitions).toBe(2);
    expect(createAdapter).toHaveBeenCalledOnce();
    expect(warm).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("disposes the warmed adapter when a matrix attempt throws", async () => {
    const adapter = {
      warm: async () => undefined,
      dispose: vi.fn(async () => undefined),
      capture: async () => null,
      isValid: async () => false,
      reactivate: async () => false,
      injectPaste: async () => "failed" as const,
    };

    await expect(
      withPreparedMatrixAdapter(
        () => adapter,
        async () => {
          throw new Error("fixture attempt failed");
        },
      ),
    ).rejects.toThrow("fixture attempt failed");

    expect(adapter.dispose).toHaveBeenCalledOnce();
  });
});
