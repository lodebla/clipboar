import type { PasteTargetLease } from "../../../src/shared/paste-contracts";

export type PasteInjectionResult = "confirmed" | "unverified" | "failed";
export type PasteAdapterReadiness = "starting" | "ready" | "unavailable";

export interface PasteTargetAdapter {
  readiness?(): PasteAdapterReadiness;
  onReadinessChange?(listener: (state: PasteAdapterReadiness) => void): () => void;
  /** Start expensive native helper initialization without delaying startup. */
  warm?(): void | Promise<void>;
  /** Release native helper resources and settle any outstanding operations. */
  dispose?(): void | Promise<void>;
  capture(): Promise<PasteTargetLease | null>;
  isValid(lease: PasteTargetLease): Promise<boolean>;
  reactivate(lease: PasteTargetLease): Promise<boolean>;
  injectPaste(lease: PasteTargetLease): Promise<PasteInjectionResult>;
}

/**
 * Platforms without a native adapter yet (macOS, Linux). Capture never yields
 * a lease, so overlays still open and confirmation degrades to copy-only.
 */
export const COPY_ONLY_TARGET_ADAPTER: PasteTargetAdapter = Object.freeze({
  capture: async () => null,
  isValid: async () => false,
  reactivate: async () => false,
  injectPaste: async (): Promise<PasteInjectionResult> => "failed",
});
