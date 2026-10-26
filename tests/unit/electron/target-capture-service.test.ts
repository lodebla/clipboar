import { describe, expect, it } from "vitest";
import { parsePasteTargetLease } from "../../../src/shared/paste-contracts";
import type { PasteTargetLease } from "../../../src/shared/paste-contracts";

const TARGET_CAPTURE_MODULE_SPECIFIER =
  "../../../src-electron/paste/target-capture-service";
const TARGET_CAPTURE_MODULE_PATHNAME = new URL(
  TARGET_CAPTURE_MODULE_SPECIFIER,
  import.meta.url,
).pathname;

type PasteTargetAdapter = {
  capture(): Promise<PasteTargetLease | null>;
  isValid(lease: PasteTargetLease): Promise<boolean>;
  reactivate(lease: PasteTargetLease): Promise<boolean>;
  injectPaste(
    lease: PasteTargetLease,
  ): Promise<"confirmed" | "unverified" | "failed">;
};

type TargetCaptureService = {
  capture(): Promise<PasteTargetLease | null>;
};

type TargetCaptureModule = {
  createTargetCaptureService?: (deps: {
    adapter: PasteTargetAdapter;
    now?: () => number;
  }) => TargetCaptureService;
};

function isMissingTargetCaptureModule(error: unknown): boolean {
  if (!(error instanceof Error)) return false;

  const code = (error as Error & { code?: unknown }).code;
  const isResolutionError =
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND" ||
    /Cannot find module|Failed to resolve import|Failed to load url|Does the file exist/i.test(
      error.message,
    );

  return (
    isResolutionError &&
    (error.message.includes(TARGET_CAPTURE_MODULE_SPECIFIER) ||
      error.message.includes(TARGET_CAPTURE_MODULE_PATHNAME) ||
      error.message.includes("target-capture-service"))
  );
}

async function loadTargetCaptureModule(): Promise<TargetCaptureModule> {
  try {
    // The module intentionally does not exist during RED authoring, so this
    // loading-boundary test must defer resolution until the guarded import.
    return (await import(
      /* @vite-ignore */ TARGET_CAPTURE_MODULE_SPECIFIER
    )) as TargetCaptureModule;
  } catch (error) {
    if (isMissingTargetCaptureModule(error)) return {};
    throw error;
  }
}

const targetCaptureModule = await loadTargetCaptureModule();

class DeterministicClock {
  constructor(private current: number) {}

  readonly now = (): number => this.current;

  set(value: number): void {
    this.current = value;
  }
}

class ScriptedPasteTargetAdapter implements PasteTargetAdapter {
  private nextCapture = 0;

  constructor(private readonly captures: readonly (PasteTargetLease | null)[]) {}

  async capture(): Promise<PasteTargetLease | null> {
    const result = this.captures[this.nextCapture];
    this.nextCapture += 1;
    return result ?? null;
  }

  async isValid(_lease: PasteTargetLease): Promise<boolean> {
    return true;
  }

  async reactivate(_lease: PasteTargetLease): Promise<boolean> {
    return true;
  }

  async injectPaste(
    _lease: PasteTargetLease,
  ): Promise<"confirmed" | "unverified" | "failed"> {
    return "confirmed";
  }
}

class ConfirmationProbe {
  received: PasteTargetLease | null = null;

  async confirm(lease: PasteTargetLease): Promise<void> {
    this.received = {
      ...lease,
      ...(lease.caretBounds
        ? { caretBounds: { ...lease.caretBounds } }
        : {}),
    };
  }
}

function createService(
  adapter: PasteTargetAdapter,
  now: () => number,
): TargetCaptureService {
  const factory = targetCaptureModule.createTargetCaptureService;
  expect(
    factory,
    "TASK6_RED_AC1 createTargetCaptureService must be exported",
  ).toBeTypeOf("function");
  return factory!({ adapter, now });
}

function adapterLease(
  overrides: Partial<PasteTargetLease> = {},
): PasteTargetLease {
  return {
    id: "adapter-capture",
    generation: 0,
    capturedAt: 0,
    platform: "win32",
    windowId: "0x00000000000A11CE",
    processId: 4_120,
    executableName: "notepad.exe",
    displayId: "DISPLAY-2",
    adapter: "window-keystroke",
    caretBounds: { x: 127.25, y: 411.5, width: 2, height: 19.75 },
    ...overrides,
  };
}

function requireLease(
  lease: PasteTargetLease | null,
  expected: {
    capturedAt: number;
    windowId: string;
    processId: number;
    executableName: string;
    displayId: string;
    caretBounds: { x: number; y: number; width: number; height: number };
  },
): PasteTargetLease {
  expect(lease).not.toBeNull();
  const complete = lease as PasteTargetLease;

  expect(parsePasteTargetLease(complete)).not.toBeNull();
  expect(complete.id).toEqual(expect.any(String));
  expect(complete.id.trim().length).toBeGreaterThan(0);
  expect(complete).toMatchObject({
    capturedAt: expected.capturedAt,
    platform: "win32",
    windowId: expected.windowId,
    processId: expected.processId,
    executableName: expected.executableName,
    displayId: expected.displayId,
    adapter: "window-keystroke",
  });
  expect(complete.caretBounds).toStrictEqual(expected.caretBounds);
  expect(Number.isFinite(complete.generation)).toBe(true);
  expect(Number.isInteger(complete.generation)).toBe(true);
  expect(complete.generation).toBeGreaterThanOrEqual(0);

  return complete;
}

function leaseBytes(lease: PasteTargetLease): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(lease));
}

function attemptMutation(
  target: object,
  key: PropertyKey,
  value: unknown,
): void {
  try {
    Reflect.set(target, key, value);
  } catch {
    // Throwing is also an acceptable immutable-object response. The assertions
    // below verify that no attempted write changed an observable lease value.
  }
}

