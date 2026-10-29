import type { DesktopSurfaceSettings } from "../../src/shared/desktop-settings";
import type {
  DesktopRectangle,
  PasteTargetLease,
} from "../../src/shared/paste-contracts";

/**
 * Desktop Tooltip window.
 *
 * Placement is a pure function of the captured TargetLease, the surface-local
 * settings, and the display list, so it is unit-testable without Electron. The
 * controller owns exactly one hidden, frameless overlay window: it is created
 * once, positioned before every show, hidden on blur unless pinned, and user
 * move/resize geometry is persisted per display.
 */

export const DEFAULT_TOOLTIP_SIZE = Object.freeze({ width: 720, height: 560 });
export const MIN_TOOLTIP_SIZE = Object.freeze({ width: 360, height: 280 });
const CARET_GAP = 8;
const DEFAULT_BOUNDS_SAVE_DELAY_MS = 250;

export interface OverlayDisplay {
  /** Key used for stored geometry; matches `PasteTargetLease.displayId`. */
  id: string;
  workArea: DesktopRectangle;
}

export type TooltipPlacementSettings = Pick<
  DesktopSurfaceSettings,
  "tooltipPlacement" | "tooltipBoundsByDisplay"
>;

/**
 * The display captured with the target lease wins; otherwise the runtime's
 * fallback (the display nearest the cursor), then the first display.
 */
export function selectLeaseDisplay(
  lease: PasteTargetLease | null,
  displays: readonly OverlayDisplay[],
  fallbackDisplayId?: string,
): OverlayDisplay {
  if (displays.length === 0) throw new Error("No display available");
  return (
    (lease && displays.find((display) => display.id === lease.displayId)) ||
    displays.find((display) => display.id === fallbackDisplayId) ||
    displays[0]!
  );
}

export function clampToWorkArea(
  rect: DesktopRectangle,
  workArea: DesktopRectangle,
  minSize: { width: number; height: number } = MIN_TOOLTIP_SIZE,
): DesktopRectangle {
  const width = Math.round(
    Math.min(Math.max(rect.width, minSize.width), workArea.width),
  );
  const height = Math.round(
    Math.min(Math.max(rect.height, minSize.height), workArea.height),
  );
  const x = Math.round(
    Math.min(Math.max(rect.x, workArea.x), workArea.x + workArea.width - width),
  );
  const y = Math.round(
    Math.min(Math.max(rect.y, workArea.y), workArea.y + workArea.height - height),
  );
  return { x, y, width, height };
}

function centerIn(
  size: { width: number; height: number },
  workArea: DesktopRectangle,
): DesktopRectangle {
  return clampToWorkArea(
    {
      x: workArea.x + (workArea.width - size.width) / 2,
      y: workArea.y + (workArea.height - size.height) / 2,
      width: size.width,
      height: size.height,
    },
    workArea,
  );
}

export function resolveTooltipBounds(
  lease: PasteTargetLease | null,
  settings: TooltipPlacementSettings,
  displays: readonly OverlayDisplay[],
  fallbackDisplayId?: string,
): DesktopRectangle {
  const display = selectLeaseDisplay(lease, displays, fallbackDisplayId);
  const { workArea } = display;
  const stored = settings.tooltipBoundsByDisplay[display.id];
  const size = stored
    ? { width: stored.width, height: stored.height }
    : DEFAULT_TOOLTIP_SIZE;

  if (settings.tooltipPlacement === "last-position" && stored) {
    return clampToWorkArea(stored, workArea);
  }

  const caret = lease?.caretBounds;
  if (settings.tooltipPlacement === "near-caret" && caret) {
    const below = caret.y + caret.height + CARET_GAP;
    const fitsBelow = below + size.height <= workArea.y + workArea.height;
    return clampToWorkArea(
      {
        x: caret.x,
        y: fitsBelow ? below : caret.y - CARET_GAP - size.height,
        width: size.width,
        height: size.height,
      },
      workArea,
    );
  }

  return centerIn(size, workArea);
}

/** The slice of `BrowserWindow` the controller drives. */
export interface TooltipWindowHandle {
  setBounds(bounds: DesktopRectangle): void;
  getBounds(): DesktopRectangle;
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
  on(event: "blur" | "moved" | "resized", listener: () => void): unknown;
}

export interface TooltipWindowControllerOptions {
  createWindow(): TooltipWindowHandle;
  getDisplays(lease: PasteTargetLease | null): {
    displays: OverlayDisplay[];
    fallbackDisplayId?: string;
  };
  getSettings(): Promise<
    Pick<
      DesktopSurfaceSettings,
      "tooltipPlacement" | "tooltipBoundsByDisplay" | "tooltipPinned"
    >
  >;
  saveBounds(displayId: string, bounds: DesktopRectangle): Promise<void>;
  onHidden?(): void;
  /** Checks only gesture state, never transfers clip content into main. */
  isDragActive?(): Promise<boolean>;
  boundsSaveDelayMs?: number;
}

export interface TooltipWindowController {
  /** Creates the hidden singleton window (idempotent). */
  start(): void;
  show(lease: PasteTargetLease | null): Promise<void>;
  setPreviewOpen(open: boolean): Promise<void>;
  hide(): void;
  minimize(): void;
  isVisible(): boolean;
  /** True while the Tooltip owns keyboard focus (a dismissal hands it back). */
  isFocused(): boolean;
  dispose(): void;
}

