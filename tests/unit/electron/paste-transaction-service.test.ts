import { beforeAll, describe, expect, it, vi, type Mock } from "vitest";
import {
  isPasteResultStatus,
  type PasteAdapter,
  type PasteResult,
  type PasteTargetLease,
  type PasteTransactionRequest,
} from "../../../src/shared/paste-contracts";
import type { HistoryPayload } from "../../../src/shared/history-repository";
import type { ClipboardType } from "../../../src/shared/types";
import {
  createWriteSuppression,
  type WriteSuppression,
  type WriteSuppressionEntry,
} from "../../../src-electron/clipboard/write-suppression";

const MODULE_SPECIFIER =
  "../../../src-electron/paste/paste-transaction-service";
const MODULE_RESOLVED_SUFFIX = "/src-electron/paste/paste-transaction-service";
const MODULE_PATHNAME = new URL(MODULE_SPECIFIER, import.meta.url).pathname;
const MODULE_BASENAME = "paste-transaction-service";

type Awaitable<T> = T | Promise<T>;
type InjectionResult = "confirmed" | "unverified" | "failed";
type PhysicalClipboardType = "text" | "image";

interface ClipboardSnapshot {
  type: PhysicalClipboardType;
  content: string;
}

interface ClipboardPort {
  writeText(content: string): Awaitable<void>;
  writeImage(content: string): Awaitable<void>;
  readText(): string;
  readImage(): string;
  snapshot?(): ClipboardSnapshot;
}

interface PasteTargetAdapterPort {
  capture(): Promise<PasteTargetLease | null>;
  isValid(lease: PasteTargetLease): Promise<boolean>;
  reactivate(lease: PasteTargetLease): Promise<boolean>;
  injectPaste(lease: PasteTargetLease): Promise<InjectionResult>;
}

interface TransactionDeps {
  clipboard: ClipboardPort;
  suppression: WriteSuppression;
  adapter: PasteTargetAdapterPort;
  overlays: {
    hideTooltip(): Awaitable<void>;
    hideArmory(): Awaitable<void>;
  };
  delayMs: (() => number) | number;
  sleep(ms: number): Promise<void>;
  now?: () => number;
  logger?: {
    warn?(...args: unknown[]): void;
    error?(...args: unknown[]): void;
  };
}

interface PasteTransactionService {
  paste(request: PasteTransactionRequest): Promise<PasteResult>;
}

type PasteTransactionFactory = (
  deps: TransactionDeps,
) => PasteTransactionService;

let createPasteTransactionService: PasteTransactionFactory | undefined;

function isMissingProductionModule(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const namesTarget =
    error.message.includes(MODULE_SPECIFIER) ||
    error.message.includes(MODULE_PATHNAME) ||
    error.message.includes(MODULE_RESOLVED_SUFFIX) ||
    error.message.includes(MODULE_BASENAME);
  if (!namesTarget) return false;

  const code = (error as Error & { code?: string }).code;
  return (
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND" ||
    /cannot find module|failed to load url|failed to resolve import|unknown variable dynamic import|does not exist/i.test(
      error.message,
    )
  );
}

// The production module intentionally does not exist during RED, so a static
// import would fail before the assertion-specific contract can execute.
beforeAll(async () => {
  try {
    const productionModule = (await import(
      /* @vite-ignore */ MODULE_SPECIFIER
    )) as {
      createPasteTransactionService?: PasteTransactionFactory;
    };
    createPasteTransactionService =
      productionModule.createPasteTransactionService;
  } catch (error) {
    if (!isMissingProductionModule(error)) throw error;
  }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.resolve();
  }
}

class DeterministicClock {
  private currentTime = 10_000;
  private sleepers: Array<{ dueAt: number; resolve: () => void }> = [];

  constructor(private readonly order: string[]) {}

  readonly now = (): number => this.currentTime;

  readonly sleep = vi.fn((ms: number): Promise<void> => {
    this.order.push(`sleep:${ms}`);
    return new Promise<void>((resolve) => {
      this.sleepers.push({ dueAt: this.currentTime + ms, resolve });
    });
  });

  pendingDurations(): number[] {
    return this.sleepers.map(({ dueAt }) =>
      Math.max(0, dueAt - this.currentTime),
    );
  }

  async advanceBy(ms: number): Promise<void> {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error("Clock advances must be finite and nonnegative");
    }

