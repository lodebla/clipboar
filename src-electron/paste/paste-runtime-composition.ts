import type { DesktopSurfaceSettings } from "../../src/shared/desktop-settings";
import type { SourceAppLookupCounts } from "../clipboard/source-app";
import type { HistoryPayload } from "../../src/shared/history-repository";
import { joinMultiPastePayloads } from "../../src/shared/multi-paste";
import type {
  CopyItemsRequest,
  PasteExecuteRequest,
  PasteResult,
  PasteTransactionRequest,
} from "../../src/shared/paste-contracts";
import {
  createWriteSuppression,
  type WriteSuppression,
} from "../clipboard/write-suppression";
import type { PasteTargetAdapter } from "./adapters/paste-target-adapter";
import {
  createOverlayLeaseCoordinator,
  type OverlayLeaseCoordinator,
} from "./overlay-lease-coordinator";
import { PASTE_DIAGNOSTIC } from "../../src/shared/paste-diagnostics";
import {
  createPasteTransactionService,
  type PasteClipboardPort,
} from "./paste-transaction-service";
import {
  createTargetCaptureService,
  type TargetCaptureService,
} from "./target-capture-service";

export interface PasteRuntimeWatcher {
  /** Warm bounded native capture and take the pre-start file baseline. */
  prepare?(): Promise<void>;
  start(): void;
  stop(): void;
  /** Redaction-safe status for diagnostics (no clipboard content). */
  getStatus?(): {
    running: boolean;
    paused: boolean;
    cadenceMs: number;
    lastCaptureAt?: number;
    sourceAppLookups?: SourceAppLookupCounts;
    lastErrorCode?: string;
  };
}

export interface PasteOverlayPort {
  showTooltip(): void | Promise<void>;
  showArmory(): void | Promise<void>;
  hideTooltip(): void | Promise<void>;
  hideArmory(): void | Promise<void>;
}

type PasteRuntimeSettings = Pick<
  DesktopSurfaceSettings,
  "pasteDelayMs" | "armoryRetainConfirmedItemInClipboard" | "autoPasteEnabled"
>;

export interface PasteRuntimeCompositionOptions {
  adapter: PasteTargetAdapter;
  clipboard: PasteClipboardPort;
  suppression?: WriteSuppression;
  fingerprint: (value: string) => string;
  overlays: PasteOverlayPort;
  settings: {
    getDesktopSettings(): Promise<PasteRuntimeSettings>;
  };
  /** Resolve the confirmed history item in main; throws while locked. */
  resolvePayload(itemId: string): Promise<HistoryPayload | null>;
  /** The overlay currently on screen, if any (lease hand-off source). */
  activeOverlay?: () => PasteTransactionRequest["source"] | null;
  onPasteWarmupChange?(source: PasteTransactionRequest["source"]): void;
  /** Processes owning this app's windows; never captured as paste targets. */
  excludedProcessIds?: readonly number[];
  createWatcher?: (deps: {
    suppression: WriteSuppression;
    fingerprint: (value: string) => string;
  }) => PasteRuntimeWatcher;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface PasteRuntimeComposition {
  captureService: TargetCaptureService;
  pasteController: {
    paste(request: PasteExecuteRequest): Promise<PasteResult>;
    /** Captures the current foreground without opening an overlay. */
    pasteForeground(itemId: string): Promise<PasteResult>;
    /** Explicit copy: stages the item in the clipboard, never injects. */
    copy(request: PasteExecuteRequest): Promise<PasteResult>;
    /** Bulk copy: stages the joined text of several items, never injects. */
    copyItems(request: CopyItemsRequest): Promise<PasteResult>;
    pasteItems(request: CopyItemsRequest): Promise<PasteResult>;
  };
  suppression: WriteSuppression;
  coordinator: OverlayLeaseCoordinator;
  /**
   * After the user dismisses a focused overlay without pasting, hands the
   * foreground back to that overlay's captured target so the next capture
   * finds it again. Never runs during a paste, which owns the target itself.
   */
  restoreFocus(source: PasteTransactionRequest["source"]): Promise<boolean>;
  watcher?: PasteRuntimeWatcher;
  stop(): Promise<void>;
}

export function createPasteRuntimeComposition(
  options: PasteRuntimeCompositionOptions,
): PasteRuntimeComposition {
  try {
    const warmup = options.adapter.warm?.();
    if (warmup !== undefined)
      void Promise.resolve(warmup).catch(() => undefined);
  } catch {
    // A native helper failure degrades to copy-only behavior.
  }

  const suppression =
    options.suppression ?? createWriteSuppression(options.now);
  const captureService = createTargetCaptureService({
    adapter: options.adapter,
    now: options.now,
    excludedProcessIds: options.excludedProcessIds,
  });
  const baseCoordinator = createOverlayLeaseCoordinator({
    capture: () => captureService.capture(),
    readiness: () => options.adapter.readiness?.() ?? "unavailable",
    onPasteWarmupChange: options.onPasteWarmupChange,
    show: (source) =>
      source === "tooltip"
        ? options.overlays.showTooltip()
        : options.overlays.showArmory(),
    hide: (source) =>
      source === "tooltip"
        ? options.overlays.hideTooltip()
        : options.overlays.hideArmory(),
    inheritFrom: (source) => {
      const active = options.activeOverlay?.() ?? null;
      return active !== null && active !== source ? active : null;
    },
  });
  const unsubscribeReadiness = options.adapter.onReadinessChange?.((state) =>
    baseCoordinator.updateReadiness(state),
  );
  const activeOperations = new Set<Promise<unknown>>();
  let stopped = false;
  let pasteActive = false;
  let stopPromise: Promise<void> | null = null;

  const track = <T>(operation: Promise<T>): Promise<T> => {
    let tracked!: Promise<T>;
    tracked = operation.finally(() => {
      activeOperations.delete(tracked);
    });
    activeOperations.add(tracked);
    return tracked;
  };
  const coordinator: OverlayLeaseCoordinator = {
    openTooltip(): Promise<void> {
      return stopped ? Promise.resolve() : track(baseCoordinator.openTooltip());
    },
    openArmory(): Promise<void> {
      return stopped ? Promise.resolve() : track(baseCoordinator.openArmory());
    },
    leaseFor: (source) => baseCoordinator.leaseFor(source),
    pasteWarmupFor: (source) => baseCoordinator.pasteWarmupFor(source),
    updateReadiness: (state) => baseCoordinator.updateReadiness(state),
    hideFor(source): Promise<void> {
      return stopped
        ? Promise.resolve()
        : track(baseCoordinator.hideFor(source));
    },
  };
  const sleepController = new AbortController();
  const runtimeSleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const signal = sleepController.signal;
      if (signal.aborted) {
        reject(new Error(PASTE_DIAGNOSTIC.runtimeStopped));
        return;
      }

      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
      };
      const succeed = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (reason: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(reason);
      };
      const cancel = (): void => {
        fail(new Error(PASTE_DIAGNOSTIC.runtimeStopped));
      };
      signal.addEventListener("abort", cancel, { once: true });

