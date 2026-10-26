import { describe, expect, it, vi } from "vitest";
import type { PasteTargetLease } from "../../../src/shared/paste-contracts";

type OverlaySource = "tooltip" | "quick-armory";

type OverlayLeaseCoordinator = {
  openTooltip(): Promise<void>;
  openArmory(): Promise<void>;
  leaseFor(source: OverlaySource): PasteTargetLease | null;
  hideFor(source: OverlaySource): Promise<void>;
};

type CreateOverlayLeaseCoordinator = (deps: {
  capture: () => Promise<PasteTargetLease | null>;
  show: (source: OverlaySource) => void;
  hide: (source: OverlaySource) => Promise<void> | void;
  inheritFrom?: (source: OverlaySource) => OverlaySource | null;
  now?: () => number;
}) => OverlayLeaseCoordinator;

type OverlayLeaseCoordinatorModule = {
  createOverlayLeaseCoordinator?: CreateOverlayLeaseCoordinator;
};

const MODULE_SPECIFIER =
  "../../../src-electron/paste/overlay-lease-coordinator";
const RESOLVED_MODULE_PATH = new URL(MODULE_SPECIFIER, import.meta.url).pathname;

function isMissingCoordinatorModule(error: unknown): boolean {
  if (!(error instanceof Error)) return false;

  const namesOnlyCoordinatorModule =
    error.message.includes(MODULE_SPECIFIER) ||
    error.message.includes(RESOLVED_MODULE_PATH) ||
    error.message.includes("overlay-lease-coordinator");
  if (!namesOnlyCoordinatorModule) return false;

  const code = (error as Error & { code?: string }).code;
  return (
    code === "ERR_MODULE_NOT_FOUND" ||
    /Cannot find module|Failed to resolve import|Failed to load url/.test(
      error.message,
    )
  );
}

async function loadCoordinatorFactory(): Promise<
  CreateOverlayLeaseCoordinator | undefined
