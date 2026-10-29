import { describe, expect, it, vi } from "vitest";
import {
  ARMORY_BOTTOM_MARGIN,
  ARMORY_WINDOW_SIZES,
  createArmoryWindowController,
  resolveArmoryPlacement,
  type ArmoryWindowHandle,
} from "../../../src-electron/windows/armory-window";
import type { OverlayDisplay } from "../../../src-electron/windows/tooltip-window";
import type {
  DesktopRectangle,
  PasteTargetLease,
} from "../../../src/shared/paste-contracts";

const display: OverlayDisplay = {
  id: "\\\\.\\DISPLAY1",
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
};

const lease: PasteTargetLease = {
  id: "lease-1",
  generation: 1,
  capturedAt: 5,
  platform: "win32",
  windowId: "0x1",
  processId: 7,
  displayId: display.id,
  adapter: "window-keystroke",
};

const ARMORY_SIZE = ARMORY_WINDOW_SIZES.standard;
const bottom = { armoryPlacement: "bottom-center", armorySize: "standard" } as const;
const nearCaret = { armoryPlacement: "near-caret", armorySize: "standard" } as const;

const bottomCenter = {
  x: (1920 - ARMORY_SIZE.width) / 2,
  y: 1040 - ARMORY_SIZE.height - ARMORY_BOTTOM_MARGIN,
  width: ARMORY_SIZE.width,
  height: ARMORY_SIZE.height,
};

describe("resolveArmoryPlacement", () => {
  it("defaults to bottom-center 20 px above the work area bottom", () => {
    expect(resolveArmoryPlacement(bottom, lease, display)).toEqual({
      mode: "bottom-center",
      bounds: bottomCenter,
    });
  });

  it("uses the large HUD bounds when the shared Armory size is large", () => {
    const large = ARMORY_WINDOW_SIZES.large;
    expect(large.width).toBeGreaterThan(ARMORY_SIZE.width);
    expect(
      resolveArmoryPlacement({ ...bottom, armorySize: "large" }, lease, display).bounds,
    ).toEqual({
      x: (1920 - large.width) / 2,
      y: 1040 - large.height - ARMORY_BOTTOM_MARGIN,
      ...large,
    });
  });

  it("falls back from near-caret to bottom-center without caret bounds", () => {
    expect(
      resolveArmoryPlacement(
        nearCaret,
        { ...lease, caretBounds: undefined },
        display,
      ).mode,
    ).toBe("bottom-center");
    expect(resolveArmoryPlacement(nearCaret, null, display).bounds).toEqual(
      bottomCenter,
    );
  });

  it("centers under the caret and flips above near the bottom edge", () => {
    const below = resolveArmoryPlacement(
      nearCaret,
      { ...lease, caretBounds: { x: 900, y: 200, width: 2, height: 20 } },
      display,
    );
    expect(below).toEqual({
      mode: "near-caret",
      bounds: { x: 900 - ARMORY_SIZE.width / 2, y: 228, ...ARMORY_SIZE },
    });
    const above = resolveArmoryPlacement(
      nearCaret,
      { ...lease, caretBounds: { x: 900, y: 950, width: 2, height: 20 } },
      display,
    );
    expect(above.bounds.y).toBe(950 - 8 - ARMORY_SIZE.height);
  });

  it("keeps the HUD size and clamps it inside the work area", () => {
    const placed = resolveArmoryPlacement(
      nearCaret,
      { ...lease, caretBounds: { x: 5, y: 10, width: 2, height: 20 } },
      display,
    );
    expect(placed.bounds).toMatchObject({ x: 0, ...ARMORY_SIZE });
  });

  it("supports screen-center", () => {
    expect(
      resolveArmoryPlacement({ ...bottom, armoryPlacement: "screen-center" }, lease, display).bounds,
    ).toEqual({
      x: (1920 - ARMORY_SIZE.width) / 2,
      y: (1040 - ARMORY_SIZE.height) / 2,
      ...ARMORY_SIZE,
    });
  });
});

class FakeWindow implements ArmoryWindowHandle {
  visible = false;
  focused = false;
  destroyed = false;
  minimized = false;
  bounds: DesktopRectangle | undefined;
  opacity = 1;
  private blurListener: (() => void) | undefined;
  setBounds = vi.fn((bounds: DesktopRectangle) => {
    this.bounds = bounds;
  });
  setOpacity = vi.fn((opacity: number) => {
    this.opacity = opacity;
  });
  show = vi.fn(() => {
    this.visible = true;
  });
  focus = vi.fn(() => {
    this.focused = true;
  });
  hide = vi.fn(() => {
    this.visible = false;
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
  destroy = vi.fn();
  on(_event: "blur", listener: () => void) {
    this.blurListener = listener;
  }
  blur() {
    this.focused = false;
    this.blurListener?.();
  }
}

describe("armory window controller", () => {
  it("positions before showing and hides on blur, reporting the hide", async () => {
    const window = new FakeWindow();
    const onHidden = vi.fn();
    const controller = createArmoryWindowController({
      createWindow: () => window,
      getDisplays: () => ({ displays: [display] }),
      getSettings: async () => bottom,
      onHidden,
    });
    controller.start();
    const placement = await controller.show(lease);

    expect(placement.bounds).toEqual(bottomCenter);
    expect(window.setBounds.mock.invocationCallOrder[0]).toBeLessThan(
      window.show.mock.invocationCallOrder[0]!,
    );
    expect(controller.isVisible()).toBe(true);

    window.blur();
    expect(controller.isVisible()).toBe(false);
    expect(onHidden).toHaveBeenCalledTimes(1);
  });

  it("restores a hidden minimized window only when ready to position and show it", async () => {
    const window = new FakeWindow();
    window.minimize();
    const controller = createArmoryWindowController({
      createWindow: () => window,
      getDisplays: () => {
        expect(window.isMinimized()).toBe(false);
        return { displays: [display] };
      },
      getSettings: async () => bottom,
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

  it("hides fully transparent and reopens opaque before showing", async () => {
    const window = new FakeWindow();
    const controller = createArmoryWindowController({
      createWindow: () => window,
      getDisplays: () => ({ displays: [display] }),
      getSettings: async () => bottom,
    });
    await controller.show(lease);

    controller.hide();
    expect(window.opacity).toBe(0);
    expect(window.setOpacity.mock.invocationCallOrder.at(-1)).toBeLessThan(
      window.hide.mock.invocationCallOrder[0]!,
    );

    await controller.show(lease);
    expect(window.opacity).toBe(1);
    expect(window.setOpacity.mock.invocationCallOrder.at(-1)).toBeLessThan(
      window.show.mock.invocationCallOrder.at(-1)!,
    );
  });
});
