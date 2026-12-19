import {
  isPasteAdapter,
  type PasteAdapter,
  type PasteTargetLease,
} from "./paste-contracts";
import { isRecord } from "./type-guards";

/**
 * Renderer-visible overlay state. The renderer never receives the raw
 * TargetLease (window handles and process identity stay in main); it gets a
 * label for the captured destination so the Tooltip and Quick Armory can show
 * where a paste will land, or that it will degrade to copy-only.
 */
export type OverlaySurface = "tooltip" | "quick-armory";

export interface OverlayTargetSummary {
  label: string;
  adapter: PasteAdapter;
  capturedAt: number;
  suggestedIds?: string[];
}

export interface OverlayState {
  surface: OverlaySurface;
  visible: boolean;
  target: OverlayTargetSummary | null;
  pasteWarmup: "starting" | "ready-next-open" | null;
}

const MAX_LABEL_LENGTH = 80;

export function isOverlaySurface(value: unknown): value is OverlaySurface {
  return value === "tooltip" || value === "quick-armory";
}

export function summarizeLeaseTarget(
  lease: PasteTargetLease | null,
): OverlayTargetSummary | null {
  if (!lease) return null;
  const label = (lease.executableName ?? "Finestra attiva").slice(
    0,
    MAX_LABEL_LENGTH,
  );
  return { label, adapter: lease.adapter, capturedAt: lease.capturedAt };
}

function parseTargetSummary(value: unknown): OverlayTargetSummary | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  const { label, adapter, capturedAt, suggestedIds } = value;
  if (keys.length !== (suggestedIds === undefined ? 3 : 4)) return null;
  if (
    typeof label !== "string" ||
    label.trim().length === 0 ||
    label.length > MAX_LABEL_LENGTH ||
    !isPasteAdapter(adapter) ||
    typeof capturedAt !== "number" ||
    !Number.isFinite(capturedAt) ||
    capturedAt < 0
  ) {
    return null;
  }
  if (suggestedIds !== undefined) {
    if (
      !Array.isArray(suggestedIds) ||
      suggestedIds.length > 8 ||
      suggestedIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 256) ||
      new Set(suggestedIds).size !== suggestedIds.length
    ) return null;
    return { label, adapter, capturedAt, suggestedIds };
  }
  return { label, adapter, capturedAt };
}

export function parseOverlayState(value: unknown): OverlayState | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (
    keys.length !== 4 ||
    !isOverlaySurface(value.surface) ||
    typeof value.visible !== "boolean" ||
    (value.pasteWarmup !== null && value.pasteWarmup !== "starting" && value.pasteWarmup !== "ready-next-open")
  ) {
    return null;
  }
  let target: OverlayTargetSummary | null = null;
  if (value.target !== null) {
    target = parseTargetSummary(value.target);
    if (!target) return null;
  }
  return { surface: value.surface, visible: value.visible, target, pasteWarmup: value.pasteWarmup };
}