    this.currentTime += ms;
    for (let turn = 0; turn < 20; turn += 1) {
      const due = this.sleepers.filter(
        ({ dueAt }) => dueAt <= this.currentTime,
      );
      if (due.length === 0) {
        await Promise.resolve();
        if (!this.sleepers.some(({ dueAt }) => dueAt <= this.currentTime)) {
          break;
        }
        continue;
      }

      this.sleepers = this.sleepers.filter(
        ({ dueAt }) => dueAt > this.currentTime,
      );
      for (const sleeper of due) sleeper.resolve();
      await Promise.resolve();
    }
    await flushMicrotasks();
  }
}

interface FakeClipboardOptions {
  initial?: ClipboardSnapshot;
  writeTextError?: Error;
  writeImageError?: Error;
  writeTextGate?: Deferred<void>;
}

class FakeClipboard {
  private current: ClipboardSnapshot;

  constructor(
    private readonly order: string[],
    private readonly options: FakeClipboardOptions = {},
  ) {
    this.current = options.initial ?? { type: "text", content: "" };
  }

  readonly writeText = vi.fn((content: string): Awaitable<void> => {
    this.order.push("clipboard.writeText");
    if (this.options.writeTextError) throw this.options.writeTextError;
    this.current = { type: "text", content };
    return this.options.writeTextGate?.promise;
  });

  readonly writeImage = vi.fn((content: string): Awaitable<void> => {
    this.order.push("clipboard.writeImage");
    if (this.options.writeImageError) throw this.options.writeImageError;
    this.current = { type: "image", content };
  });

  readonly readText = vi.fn((): string => {
    this.order.push("clipboard.readText");
    return this.current.type === "text" ? this.current.content : "";
  });

  readonly readImage = vi.fn((): string => {
    this.order.push("clipboard.readImage");
    return this.current.type === "image" ? this.current.content : "";
  });

  readonly snapshot = vi.fn((): ClipboardSnapshot => {
    this.order.push("clipboard.snapshot");
    return { ...this.current };
  });

  value(): ClipboardSnapshot {
    return { ...this.current };
  }

  externalWriteText(content: string): void {
    this.current = { type: "text", content };
  }
}

interface HarnessOptions extends FakeClipboardOptions {
  delayMs?: number;
  valid?: boolean | Error;
  reactivated?: boolean | Error;
  injection?: InjectionResult | Error;
  injectionGate?: Deferred<InjectionResult>;
  overlayError?: Error;
}

interface InstrumentedAdapter {
  capture: Mock<() => Promise<PasteTargetLease | null>>;
  isValid: Mock<(lease: PasteTargetLease) => Promise<boolean>>;
  reactivate: Mock<(lease: PasteTargetLease) => Promise<boolean>>;
  injectPaste: Mock<(lease: PasteTargetLease) => Promise<InjectionResult>>;
}

interface Harness {
  service: PasteTransactionService;
  clipboard: FakeClipboard;
  suppression: WriteSuppression;
  arm: Mock<(entry: WriteSuppressionEntry) => void>;
  adapter: InstrumentedAdapter;
  overlays: {
    hideTooltip: Mock<() => Promise<void>>;
    hideArmory: Mock<() => Promise<void>>;
  };
  logger: {
    warn: Mock<(...args: unknown[]) => void>;
    error: Mock<(...args: unknown[]) => void>;
  };
  clock: DeterministicClock;
  order: string[];
}

function configuredValue<T>(configured: T | Error): T {
  if (configured instanceof Error) throw configured;
  return configured;
}

function createHarness(
  factory: PasteTransactionFactory,
  options: HarnessOptions = {},
): Harness {
  const order: string[] = [];
  const clock = new DeterministicClock(order);
  const clipboard = new FakeClipboard(order, options);
  const suppressionRegistry = createWriteSuppression(clock.now);
  const arm = vi.fn((entry: WriteSuppressionEntry): void => {
    order.push("suppression.arm");
    suppressionRegistry.arm(entry);
  });
  const suppression: WriteSuppression = {
    arm,
    shouldSuppress: vi.fn((type: ClipboardType, fingerprint: string) =>
      suppressionRegistry.shouldSuppress(type, fingerprint),
    ),
  };

  const adapter = {
    capture: vi.fn(async (): Promise<PasteTargetLease | null> => BASE_LEASE),
    isValid: vi.fn(async (): Promise<boolean> => {
      order.push("adapter.isValid");
      return configuredValue(options.valid ?? true);
    }),
    reactivate: vi.fn(async (): Promise<boolean> => {
      order.push("adapter.reactivate");
      return configuredValue(options.reactivated ?? true);
    }),
    injectPaste: vi.fn(async (): Promise<InjectionResult> => {
      order.push("adapter.injectPaste");
      if (options.injectionGate) return options.injectionGate.promise;
      return configuredValue(options.injection ?? "confirmed");
    }),
  };
  const overlays = {
    hideTooltip: vi.fn(async (): Promise<void> => {
      order.push("overlays.hideTooltip");
      if (options.overlayError) throw options.overlayError;
    }),
    hideArmory: vi.fn(async (): Promise<void> => {
      order.push("overlays.hideArmory");
      if (options.overlayError) throw options.overlayError;
    }),
  };
  const logger = {
    warn: vi.fn(),
    error: vi.fn(),
  };

  const service = factory({
    clipboard: {
      writeText: clipboard.writeText,
      writeImage: clipboard.writeImage,
      readText: clipboard.readText,
      readImage: clipboard.readImage,
      snapshot: clipboard.snapshot,
    },
    suppression,
    adapter,
    overlays,
    delayMs: () => options.delayMs ?? 17,
    sleep: clock.sleep,
    now: clock.now,
    logger,
  });

  return {
    service,
    clipboard,
    suppression,
    arm,
    adapter,
    overlays,
    logger,
    clock,
    order,
  };
}

