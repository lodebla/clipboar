import { EventEmitter } from "node:events";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { PasteTargetLease } from "../../../src/shared/paste-contracts";

const MODULE_SPECIFIER =
  "../../../src-electron/paste/adapters/windows-keystroke-adapter";
const MODULE_PATHNAME = new URL(MODULE_SPECIFIER, import.meta.url).pathname;
const RED_MESSAGE =
  "TASK6_RED_AC4 createWindowsKeystrokeAdapter must be implemented";

interface PasteTargetAdapter {
  warm?(): void | Promise<void>;
  dispose?(): Promise<void>;
  readiness(): "starting" | "ready" | "unavailable";
  onReadinessChange(listener: (state: "starting" | "ready" | "unavailable") => void): () => void;
  capture(): Promise<PasteTargetLease | null>;
  isValid(lease: PasteTargetLease): Promise<boolean>;
  reactivate(lease: PasteTargetLease): Promise<boolean>;
  injectPaste(
    lease: PasteTargetLease,
  ): Promise<"confirmed" | "unverified" | "failed">;
}

type Spawn = (file: string, args: string[], options: unknown) => FakeChild;

interface AdapterDependencies {
  spawn: Spawn;
  timeoutMs?: number;
  captureReadyTimeoutMs?: number;
  captureTimeoutMs?: number;
  startupTimeoutMs?: number;
  onDiagnostic?: (event: { code: string; durationMs?: number }) => void;
}

type AdapterFactory = (deps: AdapterDependencies) => PasteTargetAdapter;

interface AdapterModule {
  createWindowsKeystrokeAdapter?: AdapterFactory;
}

interface SpawnCall {
  file: string;
  args: string[];
  options: unknown;
  child: FakeChild;
}

class FakeInput extends EventEmitter {
  readonly writes: string[] = [];
  ended = false;

  write(value: string): boolean {
    this.writes.push(value);
    return true;
  }

  end(): void {
    this.ended = true;
  }
}

class FakeOutput extends EventEmitter {}

class FakeChild extends EventEmitter {
  readonly stdin = new FakeInput();
  readonly stdout = new FakeOutput();
  readonly stderr = new FakeOutput();
  killed = false;
  autoCloseOnKill = true;
  private finished = false;

  kill(_signal?: NodeJS.Signals | number): boolean {
    if (this.finished) return false;
    this.killed = true;
    if (this.autoCloseOnKill) this.finish(null, "SIGTERM");
    return true;
  }

  emitStdout(line: string): void {
    this.stdout.emit("data", Buffer.from(line, "utf8"));
  }

  emitStderr(value: string): void {
    this.stderr.emit("data", Buffer.from(value, "utf8"));
  }

  exit(code: number | null = 1): void {
    this.finish(code, null);
  }

  rejectSpawn(error: Error): void {
    if (this.finished) return;
    this.emit("error", error);
    this.finish(null, null);
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.finished) return;
    this.finished = true;
    this.emit("close", code, signal);
  }
}

class SpawnHarness {
  readonly calls: SpawnCall[] = [];

  readonly spawn: Spawn = (file, args, options) => {
    const child = new FakeChild();
    this.calls.push({ file, args: [...args], options, child });
    return child;
  };

  childAt(index: number): FakeChild {
    const child = this.calls[index]?.child;
    expect(child, `worker ${index + 1} must be started`).toBeDefined();
    return child as FakeChild;
  }
}

const LEASE: PasteTargetLease = {
  id: "lease-7",
  generation: 7,
  capturedAt: 12_345,
  platform: "win32",
  windowId: "0x0000000000000042",
  processId: 4_242,
  executableName: "editor.exe",
  displayId: "display-2",
  adapter: "window-keystroke",
};

const VALID_CAPTURE = {
  windowId: LEASE.windowId,
  processId: LEASE.processId,
  executableName: LEASE.executableName,
  displayId: LEASE.displayId,
};

let adapterModule: AdapterModule | undefined;

function isMissingTargetModule(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: unknown }).code;
  const isResolutionError =
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND" ||
    /cannot find module|failed to resolve import|failed to load url/i.test(
      error.message,
    );
  const namesTarget =
    error.message.includes(MODULE_SPECIFIER) ||
    error.message.includes(MODULE_PATHNAME) ||
    error.message.includes("windows-keystroke-adapter");
  return isResolutionError && namesTarget;
}

