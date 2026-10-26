import { randomUUID } from "node:crypto";
import {
  parsePasteTargetLease,
  type PasteTargetLease,
} from "../../src/shared/paste-contracts";
import type { PasteTargetAdapter } from "./adapters/paste-target-adapter";

export interface TargetCaptureService {
  capture(): Promise<PasteTargetLease | null>;
}

export interface TargetCaptureServiceOptions {
  adapter: PasteTargetAdapter;
  now?: () => number;
  createId?: () => string;
  /**
   * Processes owning this app's own windows (overlays, main window, tray
   * menu). A foreground window of one of them is never a paste target.
   */
  excludedProcessIds?: readonly number[];
}

export function createTargetCaptureService(
  options: TargetCaptureServiceOptions,
): TargetCaptureService {
  const now = options.now ?? Date.now;
  const createId = options.createId ?? randomUUID;
  let nextGeneration = 0;
  let lastCapturedAt = -1;

  return {
    async capture(): Promise<PasteTargetLease | null> {
      try {
        const captured = await options.adapter.capture();
        if (
          captured === null ||
          options.excludedProcessIds?.includes(captured.processId)
        ) {
          return null;
        }

        const observedAt = now();
        if (!Number.isFinite(observedAt) || observedAt < 0) return null;
        const capturedAt = Math.max(observedAt, lastCapturedAt + 1);
        const generation = nextGeneration;
        const id = createId();
        const caretBounds = captured.caretBounds
          ? Object.freeze({ ...captured.caretBounds })
          : undefined;
        const normalized = parsePasteTargetLease({
          id,
          generation,
          capturedAt,
          platform: captured.platform,
          windowId: captured.windowId,
          processId: captured.processId,
          executableName: captured.executableName,
          displayId: captured.displayId,
          adapter: captured.adapter,
          caretBounds,
          displayBounds: captured.displayBounds,
        });
        if (normalized === null) return null;

        nextGeneration += 1;
        lastCapturedAt = capturedAt;

        // Keep the adapter's exact lease object when it is mutable. The
        // coordinator can then retain the exact capture object while the
        // generated identity and copied nested bounds are frozen here.
        try {
          Object.assign(captured, normalized, { caretBounds });
          if (normalized.executableName === undefined) {
            delete captured.executableName;
          }
          if (normalized.caretBounds === undefined) delete captured.caretBounds;
          if (normalized.displayBounds === undefined) {
            delete captured.displayBounds;
          } else {
            captured.displayBounds = Object.freeze({ ...normalized.displayBounds });
          }
          return Object.freeze(captured);
        } catch {
          return Object.freeze({
            ...normalized,
            ...(caretBounds ? { caretBounds } : {}),
          });
        }
      } catch {
        return null;
      }
    },
  };
}
