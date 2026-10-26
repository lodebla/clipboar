import { CLIPBOARD_MESSAGES } from "./clipboard-messages";
import type { SurfaceInvalidation } from "./surface-client";

export type SurfaceInvalidationListener = (event: SurfaceInvalidation) => void;

/**
 * Maps a browser runtime push message onto the platform-neutral
 * `SurfaceInvalidation` vocabulary. Browser surfaces receive lightweight
 * invalidations only (never history snapshots); anything unrelated or
 * malformed maps to `null` so adapters can ignore it.
 */
export function surfaceInvalidationFromRuntimeMessage(
  message: unknown,
): SurfaceInvalidation | null {
  if (typeof message !== "object" || message === null || !("type" in message))
    return null;
  switch (message.type) {
    case CLIPBOARD_MESSAGES.tooltipHistoryInvalidated:
    case CLIPBOARD_MESSAGES.historyInvalidated: {
      const data = "data" in message ? message.data : undefined;
      const revision =
        typeof data === "object" && data !== null && "revision" in data
          ? data.revision
          : undefined;
      return typeof revision === "number" && Number.isFinite(revision)
        ? { type: "history-invalidated", revision }
        : null;
    }
    case CLIPBOARD_MESSAGES.quickArmoryInvalidated:
      return { type: "quick-armory-invalidated" };
    default:
      return null;
  }
}