beforeAll(async () => {
  try {
    adapterModule = (await import(
      /* @vite-ignore */ MODULE_SPECIFIER
    )) as AdapterModule;
  } catch (error) {
    if (!isMissingTargetModule(error)) throw error;
  }
});

function requireFactory(): AdapterFactory {
  const factory = adapterModule?.createWindowsKeystrokeAdapter;
  expect(typeof factory, RED_MESSAGE).toBe("function");
  return factory as AdapterFactory;
}

async function flushMicrotasks(turns = 12): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

function markReady(child: FakeChild): void {
  child.emitStdout('{"event":"ready","version":1}\n');
}

function requests(child: FakeChild): Array<Record<string, unknown>> {
  return child.stdin.writes.flatMap((write) =>
    write
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
}

describe("modifier release safety", () => {
  it("waits at most 600ms for all modifiers and revalidates foreground before sending paste", async () => {
    const harness = new SpawnHarness();
    const adapter = requireFactory()({ spawn: harness.spawn });
    const warming = adapter.warm!();
    const call = harness.calls[0]!;
    const encoded = call.args[call.args.indexOf("-EncodedCommand") + 1]!;
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    expect(script).toContain("GetAsyncKeyState");
    expect(script).toContain("ElapsedMilliseconds < 600");
    expect(script).toContain("0x10, 0x11, 0x12, 0x5B, 0x5C");
    expect(script.indexOf("if (-not [ClipboardManagerWin32]::WaitForModifierRelease())")).toBeLessThan(script.indexOf("$keys.SendKeys('^v')"));
    // The no-modifier path returns before the only polling sleep.
    expect(script.indexOf("if (!held) return true;")).toBeLessThan(script.indexOf("System.Threading.Thread.Sleep(15)"));
    expect(script.indexOf("WaitForModifierRelease())")).toBeLessThan(script.indexOf("$foreground = [ClipboardManagerWin32]::GetForegroundWindow()", script.indexOf("WaitForModifierRelease())")));
    markReady(call.child);
    await warming;
    await adapter.dispose!();
  });
  it("keeps a pending paste until helper modifier release and preserves timeout failure", async () => {
    const harness = new SpawnHarness();
    const adapter = requireFactory()({ spawn: harness.spawn });
    const warming = adapter.warm!();
    const child = harness.childAt(0);
    markReady(child);
    await warming;
    try {
      const released = adapter.injectPaste(LEASE);
      const settled = vi.fn();
      void released.then(settled);
      await flushMicrotasks();
      expect(requests(child).at(-1)).toMatchObject({ op: "paste" });
      expect(settled).not.toHaveBeenCalled();
      await respond(child, "unverified");
      await expect(released).resolves.toBe("unverified");

      const heldAtDeadline = adapter.injectPaste(LEASE);
      await respond(child, "failed");
      await expect(heldAtDeadline).resolves.toBe("failed");
      expect(child.killed).toBe(false);
      // A modifier timeout is an operation failure, not worker failure.
      const nextPaste = adapter.injectPaste(LEASE);
      await respond(child, "unverified");
      await expect(nextPaste).resolves.toBe("unverified");
      expect(harness.calls).toHaveLength(1);
    } finally {
      await adapter.dispose!();
    }
  });
});

async function respond(
  child: FakeChild,
  result: unknown,
  requestIndex?: number,
): Promise<void> {
  await flushMicrotasks();
  const request = requests(child)[requestIndex ?? requests(child).length - 1];
  expect(
    request,
    "the request must be sent to the persistent worker",
  ).toBeDefined();
  child.emitStdout(
    `${JSON.stringify({ id: request?.id, ok: true, result })}\n`,
  );
}

describe("createWindowsKeystrokeAdapter", () => {
  it("opens copy-only after 500 ms without killing a helper that becomes ready at 20 seconds", async () => {
    vi.useFakeTimers();
    const harness = new SpawnHarness();
    const diagnostic = vi.fn();
    const adapter = requireFactory()({ spawn: harness.spawn, onDiagnostic: diagnostic });
    const states: string[] = [];
    const unsubscribe = adapter.onReadinessChange((state) => states.push(state));
    try {
      expect(adapter.readiness()).toBe("starting");
      const capture = adapter.capture();
      const child = harness.childAt(0);
      await vi.advanceTimersByTimeAsync(499);
      await expect(Promise.race([capture, Promise.resolve("pending")])).resolves.toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await expect(capture).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(19_500);
      expect(child.killed).toBe(false);
      markReady(child);
      expect(adapter.readiness()).toBe("ready");
      expect(diagnostic).toHaveBeenCalledWith({ code: "PASTE_HELPER_READY", durationMs: 20_000 });
      const next = adapter.capture();
      await respond(child, VALID_CAPTURE);
      await expect(next).resolves.toMatchObject({ windowId: LEASE.windowId });
      child.exit();
      expect(adapter.readiness()).toBe("unavailable");
      expect(states).toEqual(["ready", "unavailable"]);
      unsubscribe();
      await adapter.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a hung helper only at the 120 second safety bound", async () => {
    vi.useFakeTimers();
    const harness = new SpawnHarness();
    const diagnostic = vi.fn();
    const adapter = requireFactory()({ spawn: harness.spawn, onDiagnostic: diagnostic });
    try {
      const warming = adapter.warm?.();
      const child = harness.childAt(0);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(child.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await warming;
      expect(child.killed).toBe(true);
      expect(adapter.readiness()).toBe("unavailable");
      expect(diagnostic.mock.calls).toEqual([[{ code: "PASTE_HELPER_STARTUP_TIMEOUT", durationMs: 120_000 }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports startup failure duration and emits restart readiness transitions", async () => {
    vi.useFakeTimers();
    const harness = new SpawnHarness();
    const diagnostic = vi.fn();
    const adapter = requireFactory()({ spawn: harness.spawn, onDiagnostic: diagnostic });
    const states: string[] = [];
    adapter.onReadinessChange((state) => states.push(state));
    try {
      adapter.warm?.();
      await vi.advanceTimersByTimeAsync(250);
      harness.childAt(0).exit(9);
      expect(diagnostic).toHaveBeenCalledWith({ code: "PASTE_HELPER_FAILED", durationMs: 250 });
      const warming = adapter.warm?.();
      markReady(harness.childAt(1));
      await warming;
      expect(states).toEqual(["unavailable", "starting", "ready"]);
      await adapter.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("warms one hidden STA worker and reuses its narrow line protocol for each operation", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn });

    const warming = Promise.resolve(adapter.warm?.());
    expect(harness.calls).toHaveLength(1);
    const child = harness.childAt(0);
    let warmSettled = false;
    void warming.then(() => {
      warmSettled = true;
    });
    await flushMicrotasks();
    expect(warmSettled).toBe(false);
    markReady(child);
    await expect(warming).resolves.toBeUndefined();
    expect(warmSettled).toBe(true);

    const capture = adapter.capture();
    await respond(child, VALID_CAPTURE);
    expect(await capture).toMatchObject({ windowId: LEASE.windowId });

    const validation = adapter.isValid(LEASE);
    await respond(child, true);
    await expect(validation).resolves.toBe(true);

    const reactivate = adapter.reactivate(LEASE);
    await respond(child, true);
    await expect(reactivate).resolves.toBe(true);

    const inject = adapter.injectPaste(LEASE);
    await respond(child, "unverified");
    await expect(inject).resolves.toBe("unverified");

    expect(harness.calls).toHaveLength(1);
    const sent = requests(child);
    expect(sent.map((request) => request.op)).toEqual([
      "capture",
      "validate",
      "reactivate",
      "paste",
    ]);
    expect(new Set(sent.map((request) => request.id)).size).toBe(4);
    expect(sent.slice(1)).toEqual([
      expect.objectContaining({ handle: 66, processId: 4_242 }),
      expect.objectContaining({ handle: 66, processId: 4_242 }),
      expect.objectContaining({ handle: 66, processId: 4_242 }),
    ]);
    expect(JSON.stringify(sent)).not.toContain("clipboard");

    const [call] = harness.calls;
    expect(call?.file.toLowerCase()).toMatch(/(?:^|[\\/])powershell\.exe$/);
    expect(call?.args.join(" ").toLowerCase()).toContain("-sta");
    expect(call?.args.join(" ").toLowerCase()).toContain("-windowstyle hidden");
    expect(call?.options).toMatchObject({
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
  });

  it("settles warm readiness without rejecting when PowerShell crashes during startup", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn });

    const warming = Promise.resolve(adapter.warm?.());
    const child = harness.childAt(0);
    child.rejectSpawn(new Error("worker failed before ready"));

    await expect(warming).resolves.toBeUndefined();
    await expect(adapter.dispose?.()).resolves.toBeUndefined();
  });

  it("starts the warmup in the background and caps a first capture while PowerShell is unavailable", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({
      spawn: harness.spawn,
      captureReadyTimeoutMs: 150,
      startupTimeoutMs: 2_000,
    });
    vi.useFakeTimers();

    try {
      adapter.warm?.();
      const child = harness.childAt(0);
      const capture = adapter.capture();
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(149);
      await expect(
        Promise.race([capture, Promise.resolve("pending")]),
      ).resolves.toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await expect(capture).resolves.toBeNull();
      expect(child.killed).toBe(false);
      expect(requests(child)).toHaveLength(0);

      markReady(child);
      const nextCapture = adapter.capture();
      await respond(child, {
        ...VALID_CAPTURE,
        windowId: "0x0000000000000099",
      });
      await expect(nextCapture).resolves.toMatchObject({
        windowId: "0x0000000000000099",
      });
      expect(requests(child)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a capture its full response budget after waiting for a starting worker", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({
      spawn: harness.spawn,
      captureReadyTimeoutMs: 150,
      captureTimeoutMs: 500,
    });
    vi.useFakeTimers();

    try {
      adapter.warm?.();
      const child = harness.childAt(0);
      const capture = adapter.capture();
      await vi.advanceTimersByTimeAsync(100);
      markReady(child);
      await flushMicrotasks();
      expect(requests(child)).toHaveLength(1);

      // 550 ms after the call, but 450 ms after the request was sent.
      await vi.advanceTimersByTimeAsync(450);
      await respond(child, VALID_CAPTURE);
      await expect(capture).resolves.toMatchObject({
        windowId: LEASE.windowId,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops late capture replies instead of reusing them for a later target", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn, captureTimeoutMs: 100 });
    vi.useFakeTimers();

    try {
      adapter.warm?.();
      const child = harness.childAt(0);
      markReady(child);
      await flushMicrotasks();
      const first = adapter.capture();
      await flushMicrotasks();
      const firstRequest = requests(child)[0];
      await vi.advanceTimersByTimeAsync(100);
      await expect(first).resolves.toBeNull();

      child.emitStdout(
        `${JSON.stringify({ id: firstRequest?.id, ok: true, result: VALID_CAPTURE })}\n`,
      );
      const second = adapter.capture();
      await flushMicrotasks();
      const secondRequest = requests(child)[1];
      expect(secondRequest?.id).not.toBe(firstRequest?.id);
      child.emitStdout(
        `${JSON.stringify({ id: secondRequest?.id, ok: true, result: { ...VALID_CAPTURE, windowId: "0x00000000000000AA" } })}\n`,
      );
      await expect(second).resolves.toMatchObject({
        windowId: "0x00000000000000AA",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("correlates concurrent operations by request ID even when replies arrive out of order", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn });
    adapter.warm?.();
    const child = harness.childAt(0);
    markReady(child);

    const valid = adapter.isValid(LEASE);
    const reactivated = adapter.reactivate(LEASE);
    await flushMicrotasks();
    const [validRequest, reactivateRequest] = requests(child);
    child.emitStdout(
      `${JSON.stringify({ id: reactivateRequest?.id, ok: true, result: false })}\n`,
    );
    child.emitStdout(
      `${JSON.stringify({ id: validRequest?.id, ok: true, result: true })}\n`,
    );
    await expect(valid).resolves.toBe(true);
    await expect(reactivated).resolves.toBe(false);
  });

  it("kills the worker when paste times out so a delayed keystroke cannot be injected", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn, timeoutMs: 100 });
    vi.useFakeTimers();

    try {
      adapter.warm?.();
      const child = harness.childAt(0);
      markReady(child);
      const injection = adapter.injectPaste(LEASE);
      await flushMicrotasks();
      expect(requests(child)[0]?.op).toBe("paste");
      await vi.advanceTimersByTimeAsync(100);
      await expect(injection).resolves.toBe("failed");
      expect(child.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills the worker when foregrounding times out so it cannot steal focus late", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn, timeoutMs: 100 });
    vi.useFakeTimers();

    try {
      adapter.warm?.();
      const child = harness.childAt(0);
      markReady(child);
      const reactivation = adapter.reactivate(LEASE);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(100);
      await expect(reactivation).resolves.toBe(false);
      expect(child.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles safely when stdin, stdout, or stderr reports an asynchronous stream error", async () => {
    const factory = requireFactory();

    for (const streamName of ["stdin", "stdout", "stderr"] as const) {
      const harness = new SpawnHarness();
      const adapter = factory({ spawn: harness.spawn });
      adapter.warm?.();
      const child = harness.childAt(0);
      markReady(child);
      const validation = adapter.isValid(LEASE);
      await flushMicrotasks();

      child[streamName].emit("error", new Error("simulated broken pipe"));
      await expect(validation).resolves.toBe(false);
      expect(child.killed).toBe(true);
    }
  });

  it("allows PowerShell's CLIXML stream preamble but still rejects serialized stderr records", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn });
    adapter.warm?.();
    const child = harness.childAt(0);
    markReady(child);
    const validation = adapter.isValid(LEASE);
    await flushMicrotasks();

    child.emitStderr("#< CLI");
    expect(child.killed).toBe(false);
    child.emitStderr("XML\r\n");
    expect(child.killed).toBe(false);
    await respond(child, true);
    await expect(validation).resolves.toBe(true);

    const secondHarness = new SpawnHarness();
    const secondAdapter = factory({ spawn: secondHarness.spawn });
    secondAdapter.warm?.();
    const secondChild = secondHarness.childAt(0);
    markReady(secondChild);
    const secondValidation = secondAdapter.isValid(LEASE);
    await flushMicrotasks();
    secondChild.emitStderr("#< CLI");
    secondChild.emitStderr("XML\r\n<Objs><ErrorRecord /></Objs>");
    await expect(secondValidation).resolves.toBe(false);
    expect(secondChild.killed).toBe(true);
  });

  it("does not start a replacement worker before a timed-out paste worker exits", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn, timeoutMs: 100 });
    vi.useFakeTimers();

    try {
      adapter.warm?.();
      const child = harness.childAt(0);
      child.autoCloseOnKill = false;
      markReady(child);
      const injection = adapter.injectPaste(LEASE);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(100);
      await expect(injection).resolves.toBe("failed");
      expect(child.killed).toBe(true);

      const blockedCapture = adapter.capture();
      await vi.advanceTimersByTimeAsync(150);
      await expect(blockedCapture).resolves.toBeNull();
      expect(harness.calls).toHaveLength(1);

      child.exit(0);
      const retry = adapter.capture();
      expect(harness.calls).toHaveLength(2);
      const replacement = harness.childAt(1);
      markReady(replacement);
      await respond(replacement, VALID_CAPTURE);
      await expect(retry).resolves.toMatchObject({ windowId: LEASE.windowId });
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles active calls after worker crashes and starts a clean worker on the next operation", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn });
    adapter.warm?.();
    const firstChild = harness.childAt(0);
    markReady(firstChild);
    const pending = adapter.isValid(LEASE);
    await flushMicrotasks();
    firstChild.exit(9);
    await expect(pending).resolves.toBe(false);

    const retry = adapter.capture();
    expect(harness.calls).toHaveLength(2);
    const secondChild = harness.childAt(1);
    markReady(secondChild);
    await respond(secondChild, VALID_CAPTURE);
    await expect(retry).resolves.toMatchObject({ windowId: LEASE.windowId });
  });

  it("settles requests and prevents worker restart when the adapter is disposed", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn });
    adapter.warm?.();
    const child = harness.childAt(0);
    markReady(child);
    const pending = adapter.isValid(LEASE);
    await flushMicrotasks();
    const disposing = adapter.dispose?.();
    await expect(pending).resolves.toBe(false);
    await disposing;

    await expect(adapter.capture()).resolves.toBeNull();
    expect(harness.calls).toHaveLength(1);
    expect(child.killed).toBe(true);
  });

  it("clears the shutdown deadline when the worker confirms close promptly", async () => {
    const factory = requireFactory();
    const harness = new SpawnHarness();
    const adapter = factory({ spawn: harness.spawn });
    vi.useFakeTimers();

    try {
      adapter.warm?.();
      const child = harness.childAt(0);
      markReady(child);
      await flushMicrotasks();
      await adapter.dispose?.();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