const BASE_LEASE: PasteTargetLease = {
  id: "lease-primary",
  generation: 3,
  capturedAt: 9_500,
  platform: "win32",
  windowId: "window-42",
  processId: 4242,
  executableName: "editor.exe",
  displayId: "display-1",
  adapter: "window-keystroke",
};

function makeLease(
  adapter: PasteAdapter = "window-keystroke",
): PasteTargetLease {
  return { ...BASE_LEASE, adapter };
}

function makePayload(type: ClipboardType, content: string): HistoryPayload {
  return { id: `payload-${type}`, type, content };
}

function makeRequest(
  payload: HistoryPayload,
  options: {
    source?: PasteTransactionRequest["source"];
    retain?: boolean;
    adapter?: PasteAdapter;
  } = {},
): PasteTransactionRequest {
  return {
    lease: makeLease(options.adapter),
    payload,
    source: options.source ?? "quick-armory",
    retainConfirmedItemInClipboard: options.retain ?? true,
  };
}

const NON_SUCCESS_STATUSES = [
  "copied-only",
  "target-stale",
  "permission-denied",
  "unsupported",
] as const;

function expectValidStatus(result: PasteResult): void {
  expect(isPasteResultStatus(result.status)).toBe(true);
}

function expectSafeDiagnostic(result: PasteResult): void {
  expectValidStatus(result);
  expect(result.diagnosticCode).toEqual(expect.any(String));
  expect(result.diagnosticCode).toMatch(/^[a-z0-9][a-z0-9._-]*$/i);
}

function expectSafeNonSuccess(result: PasteResult): void {
  expectValidStatus(result);
  expect(NON_SUCCESS_STATUSES).toContain(result.status);
  expectSafeDiagnostic(result);
}

function sideEffectCounts(harness: Harness): Record<string, number> {
  return {
    clipboardSnapshots: harness.clipboard.snapshot.mock.calls.length,
    clipboardReads:
      harness.clipboard.readText.mock.calls.length +
      harness.clipboard.readImage.mock.calls.length,
    writes:
      harness.clipboard.writeText.mock.calls.length +
      harness.clipboard.writeImage.mock.calls.length,
    suppressionArms: harness.arm.mock.calls.length,
    overlayHides:
      harness.overlays.hideTooltip.mock.calls.length +
      harness.overlays.hideArmory.mock.calls.length,
    validations: harness.adapter.isValid.mock.calls.length,
    reactivations: harness.adapter.reactivate.mock.calls.length,
    delays: harness.clock.sleep.mock.calls.length,
    injections: harness.adapter.injectPaste.mock.calls.length,
  };
}

function expectDuplicateRejection(
  result: PasteResult,
  adapter: PasteAdapter,
): void {
  expectValidStatus(result);
  expect(["unsupported", "permission-denied"]).toContain(result.status);
  expect(result).toMatchObject({ copied: false, injected: false, adapter });
  expectSafeDiagnostic(result);
}

