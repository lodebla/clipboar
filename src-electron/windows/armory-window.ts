import type {
  ArmoryPlacement,
  DesktopSurfaceSettings,
} from "../../src/shared/desktop-settings";
import type { ArmorySize } from "../../src/shared/types";
import type {
  DesktopRectangle,
  PasteTargetLease,
} from "../../src/shared/paste-contracts";
import {
  clampToWorkArea,
  selectLeaseDisplay,
  type OverlayDisplay,
} from "./tooltip-window";

/**
 * Transparent window bounds per shared `armorySize`. The renderer's HUD panel
 * (plus target/sync badges) is centred inside with transparent margin; a
 * click on that margin closes the Armory like a click outside it.
 */
export const ARMORY_WINDOW_SIZES: Readonly<
  Record<ArmorySize, Readonly<{ width: number; height: number }>>
> = Object.freeze({
  standard: Object.freeze({ width: 800, height: 360 }),
  large: Object.freeze({ width: 1200, height: 420 }),
});

export type ArmoryWindowSettings = Pick<DesktopSurfaceSettings, "armoryPlacement"> & {
  armorySize: ArmorySize;
};
export const ARMORY_BOTTOM_MARGIN = 20;
const CARET_GAP = 8;

export interface ArmoryPlacementResult {
  mode: ArmoryPlacement;
  bounds: DesktopRectangle;
}

/**
 * Desktop Quick Armory HUD window. Placement is a pure function of the
 * Armory position setting, the captured TargetLease, and the display list:
 * bottom-center (default, 20 px above the work-area bottom), screen-center,
 * or near-caret, which falls back to bottom-center without caret bounds.
 */
export function resolveArmoryPlacement(
  settings: ArmoryWindowSettings,
  lease: PasteTargetLease | null,
  display: OverlayDisplay,
): ArmoryPlacementResult {
  const { workArea } = display;
  const size = ARMORY_WINDOW_SIZES[settings.armorySize] ?? ARMORY_WINDOW_SIZES.standard;
  const { width, height } = size;
  const bottomCenter = (): ArmoryPlacementResult => ({
    mode: "bottom-center",
    bounds: clampToWorkArea(
      {
        x: workArea.x + (workArea.width - width) / 2,
        y: workArea.y + workArea.height - height - ARMORY_BOTTOM_MARGIN,
        width,
        height,
      },
      workArea,
      size,
    ),
  });

  if (settings.armoryPlacement === "screen-center") {
    return {
      mode: "screen-center",
      bounds: clampToWorkArea(
        {
          x: workArea.x + (workArea.width - width) / 2,
          y: workArea.y + (workArea.height - height) / 2,
          width,
          height,
        },
        workArea,
        size,
      ),
    };
  }

  const caret = lease?.caretBounds;
  if (settings.armoryPlacement === "near-caret" && caret) {
    const below = caret.y + caret.height + CARET_GAP;
    const fitsBelow = below + height <= workArea.y + workArea.height;
    return {
      mode: "near-caret",
      bounds: clampToWorkArea(
        {
          x: caret.x - width / 2,
          y: fitsBelow ? below : caret.y - CARET_GAP - height,
          width,
          height,
        },
        workArea,
        size,
      ),
    };
  }

  return bottomCenter();
}

/** The slice of `BrowserWindow` the Armory controller drives. */
export interface ArmoryWindowHandle {
  setBounds(bounds: DesktopRectangle): void;
  setOpacity(opacity: number): void;
  show(): void;
  focus(): void;
  hide(): void;
  minimize(): void;
  restore(): void;
  isMinimized(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
  on(event: "blur", listener: () => void): unknown;
}

export interface ArmoryWindowControllerOptions {
  createWindow(): ArmoryWindowHandle;
  getDisplays(lease: PasteTargetLease | null): {
    displays: OverlayDisplay[];
    fallbackDisplayId?: string;
  };
  getSettings(): Promise<ArmoryWindowSettings>;
  onHidden?(): void;
}

export interface ArmoryWindowController {
  start(): void;
  show(lease: PasteTargetLease | null): Promise<ArmoryPlacementResult>;
  hide(): void;
  minimize(): void;
  isVisible(): boolean;
  /** True while the HUD owns keyboard focus (a dismissal hands it back). */
  isFocused(): boolean;
  dispose(): void;
}

/**
 * One hidden, frameless HUD window. It is transient: losing focus (for
 * example to the Tooltip or another app) hides it; the TargetLease stays with
 * the coordinator, so hiding never discards the captured destination.
 */
export function createArmoryWindowController(
  options: ArmoryWindowControllerOptions,
): ArmoryWindowController {
  let window: ArmoryWindowHandle | undefined;

  const live = (): ArmoryWindowHandle | undefined =>
    window && !window.isDestroyed() ? window : undefined;

  const hide = (): void => {
    const current = live();
    if (!current || !current.isVisible()) return;
    // On Windows, hiding a transparent (layered) window can leave a stale or
    // black frame on screen during the hide transition. Clearing the window
    // first leaves nothing for the compositor to draw.
    current.setOpacity(0);
    current.hide();
    options.onHidden?.();
  };

  const ensureWindow = (): ArmoryWindowHandle => {
    const existing = live();
    if (existing) return existing;
    const created = options.createWindow();
    created.on("blur", () => {
      if (!created.isFocused()) hide();
    });
    window = created;
    return created;
  };

  return {
    start() {
      ensureWindow();
    },
    async show(lease) {
      const settings = await options.getSettings();
      const current = ensureWindow();
      // Windows restore() also shows the window, so wait until settings are
      // ready and keep restoration, placement and showing synchronous.
      if (current.isMinimized()) current.restore();
      const { displays, fallbackDisplayId } = options.getDisplays(lease);
      const display = selectLeaseDisplay(lease, displays, fallbackDisplayId);
      const placement = resolveArmoryPlacement(settings, lease, display);
      current.setBounds(placement.bounds);
      current.setOpacity(1);
      current.show();
      current.focus();
      return placement;
    },
    hide,
    minimize: () => live()?.minimize(),
    isVisible: () => Boolean(live()?.isVisible()),
    isFocused: () => Boolean(live()?.isFocused()),
    dispose() {
      const current = live();
      window = undefined;
      current?.destroy();
    },
  };
}
