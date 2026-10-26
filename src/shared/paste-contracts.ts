import type { HistoryPayload } from "./history-repository";
import { isRecord } from "./type-guards";
import type { MultiPasteSeparator } from "./types";

export interface DesktopRectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type PasteAdapter = "window-keystroke" | "powershell-uia" | "dotnet-helper";

export interface PasteTargetLease {
  id: string;
  generation: number;
  capturedAt: number;
  platform: "win32";
  windowId: string;
  processId: number;
  executableName?: string;
  displayId: string;
  adapter: PasteAdapter;
  caretBounds?: DesktopRectangle;
  /**
   * Physical-pixel bounds of the monitor that owned the target window.
   * Electron main maps them onto its DIP display list; `displayId` stays the
   * stable per-monitor key for stored overlay geometry.
   */
  displayBounds?: DesktopRectangle;
}

export type PasteResultStatus =
  | "confirmed"
  | "injected-unverified"
  | "copied-only"
  | "target-stale"
  | "permission-denied"
  | "unsupported";

export interface PasteResult {
  status: PasteResultStatus;
  copied: boolean;
  injected: boolean;
  adapter: PasteAdapter;
  diagnosticCode?: string;
}

export interface PasteTransactionRequest {
  lease: PasteTargetLease;
  payload: HistoryPayload;
  source: "tooltip" | "quick-armory";
  retainConfirmedItemInClipboard: boolean;
}

/**
 * Renderer-facing paste command. The renderer names the confirmed history
 * item only: Electron main resolves (and, for encrypted profiles, decrypts)
 * the payload, selects the lease captured before the overlay opened, and
 * reads the retention setting itself.
 */
export interface PasteExecuteRequest {
  itemId: string;
  source: PasteTransactionRequest["source"];
}

/** Renderer bulk copy: item IDs only; main joins their text payloads. */
export interface CopyItemsRequest {
  itemIds: string[];
  source: PasteTransactionRequest["source"];
  separator?: MultiPasteSeparator;
}

/** Upper bound for one bulk copy request (a Tooltip selection). */
export const MAX_COPY_ITEMS = 500;

const PASTE_ADAPTERS: readonly PasteAdapter[] = [
  "window-keystroke",
  "powershell-uia",
  "dotnet-helper",
];

const PASTE_RESULT_STATUSES: readonly PasteResultStatus[] = [
  "confirmed",
  "injected-unverified",
  "copied-only",
  "target-stale",
  "permission-denied",
  "unsupported",
];

export function isPasteAdapter(value: unknown): value is PasteAdapter {
  return (
    typeof value === "string" && PASTE_ADAPTERS.includes(value as PasteAdapter)
  );
}

export function isPasteResultStatus(
  value: unknown,
): value is PasteResultStatus {
  return (
    typeof value === "string" &&
    PASTE_RESULT_STATUSES.includes(value as PasteResultStatus)
  );
}

export function parseDesktopRectangle(value: unknown): DesktopRectangle | null {
  if (!isRecord(value)) return null;

  const { x, y, width, height } = value;
  if (
    !isFiniteNumber(x) ||
    !isFiniteNumber(y) ||
    !isFiniteNumber(width) ||
    !isFiniteNumber(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }

  return { x, y, width, height };
}

export function parsePasteTargetLease(
  value: unknown,
): PasteTargetLease | null {
  if (!isRecord(value)) return null;

  const id = parseNonEmptyString(value.id);
  const windowId = parseNonEmptyString(value.windowId);
  const displayId = parseNonEmptyString(value.displayId);
  if (!id || !windowId || !displayId) return null;

  if (value.platform !== "win32") return null;
  if (!isPasteAdapter(value.adapter)) return null;

  if (!isNonNegativeInteger(value.generation)) return null;
  if (!isFiniteNumber(value.capturedAt) || value.capturedAt < 0) return null;
  if (!isNonNegativeInteger(value.processId)) return null;

  let executableName: string | undefined;
  if (value.executableName !== undefined) {
    const parsed = parseNonEmptyString(value.executableName);
    if (!parsed) return null;
    executableName = parsed;
  }

  let caretBounds: DesktopRectangle | undefined;
  if (value.caretBounds !== undefined) {
    const parsed = parseDesktopRectangle(value.caretBounds);
    if (!parsed) return null;
    caretBounds = parsed;
  }

  let displayBounds: DesktopRectangle | undefined;
  if (value.displayBounds !== undefined) {
    const parsed = parseDesktopRectangle(value.displayBounds);
    if (!parsed) return null;
    displayBounds = parsed;
  }

  return {
    id,
    generation: value.generation,
    capturedAt: value.capturedAt,
    platform: "win32",
    windowId,
    processId: value.processId,
    executableName,
    displayId,
    adapter: value.adapter,
    caretBounds,
    ...(displayBounds ? { displayBounds } : {}),
  };
}

export function parsePasteResult(value: unknown): PasteResult | null {
  if (!isRecord(value)) return null;

  if (!isPasteResultStatus(value.status)) return null;
  if (typeof value.copied !== "boolean" || typeof value.injected !== "boolean") {
    return null;
  }
  if (!isPasteAdapter(value.adapter)) return null;

  let diagnosticCode: string | undefined;
  if (value.diagnosticCode !== undefined) {
    const parsed = parseNonEmptyString(value.diagnosticCode);
    if (!parsed) return null;
    diagnosticCode = parsed;
  }

  return {
    status: value.status,
    copied: value.copied,
    injected: value.injected,
    adapter: value.adapter,
    diagnosticCode,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function parseNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}
