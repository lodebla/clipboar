type PasteAdapter = "window-keystroke" | "powershell-uia" | "dotnet-helper";
export type PasteResultStatus =
  | "confirmed"
  | "injected-unverified"
  | "copied-only"
  | "target-stale"
  | "permission-denied"
  | "unsupported";
type MatrixSource = "tooltip" | "quick-armory";

export interface MatrixApp {
  id: string;
  label: string;
  required: boolean;
  driver: "notepad" | "browser" | "vscode" | "word" | "collaboration";
  acceptsImages: boolean;
  alternatives?: string[];
}
export interface MatrixCase {
  id: string;
  kind: "text" | "image";
  repetitions: number;
  source: MatrixSource;
  retainConfirmedItemInClipboard?: boolean;
  initialTarget: {
    text: string;
    mode: "end" | "caret" | "selection" | "closed" | "changed" | "none";
    start?: number;
    end?: number;
  };
  payload: string;
  expected: {
    targetText: string;
    statuses: PasteResultStatus[];
    clipboardAfter: "payload" | "previous" | "external";
    injections: number;
  };
  notes: string;
}
export interface PasteMatrix {
  apps: MatrixApp[];
  cases: MatrixCase[];
}
export interface MatrixOptions {
  adapter: PasteAdapter;
  report: string;
  apps?: string[];
  cases?: string[];
  repetitions?: number;
  dryRun: boolean;
  simulateFailureRate: number;
}
export interface MatrixRun {
  app: MatrixApp;
  case: MatrixCase;
  repetition: number;
}
export interface MatrixAttempt {
  appId: string;
  caseId: string;
  repetition: number;
  passed: boolean;
  latencyMs: number | null;
  reason?: string;
  manual?: boolean;
  required?: boolean;
}
interface MatrixStats {
  attempts: number;
  passes: number;
  rate: number;
  p95Ms: number;
  latencySamples: number;
  manualAttempts: number;
  manualPasses: number;
}
export interface MatrixReport {
  adapter: PasteAdapter;
  environment: string;
  startedAt: string;
  perApp: Record<string, MatrixStats & { required: boolean; manual?: boolean }>;
  perCase: Record<string, MatrixStats>;
  overall: MatrixStats;
  partial?: boolean;
  manualVerification?: string[];
  failures: {
    appId: string;
    caseId: string;
    repetition: number;
    reason: string;
  }[];
}

const ADAPTERS: PasteAdapter[] = [
  "window-keystroke",
  "powershell-uia",
  "dotnet-helper",
];
const STATUSES: PasteResultStatus[] = [
  "confirmed",
  "injected-unverified",
  "copied-only",
  "target-stale",
  "permission-denied",
  "unsupported",
];
const MODES = ["end", "caret", "selection", "closed", "changed", "none"];
const DRIVERS = ["notepad", "browser", "vscode", "word", "collaboration"];
const CLIPBOARD_AFTER = ["payload", "previous", "external"] as const;

