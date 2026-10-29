import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTooltipWindowController,
  resolveTooltipBounds,
  selectLeaseDisplay,
  type OverlayDisplay,
  type TooltipWindowHandle,
} from "../../../src-electron/windows/tooltip-window";
import {
  createDefaultDesktopSettings,
  type DesktopSurfaceSettings,
} from "../../../src/shared/desktop-settings";
import type {
  DesktopRectangle,
  PasteTargetLease,
} from "../../../src/shared/paste-contracts";

const lease: PasteTargetLease = {
  id: "lease-1",
  generation: 1,
  capturedAt: 10,
  platform: "win32",
  windowId: "0x1",
  processId: 42,
  executableName: "notepad.exe",
  displayId: "\\\\.\\DISPLAY2",
  adapter: "window-keystroke",
};

const displays: OverlayDisplay[] = [
  { id: "\\\\.\\DISPLAY1", workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
  { id: "\\\\.\\DISPLAY2", workArea: { x: 0, y: 0, width: 3120, height: 1080 } },
];

function settings(patch: Partial<DesktopSurfaceSettings> = {}): DesktopSurfaceSettings {
  return { ...createDefaultDesktopSettings(), ...patch };
}

describe("resolveTooltipBounds", () => {
  it("centers on the display captured by the target lease", () => {
    expect(resolveTooltipBounds(lease, settings(), displays)).toEqual({
      x: 1200,
      y: 260,
      width: 720,
      height: 560,
    });
  });

  it("falls back to the given display when the lease monitor is unknown or absent", () => {
    const unknown = { ...lease, displayId: "\\\\.\\DISPLAY9" };
    expect(selectLeaseDisplay(unknown, displays, "\\\\.\\DISPLAY1").id).toBe(
      "\\\\.\\DISPLAY1",
    );
    expect(selectLeaseDisplay(null, displays, "\\\\.\\DISPLAY1").id).toBe(
      "\\\\.\\DISPLAY1",
    );
    expect(resolveTooltipBounds(null, settings(), displays, "\\\\.\\DISPLAY1")).toEqual({
      x: -1920 + 600,
      y: 240,
      width: 720,
      height: 560,
    });
  });

  it("keeps the stored size per display when centering", () => {
    const stored = settings({
      tooltipBoundsByDisplay: {
        "\\\\.\\DISPLAY2": { x: 5, y: 5, width: 1000, height: 600 },
      },
    });
    expect(resolveTooltipBounds(lease, stored, displays)).toEqual({
      x: 1060,
      y: 240,
      width: 1000,
      height: 600,
    });
  });

  it("restores and clamps the last position to the active work area", () => {
    const stored = settings({
      tooltipPlacement: "last-position",
      tooltipBoundsByDisplay: {
        "\\\\.\\DISPLAY2": { x: 3000, y: 900, width: 800, height: 5000 },
      },
    });
    expect(resolveTooltipBounds(lease, stored, displays)).toEqual({
      x: 3120 - 800,
      y: 0,
      width: 800,
      height: 1080,
    });
  });

  it("places near the caret and flips above it when there is no room below", () => {
    const nearCaret = settings({ tooltipPlacement: "near-caret" });
    expect(
      resolveTooltipBounds(
        { ...lease, caretBounds: { x: 100, y: 100, width: 2, height: 20 } },
        nearCaret,
        displays,
      ),
    ).toEqual({ x: 100, y: 128, width: 720, height: 560 });
    expect(
      resolveTooltipBounds(
        { ...lease, caretBounds: { x: 100, y: 900, width: 2, height: 20 } },
        nearCaret,
        displays,
      ),
    ).toEqual({ x: 100, y: 900 - 8 - 560, width: 720, height: 560 });
  });

  it("centers when near-caret placement has no caret bounds", () => {
    expect(
      resolveTooltipBounds(lease, settings({ tooltipPlacement: "near-caret" }), displays),
    ).toEqual({ x: 1200, y: 260, width: 720, height: 560 });
  });
});

class FakeWindow implements TooltipWindowHandle {
  bounds: DesktopRectangle = { x: 0, y: 0, width: 720, height: 560 };
  visible = false;
  focused = false;
  destroyed = false;
  minimized = false;
  readonly listeners = new Map<string, Array<() => void>>();
  setBounds = vi.fn((bounds: DesktopRectangle) => {
    this.bounds = { ...bounds };
  });
  getBounds = () => ({ ...this.bounds });
  show = vi.fn(() => {
    this.visible = true;
  });
  focus = vi.fn(() => {
    this.focused = true;
  });
  hide = vi.fn(() => {
    this.visible = false;
    this.focused = false;
  });
  minimize = vi.fn(() => {
    this.minimized = true;
    this.focused = false;
  });
  restore = vi.fn(() => {
    this.minimized = false;
    this.visible = true;
    this.focused = true;
  });
  isMinimized = () => this.minimized;
  isVisible = () => this.visible;
  isFocused = () => this.focused;
  isDestroyed = () => this.destroyed;
  destroy = vi.fn(() => {
    this.destroyed = true;
  });
  on(event: string, listener: () => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }
  emit(event: string) {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
}

function createController(
  initial: Partial<DesktopSurfaceSettings> = {},
  availableDisplays: OverlayDisplay[] = displays,
) {
  const window = new FakeWindow();
  let current = settings(initial);
  const saveBounds = vi.fn(async (displayId: string, bounds: DesktopRectangle) => {
    current = {
      ...current,
      tooltipBoundsByDisplay: { ...current.tooltipBoundsByDisplay, [displayId]: bounds },
    };
  });
  const createWindow = vi.fn(() => window);
  const controller = createTooltipWindowController({
    createWindow,
    getDisplays: () => ({
      displays: availableDisplays,
      fallbackDisplayId: availableDisplays[0]?.id,
    }),
    getSettings: async () => current,
    saveBounds,
    boundsSaveDelayMs: 0,
  });
  return {
    window,
    controller,
    saveBounds,
    createWindow,
    setSettings(patch: Partial<DesktopSurfaceSettings>) {
      current = { ...current, ...patch };
    },
  };
}

async function settle() {
  await vi.runAllTimersAsync();
}

describe("tooltip window controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates one hidden window and positions it before showing", async () => {
    const { controller, window, createWindow } = createController();
    controller.start();
    controller.start();
    expect(createWindow).toHaveBeenCalledTimes(1);
    expect(window.visible).toBe(false);

    await controller.show(lease);
    expect(window.setBounds).toHaveBeenCalledWith({ x: 1200, y: 260, width: 720, height: 560 });
    expect(window.setBounds.mock.invocationCallOrder[0]).toBeLessThan(
      window.show.mock.invocationCallOrder[0]!,
    );
    expect(window.visible).toBe(true);
    expect(window.focused).toBe(true);

    await controller.show(lease);
    expect(createWindow).toHaveBeenCalledTimes(1);
  });

  it("restores a hidden minimized window only when ready to position and show it", async () => {
    const window = new FakeWindow();
    window.minimize();
    const controller = createTooltipWindowController({
      createWindow: () => window,
      getDisplays: () => {
        expect(window.isMinimized()).toBe(false);
        return { displays };
      },
      getSettings: async () => settings(),
      saveBounds: async () => undefined,
    });
    const showing = controller.show(lease);

    expect(window.isVisible()).toBe(false);
    expect(window.isMinimized()).toBe(true);
    expect(window.restore).not.toHaveBeenCalled();
    await showing;

    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.restore.mock.invocationCallOrder[0]).toBeLessThan(
      window.setBounds.mock.invocationCallOrder[0]!,
    );
    expect(window.setBounds.mock.invocationCallOrder[0]).toBeLessThan(
      window.show.mock.invocationCallOrder[0]!,
    );
    expect(window.isVisible()).toBe(true);
    expect(window.isMinimized()).toBe(false);

    await controller.show(lease);
    expect(window.restore).toHaveBeenCalledOnce();
  });

  it("keeps the drag source visible through an external blur", async () => {
    const window = new FakeWindow();
    const controller = createTooltipWindowController({
      createWindow: () => window,
      getDisplays: () => ({ displays }),
      getSettings: async () => settings(),
      saveBounds: async () => undefined,
      isDragActive: async () => true,
    });
    controller.start();
    await controller.show(lease);
    window.focused = false;
    window.emit("blur");
    await settle();
    expect(window.visible).toBe(true);
  });
  it("hides on blur when unpinned and stays open when pinned", async () => {
    const { controller, window, setSettings } = createController();
    controller.start();
    await controller.show(lease);

    setSettings({ tooltipPinned: true });
    window.focused = false;
    window.emit("blur");
    await settle();
    expect(window.visible).toBe(true);

    setSettings({ tooltipPinned: false });
    window.emit("blur");
    await settle();
    expect(window.visible).toBe(false);
  });

  it("does not hide on a stale blur once focus has returned", async () => {
    const { controller, window } = createController();
    controller.start();
    await controller.show(lease);
    window.emit("blur");
    window.focused = true;
    await settle();
    expect(window.visible).toBe(true);
  });

  it("stores user move/resize bounds for the display it was opened on", async () => {
    const { controller, window, saveBounds } = createController();
    controller.start();
    await controller.show(lease);

    window.bounds = { x: 50, y: 60, width: 800, height: 600 };
    window.emit("resized");
    window.emit("moved");
    await settle();

    expect(saveBounds).toHaveBeenCalledTimes(1);
    expect(saveBounds).toHaveBeenCalledWith("\\\\.\\DISPLAY2", {
      x: 50,
      y: 60,
      width: 800,
      height: 600,
    });
  });

  it("does not persist the bounds it applied itself", async () => {
    const { controller, window, saveBounds } = createController();
    controller.start();
    await controller.show(lease);
    window.emit("moved");
    await settle();
    expect(saveBounds).not.toHaveBeenCalled();
  });

  it("files a move onto another monitor under the destination display", async () => {
    const { controller, window, saveBounds } = createController();
    controller.start();
    await controller.show(lease);

    window.bounds = { x: -1500, y: 100, width: 700, height: 500 };
    window.emit("moved");
    await settle();

    expect(saveBounds).toHaveBeenCalledWith("\\\\.\\DISPLAY1", {
      x: -1500,
      y: 100,
      width: 700,
      height: 500,
    });
  });

  it("saves a pending move before repositioning for the next opening", async () => {
    const { controller, window, saveBounds } = createController();
    controller.start();
    await controller.show(lease);

    window.bounds = { x: 10, y: 20, width: 800, height: 600 };
    window.emit("resized");
    // Reopen before the debounce elapsed: the move must not be lost or refiled.
    await controller.show({ ...lease, displayId: "\\\\.\\DISPLAY1" });

    expect(saveBounds).toHaveBeenCalledTimes(1);
    expect(saveBounds).toHaveBeenCalledWith("\\\\.\\DISPLAY2", {
      x: 10,
      y: 20,
      width: 800,
      height: 600,
    });
  });
  it("centers the preview on the current display and restores exact prior bounds", async () => {
    const { controller, window, saveBounds } = createController();
    controller.start();
    await controller.show(lease);
    const original = { x: 180, y: 120, width: 800, height: 600 };
    window.bounds = original;

    await controller.setPreviewOpen(true);

    expect(window.getBounds()).toEqual({ x: 1080, y: 160, width: 960, height: 760 });
    await controller.setPreviewOpen(false);

    expect(window.getBounds()).toEqual(original);
    expect(saveBounds).not.toHaveBeenCalled();
  });

  it("clamps preview dimensions to the work-area percentages", async () => {
    const compactDisplays: OverlayDisplay[] = [
      {
        id: lease.displayId,
        workArea: { x: 100, y: -200, width: 1000, height: 700 },
      },
    ];
    const { controller, window } = createController({}, compactDisplays);
    controller.start();
    await controller.show(lease);

    await controller.setPreviewOpen(true);

    expect(window.getBounds()).toEqual({
      x: 140,
      y: -151,
      width: 920,
      height: 602,
    });
  });

  it("does not shrink a window already larger than the preview target", async () => {
    const { controller, window } = createController();
    controller.start();
    await controller.show(lease);
    const original = { x: 900, y: 130, width: 1100, height: 820 };
    window.bounds = original;

    await controller.setPreviewOpen(true);

    expect(window.getBounds()).toEqual({
      x: 1010,
      y: 130,
      width: 1100,
      height: 820,
    });
    await controller.setPreviewOpen(false);
    expect(window.getBounds()).toEqual(original);
  });

  it("ignores resize-generated blur but still hides on an external blur", async () => {
    const { controller, window } = createController();
    controller.start();
    await controller.show(lease);
    window.setBounds.mockImplementation((bounds) => {
      window.bounds = { ...bounds };
      window.focused = false;
      window.emit("blur");
    });

    await controller.setPreviewOpen(true);
    await settle();
    expect(window.visible).toBe(true);
    expect(window.focused).toBe(true);

    window.focused = false;
    window.emit("blur");
    await settle();
    expect(window.visible).toBe(false);
  });

  it("does not persist temporary preview-window geometry", async () => {
    const { controller, window, saveBounds } = createController();
    controller.start();
    await controller.show(lease);
    const original = window.getBounds();

    await controller.setPreviewOpen(true);
    window.bounds = { x: 1070, y: 150, width: 980, height: 770 };
    window.emit("resized");
    window.emit("moved");
    await settle();

    expect(saveBounds).not.toHaveBeenCalled();
    await controller.setPreviewOpen(false);
    expect(window.getBounds()).toEqual(original);
    expect(saveBounds).not.toHaveBeenCalled();
  });

  it("recreates the window if it was destroyed and disposes it on stop", async () => {
    const { controller, window, createWindow } = createController();
    controller.start();
    window.destroyed = true;
    await controller.show(lease);
    expect(createWindow).toHaveBeenCalledTimes(2);
    window.destroyed = false;
    controller.dispose();
    expect(window.destroy).toHaveBeenCalledTimes(1);
  });
});