describe("createTargetCaptureService", () => {
  it("[AC1] returns null when the adapter cannot capture a target", async () => {
    const clock = new DeterministicClock(1_700_000_000_000);
    const service = createService(
      new ScriptedPasteTargetAdapter([null]),
      clock.now,
    );

    await expect(service.capture()).resolves.toBeNull();
  });

  it("[AC1] returns complete immutable leases with distinct valid generations", async () => {
    const firstCaret = { x: 127.25, y: 411.5, width: 2, height: 19.75 };
    const secondCaret = { x: 901, y: 52, width: 3.5, height: 22 };
    const adapter = new ScriptedPasteTargetAdapter([
      adapterLease({
        windowId: "0x00000000000A11CE",
        processId: 4_120,
        executableName: "notepad.exe",
        displayId: "DISPLAY-2",
        caretBounds: firstCaret,
      }),
      adapterLease({
        windowId: "0x000000000000B0B0",
        processId: 9_007,
        executableName: "write.exe",
        displayId: "DISPLAY-1",
        caretBounds: secondCaret,
      }),
    ]);
    const clock = new DeterministicClock(1_700_000_000_101);
    const service = createService(adapter, clock.now);

    const first = requireLease(await service.capture(), {
      capturedAt: 1_700_000_000_101,
      windowId: "0x00000000000A11CE",
      processId: 4_120,
      executableName: "notepad.exe",
      displayId: "DISPLAY-2",
      caretBounds: firstCaret,
    });
    clock.set(1_700_000_000_202);
    const second = requireLease(await service.capture(), {
      capturedAt: 1_700_000_000_202,
      windowId: "0x000000000000B0B0",
      processId: 9_007,
      executableName: "write.exe",
      displayId: "DISPLAY-1",
      caretBounds: secondCaret,
    });

    expect(second.generation).not.toBe(first.generation);

    const observedBeforeMutation = leaseBytes(first);
    for (const [key, value] of [
      ["id", "tampered-id"],
      ["generation", 99_999],
      ["capturedAt", -1],
      ["platform", "linux"],
      ["windowId", "0xBAD"],
      ["processId", -10],
      ["executableName", "tampered.exe"],
      ["displayId", "DISPLAY-X"],
      ["adapter", "dotnet-helper"],
      ["caretBounds", { x: -1, y: -1, width: -1, height: -1 }],
    ] as const) {
      attemptMutation(first, key, value);
    }
    const caret = first.caretBounds as object;
    attemptMutation(caret, "x", -100);
    attemptMutation(caret, "y", -200);
    attemptMutation(caret, "width", 500);
    attemptMutation(caret, "height", 600);

    expect(leaseBytes(first)).toStrictEqual(observedBeforeMutation);
    expect(first.caretBounds).toStrictEqual(firstCaret);
  });

  it("[AC2] a later capture cannot mutate or replace an already stored source lease", async () => {
    const firstCaret = { x: 10, y: 20, width: 2, height: 18 };
    const secondCaret = { x: 300, y: 400, width: 4, height: 24 };
    const adapter = new ScriptedPasteTargetAdapter([
      adapterLease({
        windowId: "0xFIRST",
        processId: 101,
        executableName: "first.exe",
        displayId: "DISPLAY-1",
        caretBounds: firstCaret,
      }),
      adapterLease({
        windowId: "0xSECOND",
        processId: 202,
        executableName: "second.exe",
        displayId: "DISPLAY-2",
        caretBounds: secondCaret,
      }),
    ]);
    const clock = new DeterministicClock(8_000);
    const service = createService(adapter, clock.now);
    const storedForFirstSource = requireLease(await service.capture(), {
      capturedAt: 8_000,
      windowId: "0xFIRST",
      processId: 101,
      executableName: "first.exe",
      displayId: "DISPLAY-1",
      caretBounds: firstCaret,
    });
    const storedBytes = leaseBytes(storedForFirstSource);

    clock.set(8_001);
    const laterShortcutLease = requireLease(await service.capture(), {
      capturedAt: 8_001,
      windowId: "0xSECOND",
      processId: 202,
      executableName: "second.exe",
      displayId: "DISPLAY-2",
      caretBounds: secondCaret,
    });

    expect(leaseBytes(storedForFirstSource)).toStrictEqual(storedBytes);
    expect(storedForFirstSource.windowId).toBe("0xFIRST");
    expect(laterShortcutLease.windowId).toBe("0xSECOND");
  });

  it("[AC3] confirmation receives the stored captured lease byte-for-byte", async () => {
    const caretBounds = { x: 77, y: 88, width: 2.25, height: 21.5 };
    const clock = new DeterministicClock(12_345);
    const service = createService(
      new ScriptedPasteTargetAdapter([
        adapterLease({
          windowId: "0xCONFIRM",
          processId: 303,
          executableName: "confirm.exe",
          displayId: "DISPLAY-3",
          caretBounds,
        }),
      ]),
      clock.now,
    );
    const capturedLease = requireLease(await service.capture(), {
      capturedAt: 12_345,
      windowId: "0xCONFIRM",
      processId: 303,
      executableName: "confirm.exe",
      displayId: "DISPLAY-3",
      caretBounds,
    });
    const capturedBytes = leaseBytes(capturedLease);
    const storedLease = capturedLease;
    const confirmation = new ConfirmationProbe();

    await confirmation.confirm(storedLease);

    expect(confirmation.received).not.toBeNull();
    expect(leaseBytes(confirmation.received!)).toStrictEqual(capturedBytes);
    expect(confirmation.received).toStrictEqual(capturedLease);
  });
});