> {
  try {
    // A static import would turn the deliberately missing Task 6 module into
    // a transform/setup failure instead of the assertion-specific RED below.
    const coordinatorModule = (await import(
      /* @vite-ignore */ MODULE_SPECIFIER
    )) as OverlayLeaseCoordinatorModule;
    return coordinatorModule.createOverlayLeaseCoordinator;
  } catch (error) {
    if (isMissingCoordinatorModule(error)) return undefined;
    throw error;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function completeLease(
  id: string,
  generation: number,
  capturedAt: number,
  processId: number,
): PasteTargetLease {
  return {
    id,
    generation,
    capturedAt,
    platform: "win32",
    windowId: `window-${id}`,
    processId,
    executableName: `editor-${id}.exe`,
    displayId: `display-${generation}`,
    adapter: "window-keystroke",
    caretBounds: {
      x: 100 + generation,
      y: 200 + generation,
      width: 2,
      height: 20,
    },
  };
}

function captureQueue() {
  const pending: Array<Deferred<PasteTargetLease | null>> = [];
  const capture = vi.fn((): Promise<PasteTargetLease | null> => {
    const next = pending.shift();
    if (!next) throw new Error("Unexpected capture without a queued result");
    return next.promise;
  });

  return {
    capture,
    enqueue(): Deferred<PasteTargetLease | null> {
      const next = deferred<PasteTargetLease | null>();
      pending.push(next);
      return next;
    },
  };
}

const createOverlayLeaseCoordinator = await loadCoordinatorFactory();

describe("createOverlayLeaseCoordinator", () => {
  it("[AC2] captures before showing and isolates each source lease from non-shortcut activity", async () => {
    expect(
      typeof createOverlayLeaseCoordinator,
      "TASK6_RED_AC2 createOverlayLeaseCoordinator must capture a target before opening an overlay",
    ).toBe("function");
    if (typeof createOverlayLeaseCoordinator !== "function") return;

    let clockMs = 10_000;
    const captures = captureQueue();
    const show = vi.fn<(source: OverlaySource) => void>();
    const hide = vi.fn<(source: OverlaySource) => Promise<void>>(
      async () => undefined,
    );
    const coordinator = createOverlayLeaseCoordinator({
      capture: captures.capture,
      show,
      hide,
      now: () => clockMs,
    });

    const tooltipLease1 = completeLease("L1", 1, clockMs, 101);
    const firstTooltipCapture = captures.enqueue();
    const openingTooltip1 = coordinator.openTooltip();

    expect(show).not.toHaveBeenCalledWith("tooltip");
    firstTooltipCapture.resolve(tooltipLease1);
    await openingTooltip1;

    expect(show).toHaveBeenCalledWith("tooltip");
    expect(coordinator.leaseFor("tooltip")).toBe(tooltipLease1);
    expect(coordinator.leaseFor("quick-armory")).toBeNull();

    clockMs += 10;
    const armoryLease2 = completeLease("L2", 2, clockMs, 202);
    const armoryCapture = captures.enqueue();
    const openingArmory = coordinator.openArmory();

    expect(show).not.toHaveBeenCalledWith("quick-armory");
    armoryCapture.resolve(armoryLease2);
    await openingArmory;

    expect(show).toHaveBeenCalledWith("quick-armory");
    expect(coordinator.leaseFor("tooltip")).toBe(tooltipLease1);
    expect(coordinator.leaseFor("quick-armory")).toBe(armoryLease2);

    // Focus/settings have no capture entry point in this minimal surface. Their
    // permitted lease read and overlay-hide interactions must be inert.
    const capturesBeforeOverlayActivity = captures.capture.mock.calls.length;
    const leaseObservedOnTooltipFocus = coordinator.leaseFor("tooltip");
    await coordinator.hideFor("quick-armory");
    const leaseObservedDuringSettingsActivity =
      coordinator.leaseFor("quick-armory");

    expect(captures.capture).toHaveBeenCalledTimes(
      capturesBeforeOverlayActivity,
    );
    expect(leaseObservedOnTooltipFocus).toBe(tooltipLease1);
    expect(leaseObservedDuringSettingsActivity).toBe(armoryLease2);
    expect(hide).toHaveBeenCalledWith("quick-armory");

    clockMs += 10;
    const tooltipLease3 = completeLease("L3", 3, clockMs, 303);
    const secondTooltipCapture = captures.enqueue();
    const openingTooltip3 = coordinator.openTooltip();

    expect(show).toHaveBeenCalledTimes(2);
    expect(coordinator.leaseFor("tooltip")).toBe(tooltipLease1);
    secondTooltipCapture.resolve(tooltipLease3);
    await openingTooltip3;

    expect(show).toHaveBeenLastCalledWith("tooltip");
    expect(coordinator.leaseFor("tooltip")).toBe(tooltipLease3);
    expect(coordinator.leaseFor("quick-armory")).toBe(armoryLease2);

    const failedArmoryCapture = captures.enqueue();
    const openingArmoryWithoutTarget = coordinator.openArmory();

    expect(show).toHaveBeenCalledTimes(3);
    failedArmoryCapture.resolve(null);
    await openingArmoryWithoutTarget;

    expect(coordinator.leaseFor("quick-armory")).toBeNull();
    expect(coordinator.leaseFor("tooltip")).toBe(tooltipLease3);
  });

  it("[AC3] returns each source's exact complete stored lease unchanged for confirmation", async () => {
    expect(
      typeof createOverlayLeaseCoordinator,
      "createOverlayLeaseCoordinator must exist to return a stored lease for confirmation",
    ).toBe("function");
    if (typeof createOverlayLeaseCoordinator !== "function") return;

    let clockMs = 20_000;
    const captures = captureQueue();
    const coordinator = createOverlayLeaseCoordinator({
      capture: captures.capture,
      show: () => undefined,
      hide: () => undefined,
      now: () => clockMs,
    });

    const tooltipLease = completeLease("tooltip-confirm", 7, clockMs, 707);
    const tooltipSnapshot: PasteTargetLease = {
      ...tooltipLease,
      caretBounds: tooltipLease.caretBounds
        ? { ...tooltipLease.caretBounds }
        : undefined,
    };
    const tooltipCapture = captures.enqueue();
    const openingTooltip = coordinator.openTooltip();
    tooltipCapture.resolve(tooltipLease);
    await openingTooltip;

    clockMs += 25;
    const armoryLease = completeLease("armory-confirm", 8, clockMs, 808);
    const armorySnapshot: PasteTargetLease = {
      ...armoryLease,
      caretBounds: armoryLease.caretBounds
        ? { ...armoryLease.caretBounds }
        : undefined,
    };
    const armoryCapture = captures.enqueue();
    const openingArmory = coordinator.openArmory();
    armoryCapture.resolve(armoryLease);
    await openingArmory;

    const tooltipLeaseForConfirmation = coordinator.leaseFor("tooltip");
    const armoryLeaseForConfirmation = coordinator.leaseFor("quick-armory");

    expect(tooltipLeaseForConfirmation).toBe(tooltipLease);
    expect(tooltipLeaseForConfirmation).toEqual(tooltipSnapshot);
    expect(armoryLeaseForConfirmation).toBe(armoryLease);
    expect(armoryLeaseForConfirmation).toEqual(armorySnapshot);
  });

  it("inherits the visible overlay's lease when capture finds only our own overlay", async () => {
    const captures = captureQueue();
    let active: OverlaySource | null = null;
    const coordinator = createOverlayLeaseCoordinator!({
      capture: captures.capture,
      show: (source) => {
        active = source;
      },
      hide: () => undefined,
      inheritFrom: (source) => (active !== null && active !== source ? active : null),
    });

    const tooltipLease = completeLease("notepad", 0, 10, 42);
    const first = captures.enqueue();
    const openingTooltip = coordinator.openTooltip();
    first.resolve(tooltipLease);
    await openingTooltip;

    // Armory opened while the Tooltip owns the foreground: capture is empty.
    const second = captures.enqueue();
    const openingArmory = coordinator.openArmory();
    second.resolve(null);
    await openingArmory;

    expect(coordinator.leaseFor("quick-armory")).toBe(tooltipLease);
    expect(coordinator.leaseFor("tooltip")).toBe(tooltipLease);
  });

  it("stays copy-only when capture is empty and no other overlay is open", async () => {
    const captures = captureQueue();
    const coordinator = createOverlayLeaseCoordinator!({
      capture: captures.capture,
      show: () => undefined,
      hide: () => undefined,
      inheritFrom: () => null,
    });
    const only = captures.enqueue();
    const opening = coordinator.openArmory();
    only.resolve(null);
    await opening;
    expect(coordinator.leaseFor("quick-armory")).toBeNull();
  });
});
