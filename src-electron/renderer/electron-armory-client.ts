import type { QuickArmorySession } from "../../src/shared/quick-armory";
import type { PasteResult } from "../../src/shared/paste-contracts";
import type { OverlayState } from "../../src/shared/desktop-overlay";
import type { ClipboardDesktopApi } from "../../src/types/desktop-bridge";
import type { SurfaceSyncStatus } from "../../src/shared/surface-client";
import type { SharedSettings } from "../../src/shared/desktop-settings";
import type { LinkPreview } from "../../src/shared/link-preview";

/**
 * Desktop Quick Armory port over `window.clipboardDesktop`. The HUD reads a
 * summary-only session; confirmation names the item and Electron main pastes
 * it into the captured target (honouring
 * `armoryRetainConfirmedItemInClipboard`). Navigation never reaches this
 * client, so moving the centred card can never touch the clipboard.
 */
export interface ElectronArmoryClient {
  getSession(): Promise<QuickArmorySession>;
  getSharedSettings(): Promise<SharedSettings>;
  getLinkPreview(itemId: string): Promise<LinkPreview | null>;
  confirm(itemId: string): Promise<PasteResult>;
  close(): Promise<void>;
  /** Session inputs changed (history, slots, shared settings). */
  onSessionChanged(listener: () => void): () => void;
  /** The profile was locked (`true`) or unlocked (`false`). */
  onLockChanged(listener: (locked: boolean) => void): () => void;
  /** Current Armory overlay state (visibility and captured target). */
  getOverlayState(): Promise<OverlayState>;
  /** Armory overlay state changes (shown/hidden, captured target). */
  onOverlayState(listener: (state: OverlayState) => void): () => void;
  getThumbnail?(id: string): Promise<string | null>;
  getAppIcon?(executable: string): Promise<string | null>;
  getFileAvailability?(id: string): Promise<boolean>;
  getSyncStatus?(): Promise<SurfaceSyncStatus>;
  onSyncStatusChanged?(listener: (status: SurfaceSyncStatus) => void): () => void;
}

export function createElectronArmoryClient(
  desktop: ClipboardDesktopApi,
): ElectronArmoryClient {
  const pendingThumbnails = new Map<string, Promise<string | null>>();
  const sessionLinkPreviews = new Map<string, Promise<LinkPreview | null>>();
  const clearSessionPreviews = () => sessionLinkPreviews.clear();
  return {
    getSession: () => desktop.getArmorySession(),
    getAppIcon: (executable) => desktop.getAppIcon(executable),
    getSharedSettings: () => desktop.getSharedSettings(),
    getFileAvailability: (id) => desktop.getFileAvailability(id),
    getLinkPreview(itemId) {
      const pending = sessionLinkPreviews.get(itemId);
      if (pending) return pending;
      const request = desktop.getLinkPreview(itemId).catch(() => null);
      sessionLinkPreviews.set(itemId, request);
      return request;
    },
    getThumbnail(id) {
      const pending = pendingThumbnails.get(id);
      if (pending) return pending;
      const request = (async () => {
        try {
          const result = await desktop.getThumbnail(id);
          return result.thumbnail?.dataUrl ?? null;
        } finally {
          pendingThumbnails.delete(id);
        }
      })();
      pendingThumbnails.set(id, request);
      return request;
    },
    getSyncStatus: () => desktop.getSyncStatus(),
    onSyncStatusChanged: (listener) =>
      desktop.onSyncStatusChanged((event) => listener(event.status)),
    confirm: (itemId) => desktop.paste({ itemId, source: "quick-armory" }),
    close: async () => {
      clearSessionPreviews();
      await desktop.hideArmory();
    },
    onSessionChanged(listener) {
      const onChanged = () => {
        clearSessionPreviews();
        listener();
      };
      const unsubscribers = [
        desktop.onHistoryInvalidated(onChanged),
        desktop.onQuickArmoryInvalidated(onChanged),
        desktop.onSettingsInvalidated((event) => {
          if (event.namespace === "shared") onChanged();
        }),
      ];
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        for (const unsubscribe of unsubscribers) unsubscribe();
      };
    },
    onLockChanged(listener) {
      return desktop.onLockStateChanged((event) => listener(event.locked));
    },
    getOverlayState: () => desktop.getOverlayState("quick-armory"),
    onOverlayState(listener) {
      let wasVisible = false;
      return desktop.onOverlayStateChanged(({ state }) => {
        if (state.surface !== "quick-armory") return;
        if (state.visible !== wasVisible) {
          wasVisible = state.visible;
          clearSessionPreviews();
        }
        listener(state);
      });
    },
  };
}