function collectLoggedStrings(
  value: unknown,
  output: string[],
  seen = new Set<object>(),
): void {
  if (typeof value === "string") {
    output.push(value);
    return;
  }
  if (value instanceof Error) {
    output.push(value.name, value.message, value.stack ?? "");
    return;
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;

  seen.add(value);
  for (const nested of Object.values(value as Record<string, unknown>)) {
    collectLoggedStrings(nested, output, seen);
  }
}

describe("paste transaction service", () => {
  it("[AC5] stages every physical clipboard type before target actions, suppresses one watcher capture, and hides the request source", async () => {
    expect(
      createPasteTransactionService,
      "TASK6_RED_AC5 createPasteTransactionService must be implemented",
    ).toBeTypeOf("function");
    if (!createPasteTransactionService) return;

    const cases: Array<{
      type: ClipboardType;
      content: string;
      physicalType: PhysicalClipboardType;
      source: PasteTransactionRequest["source"];
    }> = [
      {
        type: "text",
        content: "  Alpha\nβeta\t  ",
        physicalType: "text",
        source: "tooltip",
      },
      {
        type: "link",
        content: "https://example.test/a?x=1&y=%20#fragment",
        physicalType: "text",
        source: "quick-armory",
      },
      {
        type: "code",
        content: 'const token = "  exact  ";\n\treturn token;\n',
        physicalType: "text",
        source: "tooltip",
      },
      {
        type: "image",
        content: "data:image/png;base64,iVBORw0KGgoAAA==",
        physicalType: "image",
        source: "quick-armory",
      },
    ];

    for (const testCase of cases) {
      const harness = createHarness(createPasteTransactionService);
      const request = makeRequest(
        makePayload(testCase.type, testCase.content),
        { source: testCase.source, retain: true },
      );
      const resultPromise = harness.service.paste(request);
      await flushMicrotasks();

      const writeMethod =
        testCase.physicalType === "image"
          ? "clipboard.writeImage"
          : "clipboard.writeText";
      const hideMethod =
        testCase.source === "tooltip"
          ? "overlays.hideTooltip"
          : "overlays.hideArmory";
      expect(harness.order.slice(0, 6)).toEqual([
        writeMethod,
        "suppression.arm",
        hideMethod,
        "adapter.isValid",
        "adapter.reactivate",
        "sleep:17",
      ]);
      expect(harness.adapter.injectPaste).not.toHaveBeenCalled();
      expect(harness.clipboard.value()).toEqual({
        type: testCase.physicalType,
        content: testCase.content,
      });

      if (testCase.physicalType === "image") {
        expect(harness.clipboard.writeImage).toHaveBeenCalledWith(
          testCase.content,
        );
        expect(harness.clipboard.writeText).not.toHaveBeenCalled();
      } else {
        expect(harness.clipboard.writeText).toHaveBeenCalledWith(
          testCase.content,
        );
        expect(harness.clipboard.writeImage).not.toHaveBeenCalled();
      }

      expect(harness.arm).toHaveBeenCalledTimes(1);
      const armed = harness.arm.mock.calls[0]?.[0] as WriteSuppressionEntry;
      expect(armed.type).toBe(testCase.physicalType);
      expect(armed.fingerprint).toEqual(expect.any(String));
      expect(armed.fingerprint.length).toBeGreaterThan(0);
      expect(armed.expiresAt).toBeGreaterThan(harness.clock.now());

      await harness.clock.advanceBy(17);
      const result = await resultPromise;
      expectValidStatus(result);
      expect(result).toMatchObject({
        status: "confirmed",
        copied: true,
        injected: true,
        adapter: request.lease.adapter,
      });
      expect(harness.order.at(-1)).toBe("adapter.injectPaste");
      expect(
        harness.suppression.shouldSuppress(armed.type, armed.fingerprint),
      ).toBe(true);
      expect(
        harness.suppression.shouldSuppress(armed.type, armed.fingerprint),
      ).toBe(false);
    }
  });

  it("[AC6] rejects duplicates during staging and at 249 ms of settle without side effects, then accepts a new confirmation", async () => {
    expect(
      createPasteTransactionService,
      "TASK6_RED_AC5 createPasteTransactionService must be implemented",
    ).toBeTypeOf("function");
    if (!createPasteTransactionService) return;

    const staging = deferred<void>();
    const harness = createHarness(createPasteTransactionService, {
      initial: { type: "text", content: "prior-value" },
      writeTextGate: staging,
      delayMs: 23,
    });
    const firstRequest = makeRequest(
      makePayload("text", "first-transaction-value"),
      { source: "quick-armory", retain: false },
    );
    const duplicateRequest = makeRequest(
      makePayload("text", "duplicate-value"),
      { source: "quick-armory", retain: false, adapter: "dotnet-helper" },
    );

    const firstPaste = harness.service.paste(firstRequest);
    await flushMicrotasks();
    expect(harness.clipboard.writeText).toHaveBeenCalledTimes(1);
    expect(harness.adapter.isValid).not.toHaveBeenCalled();

    const stagingCounts = sideEffectCounts(harness);
    const stagingDuplicate = await harness.service.paste(duplicateRequest);
    expectDuplicateRejection(stagingDuplicate, "dotnet-helper");
    expect(sideEffectCounts(harness)).toEqual(stagingCounts);

    staging.resolve(undefined);
    await flushMicrotasks();
    expect(harness.clock.pendingDurations()).toContain(23);
    await harness.clock.advanceBy(23);
    expect(harness.adapter.injectPaste).toHaveBeenCalledTimes(1);
    expect(harness.clock.pendingDurations()).toContain(250);

    let firstCompleted = false;
    void firstPaste.then(() => {
      firstCompleted = true;
    });
    await harness.clock.advanceBy(249);
    expect(firstCompleted).toBe(false);

    const settleCounts = sideEffectCounts(harness);
    const settleDuplicate = await harness.service.paste(duplicateRequest);
    expectDuplicateRejection(settleDuplicate, "dotnet-helper");
    expect(sideEffectCounts(harness)).toEqual(settleCounts);

    await harness.clock.advanceBy(1);
    const firstResult = await firstPaste;
    expectValidStatus(firstResult);
    expect(firstResult.status).toBe("confirmed");

    const nextRequest = makeRequest(
      makePayload("text", "post-completion-value"),
      { source: "tooltip", retain: true },
    );
    const nextPaste = harness.service.paste(nextRequest);
    await flushMicrotasks();
    expect(harness.clock.pendingDurations()).toContain(23);
    await harness.clock.advanceBy(23);
    const nextResult = await nextPaste;
    expectValidStatus(nextResult);
    expect(nextResult).toMatchObject({
      status: "confirmed",
      copied: true,
      injected: true,
      adapter: nextRequest.lease.adapter,
    });
  });

  it("[AC7] keeps staged payloads and never injects stale or reactivation-false targets", async () => {
    expect(
      createPasteTransactionService,
      "TASK6_RED_AC5 createPasteTransactionService must be implemented",
    ).toBeTypeOf("function");
    if (!createPasteTransactionService) return;

    const cases: Array<{
      options: HarnessOptions;
      expectedReactivations: number;
    }> = [
      { options: { valid: false }, expectedReactivations: 0 },
      { options: { reactivated: false }, expectedReactivations: 1 },
    ];

    for (const [index, testCase] of cases.entries()) {
      const payloadContent = `manual-fallback-${index}`;
      const harness = createHarness(createPasteTransactionService, {
        initial: { type: "text", content: `prior-${index}` },
        ...testCase.options,
      });
      const request = makeRequest(makePayload("text", payloadContent), {
        source: "quick-armory",
        retain: false,
      });

      const paste = harness.service.paste(request);
      await flushMicrotasks();
      await harness.clock.advanceBy(251);
      const result = await paste;

      expectSafeNonSuccess(result);
      expect(result).toMatchObject({
        copied: true,
        injected: false,
        adapter: request.lease.adapter,
      });
      expect(harness.adapter.reactivate).toHaveBeenCalledTimes(
        testCase.expectedReactivations,
      );
      expect(harness.adapter.injectPaste).not.toHaveBeenCalled();
      expect(harness.clipboard.value()).toEqual({
        type: "text",
        content: payloadContent,
      });
      expect(harness.clipboard.writeText).toHaveBeenCalledTimes(1);
      expect(harness.clock.pendingDurations()).toEqual([]);
    }
  });

  it("[AC8] preserves text/link/code and image writes and stops all target work when either staging path fails", async () => {
    expect(
      createPasteTransactionService,
      "TASK6_RED_AC5 createPasteTransactionService must be implemented",
    ).toBeTypeOf("function");
    if (!createPasteTransactionService) return;
    const successfulCases: Array<{
      type: ClipboardType;
      content: string;
      physicalType: PhysicalClipboardType;
    }> = [
      {
        type: "text",
        content: "  preserved text\nwith unicode Ω  ",
        physicalType: "text",
      },
      {
        type: "link",
        content: "https://links.example/path?q=two%20spaces#exact",
        physicalType: "text",
      },
      {
        type: "code",
        content: 'function exact() {\n\treturn " spacing ";\n}\n',
        physicalType: "text",
      },
      {
        type: "image",
        content: "data:image/png;base64,EXACT_IMAGE_BYTES_01",
        physicalType: "image",
      },
    ];

    for (const testCase of successfulCases) {
      const harness = createHarness(createPasteTransactionService, {
        delayMs: 3,
      });
      const request = makeRequest(
        makePayload(testCase.type, testCase.content),
        { retain: true },
      );
      const paste = harness.service.paste(request);
      await flushMicrotasks();
      await harness.clock.advanceBy(3);
      const result = await paste;

      expectValidStatus(result);
      expect(result.status).toBe("confirmed");
      expect(harness.clipboard.value()).toEqual({
        type: testCase.physicalType,
        content: testCase.content,
      });
      if (testCase.physicalType === "image") {
        expect(harness.clipboard.writeImage.mock.calls).toEqual([
          [testCase.content],
        ]);
        expect(harness.clipboard.writeText).not.toHaveBeenCalled();
      } else {
        expect(harness.clipboard.writeText.mock.calls).toEqual([
          [testCase.content],
        ]);
        expect(harness.clipboard.writeImage).not.toHaveBeenCalled();
      }
    }

    const rawFailure = new Error("staging transport unavailable");
    const failureCases: Array<{
      payload: HistoryPayload;
      options: HarnessOptions;
      failedMethod: "writeText" | "writeImage";
    }> = [
      {
        payload: makePayload("text", "text-that-must-not-stage"),
        options: { writeTextError: rawFailure },
        failedMethod: "writeText",
      },
      {
        payload: makePayload(
          "image",
          "data:image/png;base64,failed-image-payload",
        ),
        options: { writeImageError: rawFailure },
        failedMethod: "writeImage",
      },
    ];

    for (const testCase of failureCases) {
      const harness = createHarness(createPasteTransactionService, {
        initial: { type: "text", content: "unchanged-before-failure" },
        ...testCase.options,
      });
      const request = makeRequest(testCase.payload);
      const result = await harness.service.paste(request);

      expectSafeNonSuccess(result);
      expect(result).toMatchObject({
        copied: false,
        injected: false,
        adapter: request.lease.adapter,
      });
      expect(harness.clipboard[testCase.failedMethod]).toHaveBeenCalledWith(
        testCase.payload.content,
      );
      expect(harness.arm).not.toHaveBeenCalled();
      expect(harness.overlays.hideTooltip).not.toHaveBeenCalled();
      expect(harness.overlays.hideArmory).not.toHaveBeenCalled();
      expect(harness.adapter.isValid).not.toHaveBeenCalled();
      expect(harness.adapter.reactivate).not.toHaveBeenCalled();
      expect(harness.adapter.injectPaste).not.toHaveBeenCalled();
      expect(harness.clock.sleep).not.toHaveBeenCalled();
      expect(harness.clipboard.value()).toEqual({
        type: "text",
        content: "unchanged-before-failure",
      });
    }
  });

  it("[AC9] keeps retained Armory payloads and never restores Tooltip confirmations", async () => {
    expect(
      createPasteTransactionService,
      "TASK6_RED_AC5 createPasteTransactionService must be implemented",
    ).toBeTypeOf("function");
    if (!createPasteTransactionService) return;

    const cases: Array<{
      source: PasteTransactionRequest["source"];
      retain: boolean;
      content: string;
    }> = [
      {
        source: "quick-armory",
        retain: true,
        content: "retained-armory-value",
      },
      {
        source: "tooltip",
        retain: false,
        content: "tooltip-value",
      },
    ];

    for (const testCase of cases) {
      const harness = createHarness(createPasteTransactionService, {
        initial: { type: "text", content: "previous-value" },
        delayMs: 13,
      });
      const request = makeRequest(makePayload("text", testCase.content), {
        source: testCase.source,
        retain: testCase.retain,
      });

      const paste = harness.service.paste(request);
      await flushMicrotasks();
      await harness.clock.advanceBy(13);
      await harness.clock.advanceBy(250);
      const result = await paste;

      expectValidStatus(result);
      expect(result.status).toBe("confirmed");
      expect(harness.clipboard.value()).toEqual({
        type: "text",
        content: testCase.content,
      });
      expect(harness.clipboard.writeText).toHaveBeenCalledTimes(1);
      expect(harness.clock.sleep).toHaveBeenCalledTimes(1);
      expect(harness.clock.sleep).toHaveBeenCalledWith(13);
    }
  });

  it("[AC10] restores a snapshot only after injection and 250 ms, suppresses it, and preserves failed or externally replaced payloads", async () => {
    expect(
      createPasteTransactionService,
      "TASK6_RED_AC5 createPasteTransactionService must be implemented",
    ).toBeTypeOf("function");
    if (!createPasteTransactionService) return;

    const injection = deferred<InjectionResult>();
    const restored = createHarness(createPasteTransactionService, {
      initial: { type: "text", content: "snapshot-before-staging" },
      delayMs: 29,
      injectionGate: injection,
    });
    const restoredRequest = makeRequest(
      makePayload("text", "temporary-armory-value"),
      { source: "quick-armory", retain: false },
    );
    const restoredPaste = restored.service.paste(restoredRequest);
    await flushMicrotasks();

    const firstRead = restored.order.findIndex((event) =>
      [
        "clipboard.snapshot",
        "clipboard.readText",
        "clipboard.readImage",
      ].includes(event),
    );
    const firstWrite = restored.order.indexOf("clipboard.writeText");
    expect(firstRead).toBeGreaterThanOrEqual(0);
    expect(firstRead).toBeLessThan(firstWrite);

    await restored.clock.advanceBy(29);
    expect(restored.adapter.injectPaste).toHaveBeenCalledTimes(1);
    await restored.clock.advanceBy(250);
    expect(restored.clipboard.value().content).toBe("temporary-armory-value");
    expect(restored.clipboard.writeText).toHaveBeenCalledTimes(1);

    injection.resolve("unverified");
    await flushMicrotasks();
    expect(restored.clock.pendingDurations()).toContain(250);
    await restored.clock.advanceBy(249);
    expect(restored.clipboard.value().content).toBe("temporary-armory-value");
    expect(restored.clipboard.writeText).toHaveBeenCalledTimes(1);

    await restored.clock.advanceBy(1);
    const restoredResult = await restoredPaste;
    expectValidStatus(restoredResult);
    expect(restoredResult).toMatchObject({
      status: "injected-unverified",
      copied: true,
      injected: true,
      adapter: restoredRequest.lease.adapter,
    });
    expect(restored.clipboard.value()).toEqual({
      type: "text",
      content: "snapshot-before-staging",
    });
    expect(restored.clipboard.writeText.mock.calls).toEqual([
      ["temporary-armory-value"],
      ["snapshot-before-staging"],
    ]);
    expect(restored.arm).toHaveBeenCalledTimes(2);
    const stagedEntry = restored.arm.mock
      .calls[0]?.[0] as WriteSuppressionEntry;
    const restoreEntry = restored.arm.mock
      .calls[1]?.[0] as WriteSuppressionEntry;
    expect(restoreEntry.type).toBe("text");
    expect(restoreEntry.fingerprint).not.toBe(stagedEntry.fingerprint);
    expect(
      restored.suppression.shouldSuppress(
        restoreEntry.type,
        restoreEntry.fingerprint,
      ),
    ).toBe(true);
    expect(
      restored.suppression.shouldSuppress(
        restoreEntry.type,
        restoreEntry.fingerprint,
      ),
    ).toBe(false);
    const imageSnapshot = createHarness(createPasteTransactionService, {
      initial: {
        type: "image",
        content: "data:image/png;base64,PRIOR_IMAGE_BYTES",
      },
      delayMs: 9,
      injection: "confirmed",
    });
    const imageSnapshotRequest = makeRequest(
      makePayload("text", "temporary-over-image"),
      { source: "quick-armory", retain: false },
    );
    const imageSnapshotPaste =
      imageSnapshot.service.paste(imageSnapshotRequest);
    await flushMicrotasks();
    await imageSnapshot.clock.advanceBy(9);
    await imageSnapshot.clock.advanceBy(250);
    const imageSnapshotResult = await imageSnapshotPaste;
    expectValidStatus(imageSnapshotResult);
    expect(imageSnapshotResult.status).toBe("confirmed");
    expect(imageSnapshot.clipboard.value()).toEqual({
      type: "image",
      content: "data:image/png;base64,PRIOR_IMAGE_BYTES",
    });
    expect(imageSnapshot.clipboard.writeText.mock.calls).toEqual([
      ["temporary-over-image"],
    ]);
    expect(imageSnapshot.clipboard.writeImage.mock.calls).toEqual([
      ["data:image/png;base64,PRIOR_IMAGE_BYTES"],
    ]);
    const imageRestoreEntry = imageSnapshot.arm.mock
      .calls[1]?.[0] as WriteSuppressionEntry;
    expect(imageRestoreEntry.type).toBe("image");
    expect(
      imageSnapshot.suppression.shouldSuppress(
        imageRestoreEntry.type,
        imageRestoreEntry.fingerprint,
      ),
    ).toBe(true);
    expect(
      imageSnapshot.suppression.shouldSuppress(
        imageRestoreEntry.type,
        imageRestoreEntry.fingerprint,
      ),
    ).toBe(false);

    const failed = createHarness(createPasteTransactionService, {
      initial: { type: "text", content: "prior-to-failed-injection" },
      delayMs: 11,
      injection: "failed",
    });
    const failedRequest = makeRequest(
      makePayload("text", "manual-paste-fallback"),
      { source: "quick-armory", retain: false },
    );
    const failedPaste = failed.service.paste(failedRequest);
    await flushMicrotasks();
    await failed.clock.advanceBy(11);
    await failed.clock.advanceBy(251);
    const failedResult = await failedPaste;
    expectValidStatus(failedResult);
    expect(failedResult).toMatchObject({
      status: "copied-only",
      copied: true,
      injected: false,
      adapter: failedRequest.lease.adapter,
    });
    expect(failed.clipboard.value().content).toBe("manual-paste-fallback");
    expect(failed.clipboard.writeText).toHaveBeenCalledTimes(1);
    expect(failed.arm).toHaveBeenCalledTimes(1);

    const externallyChanged = createHarness(createPasteTransactionService, {
      initial: { type: "text", content: "prior-to-external-change" },
      delayMs: 7,
      injection: "confirmed",
    });
    const externalRequest = makeRequest(
      makePayload("text", "temporary-before-external-change"),
      { source: "quick-armory", retain: false },
    );
    const externalPaste = externallyChanged.service.paste(externalRequest);
    await flushMicrotasks();
    await externallyChanged.clock.advanceBy(7);
    expect(externallyChanged.clock.pendingDurations()).toContain(250);
    externallyChanged.clipboard.externalWriteText("new-owner-value");
    await externallyChanged.clock.advanceBy(250);
    const externalResult = await externalPaste;

    expectValidStatus(externalResult);
    expect(externalResult.status).toBe("confirmed");
    expect(externallyChanged.clipboard.value()).toEqual({
      type: "text",
      content: "new-owner-value",
    });
    expect(externallyChanged.clipboard.writeText).toHaveBeenCalledTimes(1);
    expect(externallyChanged.arm).toHaveBeenCalledTimes(1);
  });

  it("[AC11] emits only safe symbolic diagnostics and never passes clipboard or raw failure data to the logger", async () => {
    expect(
      createPasteTransactionService,
      "TASK6_RED_AC5 createPasteTransactionService must be implemented",
    ).toBeTypeOf("function");
    if (!createPasteTransactionService) return;

    const clipboardContent =
      "PREVIEW_SECRET::PASS_PHRASE_41X::API_KEY_8Z::secret-source.example";
    const rawErrorText = "RAW_OS_FAILURE_SECRET_74F9";
    const failure = (): Error => new Error(rawErrorText);
    const scenarios: Array<{
      payloadType: ClipboardType;
      options: HarnessOptions;
      retain?: boolean;
    }> = [
      { payloadType: "text", options: { writeTextError: failure() } },
      { payloadType: "image", options: { writeImageError: failure() } },
      { payloadType: "text", options: { valid: failure() } },
      { payloadType: "text", options: { reactivated: failure() } },
      { payloadType: "text", options: { injection: failure() } },
      { payloadType: "text", options: { overlayError: failure() } },
      { payloadType: "text", options: { valid: false } },
      { payloadType: "text", options: { reactivated: false } },
      { payloadType: "text", options: { injection: "failed" } },
      {
        payloadType: "text",
        options: { injection: "confirmed" },
        retain: true,
      },
    ];
    const loggerArguments: unknown[] = [];

    for (const scenario of scenarios) {
      const harness = createHarness(createPasteTransactionService, {
        initial: { type: "text", content: "non-sensitive-prior-value" },
        delayMs: 5,
        ...scenario.options,
      });
      const content =
        scenario.payloadType === "image"
          ? `data:image/png;base64,${clipboardContent}`
          : clipboardContent;
      const request = makeRequest(makePayload(scenario.payloadType, content), {
        source: "quick-armory",
        retain: scenario.retain ?? false,
      });
      const paste = harness.service.paste(request);
      await flushMicrotasks();
      if (harness.clock.pendingDurations().includes(5)) {
        await harness.clock.advanceBy(5);
      }
      await flushMicrotasks();
      if (harness.clock.pendingDurations().includes(250)) {
        await harness.clock.advanceBy(250);
      }
      const result = await paste;

      expectValidStatus(result);
      if (!result.injected) expectSafeDiagnostic(result);
      if (result.diagnosticCode) {
        expect(result.diagnosticCode).toMatch(/^[a-z0-9][a-z0-9._-]*$/i);
      }
      loggerArguments.push(
        ...harness.logger.warn.mock.calls.flat(),
        ...harness.logger.error.mock.calls.flat(),
      );
    }

    const loggedStrings: string[] = [];
    for (const argument of loggerArguments) {
      collectLoggedStrings(argument, loggedStrings);
    }
    const forbiddenFragments = [
      clipboardContent,
      clipboardContent.slice(0, 16),
      "PASS_PHRASE_41X",
      "API_KEY_8Z",
      "secret-source.example",
      rawErrorText,
      "data:image/png;base64",
      "non-sensitive-prior-value",
    ];
    for (const fragment of forbiddenFragments) {
      expect(loggedStrings.some((logged) => logged.includes(fragment))).toBe(
        false,
      );
    }
  });
});
