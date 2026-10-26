import type { OverlayState } from "../../src/shared/desktop-overlay";
import type { PasteAdapterReadiness } from "./adapters/paste-target-adapter";
import type {
  PasteTargetLease,
  PasteTransactionRequest,
} from "../../src/shared/paste-contracts";

type OverlaySource = PasteTransactionRequest["source"];

export interface OverlayLeaseCoordinator {
  openTooltip(): Promise<void>;
  openArmory(): Promise<void>;
  leaseFor(source: OverlaySource): PasteTargetLease | null;
  pasteWarmupFor(source: OverlaySource): OverlayState["pasteWarmup"];
  updateReadiness(state: PasteAdapterReadiness): void;
  hideFor(source: OverlaySource): Promise<void>;
}

export interface OverlayLeaseCoordinatorOptions {
  capture(): Promise<PasteTargetLease | null>;
  readiness?(): PasteAdapterReadiness;
  onPasteWarmupChange?(source: OverlaySource): void;
  show(source: OverlaySource): void | Promise<void>;
  hide(source: OverlaySource): void | Promise<void>;
  /**
   * When capture yields no target because our other overlay owns the
   * foreground (e.g. Armory opened from the Tooltip), the opening overlay
   * inherits that overlay's lease instead of degrading to copy-only.
   */
  inheritFrom?(source: OverlaySource): OverlaySource | null;
  now?: () => number;
}

export function createOverlayLeaseCoordinator(
  options: OverlayLeaseCoordinatorOptions,
): OverlayLeaseCoordinator {
  const leases: Record<OverlaySource, PasteTargetLease | null> = {
    tooltip: null,
    "quick-armory": null,
  };
  const pasteWarmup: Record<OverlaySource, OverlayState["pasteWarmup"]> = {
    tooltip: null,
    "quick-armory": null,
  };
  const captureRevisions: Record<OverlaySource, number> = {
    tooltip: 0,
    "quick-armory": 0,
  };
  interface PendingOpen {
    source: OverlaySource;
    revision: number;
    lease: PasteTargetLease | null;
    resolve(): void;
    reject(reason: unknown): void;
  }
  const pending: PendingOpen[] = [];
  let phase: "idle" | "capturing" | "showing" = "idle";

  const drain = async (): Promise<void> => {
    phase = "capturing";
    const batch: PendingOpen[] = [];
    while (pending.length > 0) {
      const next = pending.shift()!;
      try {
        next.lease = await options.capture();
      } catch {
        next.lease = null;
      }
      if (next.lease === null) {
        const donor = options.inheritFrom?.(next.source) ?? null;
        if (donor !== null && donor !== next.source) next.lease = leases[donor];
      }
      batch.push(next);
      // Admit shortcut callbacks queued by the capture continuation before
      // any overlay can take foreground focus.
      await Promise.resolve();
    }

    phase = "showing";
    for (const next of batch) {
      try {
        if (captureRevisions[next.source] === next.revision) {
          // A null lease still opens the overlay: confirmation then degrades
          // to copy-only instead of the shortcut silently doing nothing.
          leases[next.source] = next.lease;
          pasteWarmup[next.source] = next.lease === null && options.readiness?.() === "starting" ? "starting" : null;
          await options.show(next.source);
        }
        next.resolve();
      } catch (error) {
        next.reject(error);
      }
    }
    phase = "idle";
  };

  const open = (source: OverlaySource): Promise<void> => {
    // A callback arriving while an overlay show is still settling cannot
    // safely capture: the overlay may already own foreground focus.
    if (phase === "showing") return Promise.resolve();

    const revision = captureRevisions[source] + 1;
    captureRevisions[source] = revision;
    const operation = new Promise<void>((resolve, reject) => {
      pending.push({ source, revision, lease: null, resolve, reject });
    });
    if (phase === "idle") void drain();
    return operation;
  };

  return {
    openTooltip: () => open("tooltip"),
    openArmory: () => open("quick-armory"),
    leaseFor(source): PasteTargetLease | null {
      return leases[source];
    },
    pasteWarmupFor: (source) => pasteWarmup[source],
    updateReadiness(state) {
      if (state === "starting") return;
      for (const source of ["tooltip", "quick-armory"] as const) {
        if (pasteWarmup[source] === null || (state === "ready" && pasteWarmup[source] !== "starting")) continue;
        pasteWarmup[source] = state === "ready" ? "ready-next-open" : null;
        options.onPasteWarmupChange?.(source);
      }
    },
    async hideFor(source): Promise<void> {
      await options.hide(source);
    },
  };
}
