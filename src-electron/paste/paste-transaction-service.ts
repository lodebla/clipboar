import { createHash } from "node:crypto";
import type { HistoryPayload } from "../../src/shared/history-repository";
import type {
  PasteAdapter,
  PasteResult,
  PasteResultStatus,
  PasteTransactionRequest,
} from "../../src/shared/paste-contracts";
import type { ClipboardType, FileEntry } from "../../src/shared/types";
import type { WriteSuppression } from "../clipboard/write-suppression";
import type { PasteTargetAdapter } from "./adapters/paste-target-adapter";
import { PASTE_DIAGNOSTIC } from "../../src/shared/paste-diagnostics";

type Awaitable<T> = T | Promise<T>;
type PhysicalClipboardType = "text" | "image";

export interface ClipboardSnapshot {
  type: PhysicalClipboardType;
  content: string;
  /**
   * `false` when the physical clipboard holds formats this snapshot cannot
   * represent (files, HTML, RTF, ...). Such a snapshot is never restored:
   * writing back only its text/image view would destroy the user's data.
   */
  complete?: boolean;
}

interface ClipboardImageValue {
  isEmpty(): boolean;
  toDataURL(): string;
}

export interface PasteClipboardPort {
  writeText(content: string): Awaitable<void | string>;
  writeImage(content: string): Awaitable<void | string>;
  writeFiles?(files: readonly FileEntry[]): Awaitable<void>;
  filesAvailable?(files: readonly FileEntry[]): Awaitable<boolean>;
  readFiles?(): Awaitable<readonly string[]>;
  readText(): string;
  readImage(): unknown;
  snapshot?(): ClipboardSnapshot;
}

export interface PasteTransactionServiceOptions {
  clipboard: PasteClipboardPort;
  suppression: WriteSuppression;
  adapter: PasteTargetAdapter;
  overlays: {
    hideTooltip(): Awaitable<void>;
    hideArmory(): Awaitable<void>;
  };
  delayMs:
    | number
    | ((request: PasteTransactionRequest) => number);
  sleep(ms: number): Promise<void>;
  fingerprint?: (value: string) => string;
  now?: () => number;
  logger?: {
    warn?(diagnosticCode: string): void;
    error?(diagnosticCode: string): void;
  };
}

/** Stage a payload for manual paste without touching any target window. */
export interface PasteCopyRequest {
  payload: HistoryPayload;
  source: PasteTransactionRequest["source"];
  adapter: PasteAdapter;
  diagnosticCode: string;
}

export interface PasteTransactionService {
  paste(request: PasteTransactionRequest): Promise<PasteResult>;
  copyOnly(request: PasteCopyRequest): Promise<PasteResult>;
}

/**
 * Must outlive the watcher's slowest (idle) poll cadence plus a sample, or
 * the watcher can observe the staged/restored value after its token expired
 * and record the app's own write as a new capture.
 */
const WRITE_SUPPRESSION_WINDOW_MS = 5_000;
const RESTORE_SETTLE_MS = 250;

function physicalType(payload: HistoryPayload): PhysicalClipboardType {
  return payload.type === "image" ? "image" : "text";
}

function defaultFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function imageContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const image = value as Partial<ClipboardImageValue>;
  if (
    typeof image.isEmpty !== "function" ||
    typeof image.toDataURL !== "function" ||
    image.isEmpty()
  ) {
    return "";
  }
  return image.toDataURL();
}

function failureResult(
  adapter: PasteAdapter,
  status: PasteResultStatus,
  copied: boolean,
  diagnosticCode: string,
): PasteResult {
  return {
    status,
    copied,
    injected: false,
    adapter,
    diagnosticCode,
  };
}

type StageOutcome =
  | { staged: true; fingerprint: string; type: ClipboardType }
  | { staged: false; result: PasteResult };