function record(value: unknown, location: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${location} must be an object`);
  return value as Record<string, unknown>;
}
function nonempty(value: unknown, location: string): string {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new Error(`${location} must be a nonempty string`);
  return value;
}
function choice<T extends string>(
  value: unknown,
  options: readonly T[],
  location: string,
): T {
  if (typeof value !== "string" || !options.includes(value as T))
    throw new Error(`${location} is invalid`);
  return value as T;
}
function integer(value: unknown, location: string, minimum = 0): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum
  )
    throw new Error(`${location} must be an integer >= ${minimum}`);
  return value;
}
function bool(value: unknown, location: string): boolean {
  if (typeof value !== "boolean")
    throw new Error(`${location} must be boolean`);
  return value;
}

export function parseMatrix(input: unknown): PasteMatrix {
  const raw = record(input, "matrix");
  if (
    !Array.isArray(raw.apps) ||
    raw.apps.length === 0 ||
    !Array.isArray(raw.cases) ||
    raw.cases.length === 0
  )
    throw new Error("matrix apps and cases must be nonempty arrays");
  const apps = raw.apps.map((item, index): MatrixApp => {
    const app = record(item, `apps[${index}]`);
    const alternatives = app.alternatives;
    if (
      alternatives !== undefined &&
      (!Array.isArray(alternatives) || alternatives.length === 0)
    )
      throw new Error("alternatives must be a nonempty array");
    return {
      id: nonempty(app.id, "app.id"),
      label: nonempty(app.label, "app.label"),
      required: bool(app.required, "app.required"),
      driver: choice(app.driver, DRIVERS, "app.driver") as MatrixApp["driver"],
      acceptsImages: bool(app.acceptsImages, "app.acceptsImages"),
      ...(alternatives === undefined
        ? {}
        : {
            alternatives: alternatives.map((value) =>
              nonempty(value, "alternative"),
            ),
          }),
    };
  });
  const cases = raw.cases.map((item, index): MatrixCase => {
    const entry = record(item, `cases[${index}]`);
    const initial = record(entry.initialTarget, "case.initialTarget");
    const expected = record(entry.expected, "case.expected");
    const mode = choice(
      initial.mode,
      MODES,
      "initialTarget.mode",
    ) as MatrixCase["initialTarget"]["mode"];
    const text = initial.text;
    if (typeof text !== "string")
      throw new Error("initialTarget.text must be a string");
    const start =
      initial.start === undefined
        ? undefined
        : integer(initial.start, "initialTarget.start");
    const end =
      initial.end === undefined
        ? undefined
        : integer(initial.end, "initialTarget.end");
    if (
      (mode === "caret" || mode === "selection") &&
      (start === undefined || start > text.length)
    )
      throw new Error("caret/selection start is invalid");
    if (
      mode === "selection" &&
      (end === undefined || end < start! || end > text.length)
    )
      throw new Error("selection end is invalid");
    if (
      !Array.isArray(expected.statuses) ||
      expected.statuses.some((status) => !STATUSES.includes(status))
    )
      throw new Error("expected.statuses is invalid");
    if (typeof expected.targetText !== "string")
      throw new Error("expected.targetText must be a string");
    if (typeof entry.payload !== "string")
      throw new Error("case.payload must be a string");
    const kind = choice(
      entry.kind,
      ["text", "image"],
      "case.kind",
    ) as MatrixCase["kind"];
    if (kind === "image" && !entry.payload.startsWith("data:image/"))
      throw new Error("image payload must be an image data URL");
    return {
      id: nonempty(entry.id, "case.id"),
      kind,
      repetitions: integer(entry.repetitions, "case.repetitions", 1),
      source: choice(entry.source, ["tooltip", "quick-armory"], "case.source"),
      ...(entry.retainConfirmedItemInClipboard === undefined
        ? {}
        : {
            retainConfirmedItemInClipboard: bool(
              entry.retainConfirmedItemInClipboard,
              "case.retainConfirmedItemInClipboard",
            ),
          }),
      initialTarget: {
        text,
        mode,
        ...(start === undefined ? {} : { start }),
        ...(end === undefined ? {} : { end }),
      },
      payload: entry.payload,
      expected: {
        targetText: expected.targetText,
        statuses: expected.statuses as PasteResultStatus[],
        clipboardAfter: choice(
          expected.clipboardAfter,
          CLIPBOARD_AFTER,
          "expected.clipboardAfter",
        ),
        injections: integer(expected.injections, "expected.injections"),
      },
      notes: nonempty(entry.notes, "case.notes"),
    };
  });
  for (const [label, values] of [
    ["app", apps],
    ["case", cases],
  ] as const) {
    if (new Set(values.map((value) => value.id)).size !== values.length)
      throw new Error(`duplicate ${label} id`);
  }
  return { apps, cases };
}

export function parseArgs(argv: string[]): MatrixOptions {
  const result: MatrixOptions = {
    adapter: "window-keystroke",
    report: "artifacts/paste-window-keystroke.json",
    dryRun: false,
    simulateFailureRate: 0,
  };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (seen.has(flag)) throw new Error(`duplicate argument: ${flag}`);
    seen.add(flag);
    if (flag === "--dry-run") {
      result.dryRun = true;
      continue;
    }
    const value = argv[++i];
    if (!value || value.startsWith("--"))
      throw new Error(`missing value for ${flag}`);
    if (flag === "--adapter") result.adapter = choice(value, ADAPTERS, flag);
    else if (flag === "--report") result.report = nonempty(value, flag);
    else if (flag === "--apps" || flag === "--cases") {
      const ids = value.split(",").map((id) => nonempty(id.trim(), flag));
      if (new Set(ids).size !== ids.length)
        throw new Error(`duplicate ${flag} selection`);
      if (flag === "--apps") result.apps = ids;
      else result.cases = ids;
    } else if (flag === "--repetitions")
      result.repetitions = integer(Number(value), flag, 1);
    else if (flag === "--simulate-failure-rate") {
      const rate = Number(value);
      if (!Number.isFinite(rate) || rate < 0 || rate > 1 || value.trim() === "")
        throw new Error("failure rate must be between 0 and 1");
      result.simulateFailureRate = rate;
    } else throw new Error(`unknown argument: ${flag}`);
  }
  if (!result.dryRun && result.simulateFailureRate !== 0)
    throw new Error("simulated failures require --dry-run");
  return result;
}

export function expandRuns(
  matrix: PasteMatrix,
  options: MatrixOptions,
): MatrixRun[] {
  for (const id of options.apps ?? [])
    if (!matrix.apps.some((app) => app.id === id))
      throw new Error(`unknown app: ${id}`);
  for (const id of options.cases ?? [])
    if (!matrix.cases.some((entry) => entry.id === id))
      throw new Error(`unknown case: ${id}`);
  const runs: MatrixRun[] = [];
  for (const app of matrix.apps) {
    if (options.apps && !options.apps.includes(app.id)) continue;
    for (const entry of matrix.cases) {
      if (options.cases && !options.cases.includes(entry.id)) continue;
      if (entry.kind === "image" && !app.acceptsImages) continue;
      for (
        let repetition = 1;
        repetition <= (options.repetitions ?? entry.repetitions);
        repetition++
      )
        runs.push({ app, case: entry, repetition });
    }
  }
  if (runs.length === 0)
    throw new Error("selection contains no applicable cases");
  return runs;
}

const REQUIRED_APP_IDS = [
  "notepad",
  "chrome",
  "edge",
  "firefox",
  "vscode",
  "word",
  "collaboration",
];
const REQUIRED_CASE_IDS = [
  "plain-text",
  "unicode",
  "multiline",
  "caret-insertion",
  "selection-replacement",
  "empty-input",
  "image",
  "closed-target",
  "changed-target",
  "double-enter",
  "escape",
  "copy-only-fallback",
  "retained-armory",
  "restored-clipboard",
  "external-mutation",
];

/** A filtered or shortened run provides diagnostics, never promotion evidence. */
export function matrixIsPartial(
  matrix: PasteMatrix,
  options: MatrixOptions,
): boolean {
  const apps = matrix.apps.filter(
    (app) => !options.apps || options.apps.includes(app.id),
  );
  const cases = matrix.cases.filter(
    (entry) => !options.cases || options.cases.includes(entry.id),
  );
  return (
    REQUIRED_APP_IDS.some((id) => !apps.some((app) => app.id === id)) ||
    REQUIRED_CASE_IDS.some((id) => !cases.some((entry) => entry.id === id)) ||
    cases.some(
      (entry) =>
        options.repetitions !== undefined &&
        options.repetitions < entry.repetitions,
    )
  );
}

/** Nearest-rank percentile; empty samples have no latency. */
export function percentile(samples: number[], rank: number): number {
  if (samples.length === 0) return 0;
  if (!Number.isFinite(rank) || rank <= 0 || rank > 100)
    throw new Error("percentile rank must be in (0,100]");
  const ordered = [...samples].sort((a, b) => a - b);
  return ordered[Math.ceil((ordered.length * rank) / 100) - 1];
}
function stats(attempts: MatrixAttempt[]): MatrixStats {
  const automated = attempts.filter((attempt) => !attempt.manual);
  const manual = attempts.filter((attempt) => attempt.manual);
  const passes = automated.filter((attempt) => attempt.passed).length;
  const latencies = automated.flatMap((attempt) =>
    attempt.latencyMs === null ? [] : [attempt.latencyMs],
  );
  return {
    attempts: automated.length,
    passes,
    rate: automated.length ? (passes / automated.length) * 100 : 0,
    p95Ms: percentile(latencies, 95),
    latencySamples: latencies.length,
    manualAttempts: manual.length,
    manualPasses: manual.filter((attempt) => attempt.passed).length,
  };
}

/** Only stable reason codes enter reports; never interpolate exception messages or clip content. */
const SAFE_REASONS: Record<string, true> = {
  "status mismatch": true,
  "target mismatch": true,
  "clipboard mismatch": true,
  "injection mismatch": true,
  "driver unavailable": true,
  "operator rejected": true,
  "operator unavailable": true,
  "transaction failed": true,
  "simulation failure": true,
  "verification failed": true,
};
function safeReason(reason: string | undefined): string {
  return reason && Object.hasOwn(SAFE_REASONS, reason)
    ? reason
    : "verification failed";
}
export function aggregateResults(
  adapter: PasteAdapter,
  environment: string,
  startedAt: string,
  results: MatrixAttempt[],
): MatrixReport {
  const perApp: MatrixReport["perApp"] = {};
  const perCase: MatrixReport["perCase"] = {};
  for (const attempt of results) {
    if (
      attempt.latencyMs !== null &&
      (!Number.isFinite(attempt.latencyMs) || attempt.latencyMs < 0)
    )
      throw new Error("invalid latency");
    if (!(attempt.appId in perApp)) {
      const matches = results.filter((value) => value.appId === attempt.appId);
      perApp[attempt.appId] = {
        ...stats(matches),
        required: matches.some((value) => value.required !== false),
        ...(matches.some((value) => value.manual) ? { manual: true } : {}),
      };
    }
    if (!(attempt.caseId in perCase))
      perCase[attempt.caseId] = stats(
        results.filter((value) => value.caseId === attempt.caseId),
      );
  }
  return {
    adapter,
    environment,
    startedAt,
    perApp,
    perCase,
    overall: stats(results),
    failures: results
      .filter((attempt) => !attempt.passed)
      .map((attempt) => ({
        appId: attempt.appId,
        caseId: attempt.caseId,
        repetition: attempt.repetition,
        reason: safeReason(attempt.reason),
      })),
  };
}
export function evaluateGate(report: MatrixReport): {
  pass: boolean;
  reasons: string[];
} {
  const failures: string[] = [];
  const reasons: string[] = [];
  if (report.partial) failures.push("partial matrix");
  if (report.overall.attempts === 0 || report.overall.rate < 98)
    failures.push(`overall rate ${report.overall.rate}% is below 98%`);
  for (const [id, app] of Object.entries(report.perApp)) {
    if (app.manualAttempts > 0) {
      if (
        app.manualPasses !== app.manualAttempts ||
        !report.manualVerification?.includes(id)
      )
        failures.push(`${id} requires verified manual attempts`);
      else reasons.push(`${id} verified manually`);
    } else if (app.required && app.rate < 95)
      failures.push(`${id} rate ${app.rate}% is below 95%`);
  }
  if (report.overall.latencySamples === 0 || report.overall.p95Ms >= 450)
    failures.push(
      `overall P95 ${report.overall.p95Ms} ms must be below 450 ms`,
    );
  return { pass: failures.length === 0, reasons: [...failures, ...reasons] };
}
