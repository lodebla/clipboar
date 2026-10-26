import type { PasteTargetLease } from "../../src/shared/paste-contracts";
import type {
  PasteAdapterReadiness,
  PasteInjectionResult,
  PasteTargetAdapter,
} from "../paste/adapters/paste-target-adapter";

/**
 * Deterministic target adapter for the Electron E2E harness only
 * (`CLIPBOARD_DESKTOP_E2E=1`). It stands in for the Windows foreground window
 * so overlay, lease, and paste-transaction behavior can be exercised on
 * Linux/WSL CI: capture returns a synthetic Notepad lease, and each injection
 * records what the system clipboard held at that moment.
 */
export interface E2ETargetAdapter extends PasteTargetAdapter {
  readonly injections: Array<{ windowId: string; clipboardText: string }>;
  /** Windows brought back to the foreground (paste or overlay dismissal). */
  readonly reactivations: string[];
  /** Next capture returns no target (copy-only degradation). */
  setTargetAvailable(available: boolean): void;
  setReadiness(state: PasteAdapterReadiness): void;
  /** Next injection result. */
  setInjectionResult(result: PasteInjectionResult): void;
}

export function createE2ETargetAdapter(
  readClipboardText: () => string,
  /** True while one of this app's windows owns the foreground. */
  isAppFocused: () => boolean = () => false,
): E2ETargetAdapter {
  let available = true;
  let injectionResult: PasteInjectionResult = "confirmed";
  let readiness: PasteAdapterReadiness = "ready";
  const listeners = new Set<(state: PasteAdapterReadiness) => void>();
  const injections: Array<{ windowId: string; clipboardText: string }> = [];
  const reactivations: string[] = [];
  return {
    injections,
    reactivations,
    readiness: () => readiness,
    onReadinessChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setReadiness(state) {
      if (readiness === state) return;
      readiness = state;
      for (const listener of listeners) listener(state);
    },
    setTargetAvailable(value) {
      available = value;
    },
    setInjectionResult(value) {
      injectionResult = value;
    },
    async capture(): Promise<PasteTargetLease | null> {
      if (!available || readiness !== "ready") return null;
      // Like Windows: when our own overlay is foreground, the foreground
      // process is Electron's, which the capture service excludes.
      const processId = isAppFocused() ? process.pid : 424242;
      return {
        id: "e2e-capture",
        generation: 0,
        capturedAt: 0,
        platform: "win32",
        windowId: "0xE2E",
        processId,
        executableName: "notepad.exe",
        displayId: "e2e-display",
        adapter: "window-keystroke",
      };
    },
    isValid: async () => true,
    async reactivate(lease): Promise<boolean> {
      reactivations.push(lease.windowId);
      return true;
    },
    async injectPaste(lease): Promise<PasteInjectionResult> {
      injections.push({
        windowId: lease.windowId,
        clipboardText: readClipboardText(),
      });
      return injectionResult;
    },
  };
}