export function createPasteTransactionService(
  options: PasteTransactionServiceOptions,
): PasteTransactionService {
  const now = options.now ?? Date.now;
  const fingerprint = options.fingerprint ?? defaultFingerprint;
  let active = false;

  const expiresAt = (): number => {
    const observed = now();
    return (Number.isFinite(observed) ? observed : Date.now()) +
      WRITE_SUPPRESSION_WINDOW_MS;
  };

  const report = (diagnosticCode: string): void => {
    try {
      options.logger?.warn?.(diagnosticCode);
    } catch {
      // Diagnostics must never change transaction behavior.
    }
  };

  const snapshotClipboard = (): ClipboardSnapshot => {
    if (options.clipboard.snapshot) {
      const snapshot = options.clipboard.snapshot();
      if (
        (snapshot.type !== "text" && snapshot.type !== "image") ||
        typeof snapshot.content !== "string" ||
        (snapshot.complete !== undefined &&
          typeof snapshot.complete !== "boolean")
      ) {
        throw new Error(PASTE_DIAGNOSTIC.clipboardSnapshotFailed);
      }
      return { ...snapshot };
    }

    const image = imageContent(options.clipboard.readImage());
    if (image.length > 0) return { type: "image", content: image };
    return { type: "text", content: options.clipboard.readText() };
  };

  const write = async (
    type: PhysicalClipboardType,
    content: string,
  ): Promise<string> => {
    const physicalContent =
      type === "image"
        ? await options.clipboard.writeImage(content)
        : await options.clipboard.writeText(content);
    return typeof physicalContent === "string" ? physicalContent : content;
  };

  /**
   * Write the payload and arm watcher suppression. Only an injection hides
   * the source overlay (the target must regain focus); a copy-only result
   * leaves it visible so it can tell the user to press Ctrl+V.
   */
  const stage = async (
    payload: HistoryPayload,
    source: PasteTransactionRequest["source"],
    adapter: PasteAdapter,
    hideOverlay: boolean,
  ): Promise<StageOutcome> => {
    const files = payload.type === "file" ? payload.files ?? [] : [];
    let available = true;
    if (payload.type === "file") {
      try {
        available = files.length > 0 && await options.clipboard.filesAvailable?.(files) === true;
      } catch {
        available = false;
      }
    }
    const nativeFiles = payload.type === "file" && available && options.clipboard.writeFiles !== undefined;
    const stagedType = nativeFiles ? "file" : physicalType(payload);
    let stagedRepresentation: string;
    try {
      if (nativeFiles) {
        await options.clipboard.writeFiles!(files);
        stagedRepresentation = payload.content;
      } else {
        stagedRepresentation = await write(physicalType(payload), payload.content);
      }
    } catch {
      report(PASTE_DIAGNOSTIC.clipboardStageFailed);
      return {
        staged: false,
        result: failureResult(
          adapter,
          "permission-denied",
          false,
          PASTE_DIAGNOSTIC.clipboardStageFailed,
        ),
      };
    }

    let stagedFingerprint: string;
    try {
      stagedFingerprint = fingerprint(stagedRepresentation);
      if (stagedFingerprint.length === 0) throw new Error("empty fingerprint");
      options.suppression.arm({
        type: stagedType as ClipboardType,
        fingerprint: stagedFingerprint,
        expiresAt: expiresAt(),
      });
    } catch {
      report(PASTE_DIAGNOSTIC.clipboardFingerprintFailed);
      return {
        staged: false,
        result: failureResult(
          adapter,
          "copied-only",
          true,
          PASTE_DIAGNOSTIC.clipboardFingerprintFailed,
        ),
      };
    }
    if (!available) {
      return {
        staged: false,
        result: failureResult(adapter, "copied-only", true, PASTE_DIAGNOSTIC.fileUnavailable),
      };
    }


    try {
      if (hideOverlay && source === "tooltip") await options.overlays.hideTooltip();
      else if (hideOverlay) await options.overlays.hideArmory();
    } catch {
      report(PASTE_DIAGNOSTIC.overlayHideFailed);
      return {
        staged: false,
        result: failureResult(
          adapter,
          "copied-only",
          true,
          PASTE_DIAGNOSTIC.overlayHideFailed,
        ),
      };
    }

    return { staged: true, fingerprint: stagedFingerprint, type: stagedType };
  };

  const execute = async (
    request: PasteTransactionRequest,
  ): Promise<PasteResult> => {
    const adapterId = request.lease.adapter;
    const shouldRestore =
      request.source === "quick-armory" &&
      !request.retainConfirmedItemInClipboard;
    let snapshot: ClipboardSnapshot | undefined;

    if (shouldRestore) {
      try {
        snapshot = snapshotClipboard();
      } catch {
        report(PASTE_DIAGNOSTIC.clipboardSnapshotFailed);
        return failureResult(
          adapterId,
          "permission-denied",
          false,
          PASTE_DIAGNOSTIC.clipboardSnapshotFailed,
        );
      }
    }

    const staged = await stage(request.payload, request.source, adapterId, true);
    if (!staged.staged) return staged.result;
    const stagedFingerprint = staged.fingerprint;

    let valid: boolean;
    try {
      valid = await options.adapter.isValid(request.lease);
    } catch {
      report(PASTE_DIAGNOSTIC.targetValidationFailed);
      return failureResult(
        adapterId,
        "permission-denied",
        true,
        PASTE_DIAGNOSTIC.targetValidationFailed,
      );
    }
    if (!valid) {
      report(PASTE_DIAGNOSTIC.targetStale);
      return failureResult(
        adapterId,
        "target-stale",
        true,
        PASTE_DIAGNOSTIC.targetStale,
      );
    }

    let reactivated: boolean;
    try {
      reactivated = await options.adapter.reactivate(request.lease);
    } catch {
      reactivated = false;
    }
    if (!reactivated) {
      report(PASTE_DIAGNOSTIC.targetReactivationFailed);
      return failureResult(
        adapterId,
        "permission-denied",
        true,
        PASTE_DIAGNOSTIC.targetReactivationFailed,
      );
    }

    try {
      const configuredDelay =
        typeof options.delayMs === "function"
          ? options.delayMs(request)
          : options.delayMs;
      await options.sleep(
        Number.isFinite(configuredDelay) && configuredDelay >= 0
          ? Math.trunc(configuredDelay)
          : 0,
      );
    } catch {
      report(PASTE_DIAGNOSTIC.pasteDelayFailed);
      return failureResult(
        adapterId,
        "copied-only",
        true,
        PASTE_DIAGNOSTIC.pasteDelayFailed,
      );
    }

    let injection: "confirmed" | "unverified" | "failed";
    try {
      injection = await options.adapter.injectPaste(request.lease);
    } catch {
      report(PASTE_DIAGNOSTIC.injectionFailed);
      return failureResult(
        adapterId,
        "copied-only",
        true,
        PASTE_DIAGNOSTIC.injectionFailed,
      );
    }
    if (injection === "failed") {
      report(PASTE_DIAGNOSTIC.injectionRejected);
      return failureResult(
        adapterId,
        "copied-only",
        true,
        PASTE_DIAGNOSTIC.injectionRejected,
      );
    }

    let restoreDiagnostic: string | undefined;
    if (snapshot !== undefined) {
      if (snapshot.complete === false || snapshot.content.length === 0) {
        // Nothing faithful to restore: keep the payload (manual-paste fallback)
        // rather than overwrite unrepresented formats with an empty/partial view.
        restoreDiagnostic = PASTE_DIAGNOSTIC.clipboardRestoreSkipped;
        report(restoreDiagnostic);
      } else {
        try {
          await options.sleep(RESTORE_SETTLE_MS);
          const current = staged.type === "file"
            ? { type: "file", content: (await options.clipboard.readFiles?.() ?? []).join("\n") }
            : snapshotClipboard();
          if (
            current.type === staged.type &&
            fingerprint(current.content) === stagedFingerprint
          ) {
            const restoredRepresentation = await write(
              snapshot.type,
              snapshot.content,
            );
            options.suppression.arm({
              type: snapshot.type as ClipboardType,
              fingerprint: fingerprint(restoredRepresentation),
              expiresAt: expiresAt(),
            });
          }
        } catch {
          restoreDiagnostic = PASTE_DIAGNOSTIC.clipboardRestoreFailed;
          report(restoreDiagnostic);
        }
      }
    }

    return {
      status: injection === "confirmed" ? "confirmed" : "injected-unverified",
      copied: true,
      injected: true,
      adapter: adapterId,
      ...(restoreDiagnostic ? { diagnosticCode: restoreDiagnostic } : {}),
    };
  };

  const copy = async (request: PasteCopyRequest): Promise<PasteResult> => {
    const staged = await stage(request.payload, request.source, request.adapter, false);
    if (!staged.staged) return staged.result;
    report(request.diagnosticCode);
    return failureResult(
      request.adapter,
      "copied-only",
      true,
      request.diagnosticCode,
    );
  };

  const exclusive = (
    run: () => Promise<PasteResult>,
    adapter: PasteAdapter,
  ): Promise<PasteResult> => {
    if (active) {
      return Promise.resolve(
        failureResult(adapter, "unsupported", false, PASTE_DIAGNOSTIC.busy),
      );
    }
    active = true;
    return run().finally(() => {
      active = false;
    });
  };

  return {
    paste: (request) =>
      exclusive(() => execute(request), request.lease.adapter),
    copyOnly: (request) => exclusive(() => copy(request), request.adapter),
  };
}
