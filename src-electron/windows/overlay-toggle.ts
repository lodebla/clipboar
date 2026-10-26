/**
 * Shortcut toggle for one overlay. A press while the overlay is visible hides
 * it (the foreground window is then our own overlay, never a paste target).
 * A quick double press cancels a pending opening; later presses are ignored
 * until it finishes, so slow startup cannot repeatedly cancel the shortcut.
 */
export interface OverlayTogglePorts {
  isVisible(): boolean;
  now?(): number;
  open(): Promise<void>;
  hide(): Promise<void>;
}

const DOUBLE_PRESS_MS = 500;

export function createOverlayToggle(ports: OverlayTogglePorts): () => Promise<void> {
  let pending: { cancelled: boolean; startedAt: number } | null = null;
  return async () => {
    if (pending) {
      if ((ports.now?.() ?? Date.now()) - pending.startedAt <= DOUBLE_PRESS_MS)
        pending.cancelled = true;
      return;
    }
    if (ports.isVisible()) {
      await ports.hide();
      return;
    }
    const intent = { cancelled: false, startedAt: ports.now?.() ?? Date.now() };
    pending = intent;
    try {
      await ports.open();
    } finally {
      if (pending === intent) pending = null;
    }
    if (intent.cancelled) await ports.hide();
  };
}
