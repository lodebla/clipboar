/**
 * Full Settings/Diagnostics window. The renderer is prepared hidden after the
 * runtime and IPC are ready, then reused for the first open. Closing destroys
 * that renderer so sensitive form values do not survive in a hidden DOM.
 */
export interface SettingsWindowHandle {
  show(): void;
  focus(): void;
  restore(): void;
  isMinimized(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
  once(event: "closed" | "ready-to-show", listener: () => void): unknown;
}

export interface SettingsWindowController {
  /** Create a hidden renderer without showing or focusing it. */
  prepare(): void;
  open(): void;
  /** True only after an explicit open request and before the user closes it. */
  isOpen(): boolean;
  dispose(): void;
}

const REPREPARE_IDLE_MS = 300;
const READY_TIMEOUT_MS = 15_000;

export function createSettingsWindowController(options: {
  createWindow(): SettingsWindowHandle;
}): SettingsWindowController {
  let window: SettingsWindowHandle | null = null;
  let readyWindow: SettingsWindowHandle | null = null;
  let openRequested = false;
  let disposed = false;
  let reprepareTimer: ReturnType<typeof setTimeout> | null = null;
  let readinessTimer: ReturnType<typeof setTimeout> | null = null;

  const live = (): SettingsWindowHandle | null =>
    window && !window.isDestroyed() ? window : null;

  const clearReprepareTimer = (): void => {
    if (reprepareTimer === null) return;
    clearTimeout(reprepareTimer);
    reprepareTimer = null;
  };

  const clearReadinessTimer = (): void => {
    if (readinessTimer === null) return;
    clearTimeout(readinessTimer);
    readinessTimer = null;
  };

  const reveal = (current: SettingsWindowHandle): void => {
    if (current.isMinimized()) current.restore();
    current.show();
    current.focus();
  };

  const createPreparedWindow = (): SettingsWindowHandle | null => {
    if (disposed) return null;
    const current = live();
    if (current) return current;

    let created: SettingsWindowHandle;
    try {
      created = options.createWindow();
    } catch {
      // A hidden warm-up is optional. Leave the controller retryable so a
      // later user open can attempt window creation again.
      return null;
    }
    window = created;
    readyWindow = null;
    readinessTimer = setTimeout(() => {
      readinessTimer = null;
      if (disposed || window !== created || readyWindow === created) return;

      // A renderer that never becomes ready cannot be reused. Clear the
      // reference before destroying it so `closed` does not schedule another
      // automatic preparation; a later explicit open can retry.
      window = null;
      readyWindow = null;
      openRequested = false;
      try {
        if (!created.isDestroyed()) created.destroy();
      } catch {
        // The timed-out window is already detached from the controller.
      }
    }, READY_TIMEOUT_MS);
    readinessTimer.unref?.();
    created.once("ready-to-show", () => {
      if (disposed || window !== created || created.isDestroyed()) return;
      clearReadinessTimer();
      readyWindow = created;
      if (openRequested) reveal(created);
    });
    created.once("closed", () => {
      if (window !== created) return;
      clearReadinessTimer();
      window = null;
      readyWindow = null;
      openRequested = false;
      if (disposed) return;
      clearReprepareTimer();
      reprepareTimer = setTimeout(() => {
        reprepareTimer = null;
        if (!disposed) createPreparedWindow();
      }, REPREPARE_IDLE_MS);
      // A pending timer should not keep a tray-first process alive by itself.
      reprepareTimer.unref?.();
    });
    return created;
  };

  return {
    prepare() {
      if (disposed) return;
      clearReprepareTimer();
      createPreparedWindow();
    },
    open() {
      if (disposed) return;
      clearReprepareTimer();
      const current = createPreparedWindow();
      if (!current) return;
      openRequested = true;
      if (readyWindow === current) reveal(current);
    },
    isOpen: () => openRequested && live() !== null,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearReprepareTimer();
      clearReadinessTimer();
      openRequested = false;
      const current = live();
      window = null;
      readyWindow = null;
      current?.destroy();
    },
  };
}