      if (options.sleep) {
        try {
          void options.sleep(ms).then(succeed, fail);
        } catch (error) {
          fail(error);
        }
      } else {
        timer = setTimeout(succeed, ms);
      }
    });

  const requestDelays = new WeakMap<PasteTransactionRequest, number>();
  const transaction = createPasteTransactionService({
    clipboard: options.clipboard,
    suppression,
    adapter: options.adapter,
    overlays: options.overlays,
    delayMs: (request) => requestDelays.get(request) ?? 0,
    sleep: runtimeSleep,
    fingerprint: options.fingerprint,
    now: options.now,
  });
  const watcher = options.createWatcher?.({
    suppression,
    fingerprint: options.fingerprint,
  });

  const unsupported = (
    adapter: PasteResult["adapter"],
    diagnosticCode: string,
    status: PasteResult["status"] = "unsupported",
  ): PasteResult => ({
    status,
    copied: false,
    injected: false,
    adapter,
    diagnosticCode,
  });

  /**
   * Runs one exclusive clipboard operation. The renderer names items; main
   * resolves (and decrypts) them, so a locked profile or forged content never
   * reaches the clipboard.
   */
  const runExclusive = (
    source: PasteExecuteRequest["source"],
    itemIds: readonly string[],
    body: (
      payloads: HistoryPayload[],
      settings: PasteRuntimeSettings,
    ) => Promise<PasteResult>,
  ): Promise<PasteResult> => {
    const adapterId =
      coordinator.leaseFor(source)?.adapter ?? "window-keystroke";
    if (stopped) {
      return Promise.resolve(
        unsupported(adapterId, PASTE_DIAGNOSTIC.runtimeStopped),
      );
    }
    if (pasteActive) {
      return Promise.resolve(unsupported(adapterId, PASTE_DIAGNOSTIC.busy));
    }

    pasteActive = true;
    const operation = (async (): Promise<PasteResult> => {
      try {
        let settings: PasteRuntimeSettings;
        try {
          settings = await options.settings.getDesktopSettings();
        } catch {
          return unsupported(adapterId, PASTE_DIAGNOSTIC.settingsReadFailed);
        }

        const payloads: HistoryPayload[] = [];
        for (const itemId of itemIds) {
          let payload: HistoryPayload | null;
          try {
            payload = await options.resolvePayload(itemId);
          } catch {
            return unsupported(
              adapterId,
              PASTE_DIAGNOSTIC.payloadUnavailable,
              "permission-denied",
            );
          }
          if (payload === null || payload.id !== itemId) {
            return unsupported(adapterId, PASTE_DIAGNOSTIC.payloadMissing);
          }
          payloads.push(payload);
        }
        return await body(payloads, settings);
      } finally {
        pasteActive = false;
      }
    })();
    return track(operation);
  };

  const runtime: PasteRuntimeComposition = {
    captureService,
    suppression,
    coordinator,
    watcher,
    pasteController: {
      pasteForeground(itemId): Promise<PasteResult> {
        return runExclusive("tooltip", [itemId], async ([payload], settings) => {
          const lease = await captureService.capture();
          if (lease === null || !settings.autoPasteEnabled) {
            return transaction.copyOnly({
              payload: payload!, source: "tooltip", adapter: lease?.adapter ?? "window-keystroke",
              diagnosticCode: lease === null ? PASTE_DIAGNOSTIC.targetMissing : PASTE_DIAGNOSTIC.autoPasteDisabled,
            });
          }
          const request: PasteTransactionRequest = {
            lease, payload: payload!, source: "tooltip", retainConfirmedItemInClipboard: true,
          };
          requestDelays.set(request, settings.pasteDelayMs);
          return transaction.paste(request);
        });
      },
      paste(request): Promise<PasteResult> {
        const lease = coordinator.leaseFor(request.source);
        const adapterId = lease?.adapter ?? "window-keystroke";
        return runExclusive(
          request.source,
          [request.itemId],
          async ([payload], settings) => {
            if (lease === null || settings.autoPasteEnabled === false) {
              return transaction.copyOnly({
                payload: payload!,
                source: request.source,
                adapter: adapterId,
                diagnosticCode:
                  lease === null
                    ? PASTE_DIAGNOSTIC.targetMissing
                    : PASTE_DIAGNOSTIC.autoPasteDisabled,
              });
            }

            const routedRequest: PasteTransactionRequest = {
              lease,
              payload: payload!,
              source: request.source,
              retainConfirmedItemInClipboard:
                request.source === "quick-armory"
                  ? settings.armoryRetainConfirmedItemInClipboard
                  : true,
            };
            requestDelays.set(routedRequest, settings.pasteDelayMs);
            return transaction.paste(routedRequest);
          },
        );
      },
      pasteItems(request): Promise<PasteResult> {
        const lease = coordinator.leaseFor(request.source);
        const adapterId = lease?.adapter ?? "window-keystroke";
        return runExclusive(request.source, request.itemIds, async (payloads, settings) => {
          const content = joinMultiPastePayloads(payloads, request.separator);
          if (!content) return unsupported(adapterId, PASTE_DIAGNOSTIC.payloadMissing);
          const payload: HistoryPayload = { id: payloads[0]!.id, type: "text", content };
          if (!lease || !settings.autoPasteEnabled) {
            return transaction.copyOnly({ payload, source: request.source, adapter: adapterId,
              diagnosticCode: !lease ? PASTE_DIAGNOSTIC.targetMissing : PASTE_DIAGNOSTIC.autoPasteDisabled });
          }
          const routedRequest: PasteTransactionRequest = {
            lease, payload, source: request.source,
            retainConfirmedItemInClipboard: request.source === "quick-armory" ? settings.armoryRetainConfirmedItemInClipboard : true,
          };
          requestDelays.set(routedRequest, settings.pasteDelayMs);
          return transaction.paste(routedRequest);
        });
      },
      copy(request): Promise<PasteResult> {
        const adapterId =
          coordinator.leaseFor(request.source)?.adapter ?? "window-keystroke";
        return runExclusive(request.source, [request.itemId], ([payload]) =>
          transaction.copyOnly({
            payload: payload!,
            source: request.source,
            adapter: adapterId,
            diagnosticCode: PASTE_DIAGNOSTIC.copyRequested,
          }),
        );
      },
      copyItems(request): Promise<PasteResult> {
        const adapterId =
          coordinator.leaseFor(request.source)?.adapter ?? "window-keystroke";
        return runExclusive(request.source, request.itemIds, (payloads) => {
          const text = joinMultiPastePayloads(payloads, request.separator);
          if (!text) {
            return Promise.resolve(
              unsupported(adapterId, PASTE_DIAGNOSTIC.payloadMissing),
            );
          }
          return transaction.copyOnly({
            payload: { id: payloads[0]!.id, type: "text", content: text },
            source: request.source,
            adapter: adapterId,
            diagnosticCode: PASTE_DIAGNOSTIC.copyRequested,
          });
        });
      },
    },
    restoreFocus(source): Promise<boolean> {
      const lease = coordinator.leaseFor(source);
      if (stopped || pasteActive || lease === null) return Promise.resolve(false);
      return track(
        (async () => {
          try {
            return await options.adapter.reactivate(lease);
          } catch {
            return false;
          }
        })(),
      );
    },
    stop(): Promise<void> {
      stopped = true;
      unsubscribeReadiness?.();
      sleepController.abort();
      if (stopPromise === null) {
        let disposeAdapter: Promise<void>;
        try {
          disposeAdapter = Promise.resolve(options.adapter.dispose?.()).then(
            () => undefined,
            () => undefined,
          );
        } catch {
          disposeAdapter = Promise.resolve();
        }
        stopPromise = (async () => {
          await disposeAdapter;
          while (activeOperations.size > 0) {
            await Promise.allSettled([...activeOperations]);
          }
        })();
      }
      return stopPromise;
    },
  };
  return runtime;
}