function sameBounds(left: DesktopRectangle, right: DesktopRectangle): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

/** The display whose work area overlaps the rectangle the most. */
export function displayForBounds(
  bounds: DesktopRectangle,
  displays: readonly OverlayDisplay[],
): OverlayDisplay | undefined {
  let best: OverlayDisplay | undefined;
  let bestArea = 0;
  for (const display of displays) {
    const { workArea } = display;
    const width =
      Math.min(bounds.x + bounds.width, workArea.x + workArea.width) -
      Math.max(bounds.x, workArea.x);
    const height =
      Math.min(bounds.y + bounds.height, workArea.y + workArea.height) -
      Math.max(bounds.y, workArea.y);
    const area = Math.max(0, width) * Math.max(0, height);
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  return best;
}

export function createTooltipWindowController(
  options: TooltipWindowControllerOptions,
): TooltipWindowController {
  const saveDelay = options.boundsSaveDelayMs ?? DEFAULT_BOUNDS_SAVE_DELAY_MS;
  let window: TooltipWindowHandle | undefined;
  let activeLease: PasteTargetLease | null = null;
  let appliedBounds: DesktopRectangle | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSave: { displayId: string; bounds: DesktopRectangle } | undefined;
  let previewBounds: DesktopRectangle | undefined;
  let applyingPreviewBounds = false;

  const live = (): TooltipWindowHandle | undefined =>
    window && !window.isDestroyed() ? window : undefined;

  const hide = (): void => {
    const current = live();
    if (!current || !current.isVisible()) return;
    current.hide();
    options.onHidden?.();
  };

  const flushBoundsSave = (): void => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    const save = pendingSave;
    pendingSave = undefined;
    if (!save) return;
    void options.saveBounds(save.displayId, save.bounds).catch(() => undefined);
  };

  // Bounds and their display are captured when the user moves/resizes, so a
  // later show on another display can neither lose nor misfile them.
  const scheduleBoundsSave = (): void => {
    const current = live();
    if (!current || !current.isVisible()) return;
    if (previewBounds || applyingPreviewBounds) return;
    const bounds = current.getBounds();
    if (appliedBounds && sameBounds(bounds, appliedBounds)) return;
    const { displays } = options.getDisplays(activeLease);
    const display = displayForBounds(bounds, displays);
    if (!display) return;
    appliedBounds = bounds;
    pendingSave = { displayId: display.id, bounds };
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushBoundsSave, saveDelay);
  };

  const ensureWindow = (): TooltipWindowHandle => {
    const existing = live();
    if (existing) return existing;
    const created = options.createWindow();
    created.on("blur", () => {
      if (applyingPreviewBounds) return;
      void Promise.all([
        options.getSettings(),
        options.isDragActive?.() ?? false,
      ])
        .then(([settings, dragging]) => {
          // Focus may have returned while settings and gesture state were read.
          if (!dragging && !settings.tooltipPinned && !created.isFocused()) hide();
        })
        .catch(() => undefined);
    });
    created.on("moved", scheduleBoundsSave);
    created.on("resized", scheduleBoundsSave);
    window = created;
    return created;
  };

  return {
    start() {
      ensureWindow();
    },
    async show(lease) {
      flushBoundsSave();
      const settings = await options.getSettings();
      const current = ensureWindow();
      // Windows restore() also shows the window, so wait until settings are
      // ready and keep restoration, placement and showing synchronous.
      if (current.isMinimized()) current.restore();
      const { displays, fallbackDisplayId } = options.getDisplays(lease);
      const bounds = resolveTooltipBounds(
        lease,
        settings,
        displays,
        fallbackDisplayId,
      );
      activeLease = lease;
      appliedBounds = bounds;
      current.setBounds(bounds);
      current.show();
      current.focus();
      previewBounds = undefined;
    },
    async setPreviewOpen(open) {
      const current = live();
      if (!current || (open && !current.isVisible())) return;
      if (open === Boolean(previewBounds)) return;
      let bounds: DesktopRectangle;
      if (open) {
        flushBoundsSave();
        const original = current.getBounds();
        const { displays, fallbackDisplayId } = options.getDisplays(activeLease);
        const display = displayForBounds(original, displays) ??
          selectLeaseDisplay(activeLease, displays, fallbackDisplayId);
        const { workArea } = display;
        const width = Math.min(workArea.width, Math.max(original.width, Math.floor(Math.min(960, workArea.width * 0.92))));
        const height = Math.min(workArea.height, Math.max(original.height, Math.floor(Math.min(760, workArea.height * 0.86))));
        bounds = {
          x: Math.round(workArea.x + (workArea.width - width) / 2),
          y: Math.round(workArea.y + (workArea.height - height) / 2),
          width,
          height,
        };
        previewBounds = original;
      } else {
        bounds = previewBounds!;
        previewBounds = undefined;
      }
      const hadFocus = current.isFocused();
      appliedBounds = bounds;
      applyingPreviewBounds = true;
      try {
        current.setBounds(bounds);
        if (hadFocus && current.isVisible()) current.focus();
      } finally {
        applyingPreviewBounds = false;
      }
    },
    hide,
    minimize: () => live()?.minimize(),
    isVisible: () => Boolean(live()?.isVisible()),
    isFocused: () => Boolean(live()?.isFocused()),
    dispose() {
      flushBoundsSave();
      const current = live();
      window = undefined;
      current?.destroy();
    },
  };
}
