import type {
  DesktopSurfaceSettings,
  SharedSettings,
} from "../shared/desktop-settings";
import type { HistoryMutation } from "../shared/history-repository";
import type { ClipboardItem } from "../shared/types";
import type {
  HistoryPage,
  HistoryPayloadResponse,
  HistoryQuery,
  HistoryThumbnailResponse,
} from "../shared/history-query";
import type {
  CopyItemsRequest,
  PasteExecuteRequest,
  PasteResult,
} from "../shared/paste-contracts";
import type { QuickArmorySession, QuickSlotView } from "../shared/quick-armory";
import type { LinkPreview } from "../shared/link-preview";
import type { QuickSlotNumber } from "../shared/quick-slots";
import type {
  QuickSlotMutationResult,
  SurfaceSyncStatus,
} from "../shared/surface-client";
import type { OverlayState, OverlaySurface } from "../shared/desktop-overlay";
import type { DesktopPairingState } from "../shared/pairing-contracts";
import type { CryptoActionError } from "../shared/passphrase-policy";

/**
 * Renderer contract for the Electron desktop bridge. Renderers only
 * ever see `window.clipboardDesktop` — no ipcRenderer, no filesystem, no
 * process, and no generic invoke escape hatch. Requests and responses are
 * validated on both sides of the bridge; invalid payloads reject with the
 * typed INVALID_IPC_PAYLOAD error.
 */

export interface CryptoStatusSnapshot {
  mode: "plain" | "encrypted";
  locked: boolean;
  keyVersion: number;
}

export type UnlockOutcome =
  | { success: true; mode: "plain" | "encrypted"; keyVersion: number }
  | { success: false; error: string };

export interface DesktopHistoryInvalidation {
  type: "history-invalidated";
  revision: number;
}

export interface DesktopQuickArmoryInvalidation {
  type: "quick-armory-invalidated";
}

export interface DesktopSettingsInvalidation {
  type: "settings-invalidated";
  namespace: "shared" | "surface";
}

export interface DesktopLockStateInvalidation {
  type: "lock-state-changed";
  locked: boolean;
}

export interface DesktopSyncStatusInvalidation {
  type: "sync-status-changed";
  status: SurfaceSyncStatus;
}

export interface DesktopOverlayStateEvent {
  type: "overlay-state-changed";
  state: OverlayState;
}
export interface DesktopPairingInvalidation {
  type: "pairing-changed";
}


export interface DesktopOnboardingState {
  /** Phase B of first run is pending (profile created by first-run setup, not yet completed). */
  active: boolean;
  completedAt: number | null;
  browserPairing: "pending" | "paired" | "postponed";
  profileMode: "plain" | "encrypted";
  launchAtLogin: boolean;
  shortcuts: { toggleTooltip: string; toggleArmory: string; pauseWatcher: string };
  shortcutConflicts: string[];
  directPaste: boolean;
}

export interface ClipboardDesktopApi {
  readonly imageDragSupported: boolean;
  queryHistory(query: HistoryQuery): Promise<HistoryPage>;
  getPayload(id: string): Promise<HistoryPayloadResponse>;
  getThumbnail(id: string): Promise<HistoryThumbnailResponse>;
  /** Tooltip-only native drag; original bytes and temporary paths stay in main. */
  startImageDrag(id: string): Promise<void>;
  deleteItems(ids: string[]): Promise<HistoryMutation>;
  restoreDelete(undoToken: string): Promise<HistoryMutation>;
  setPinned(id: string, isPinned: boolean): Promise<HistoryMutation>;
  updateLanguage(id: string, language: string): Promise<HistoryMutation>;
  setOcrText(id: string, text: string): Promise<HistoryMutation>;
  /** Replaces a clip's content (new content id, same metadata); Undo via `restoreDelete`. */
  replaceItemContent(id: string, content: string): Promise<HistoryMutation>;
  addDerivedImage(dataUrl: string): Promise<HistoryMutation>;
  /** Assigns (lowercased) or clears (`null`) a clip's unique snippet tag. */
  setSnippetTag(id: string, tag: string | null): Promise<HistoryMutation>;
  getItemBySnippetTag(tag: string): Promise<ClipboardItem | null>;
  /** PNG data URL of a history-referenced source app's icon; `null` when unavailable. */
  getAppIcon(executable: string): Promise<string | null>;
  getFileAvailability(id: string): Promise<boolean>;
  getQuickSlots(): Promise<QuickSlotView[]>;
  assignQuickSlot(
    slot: QuickSlotNumber,
    itemId: string,
    replace: boolean,
  ): Promise<QuickSlotMutationResult>;
  removeQuickSlot(slot: QuickSlotNumber): Promise<QuickSlotMutationResult>;
  /** Summary-only Quick Armory session; payloads resolve in main on confirm. */
  getArmorySession(): Promise<QuickArmorySession>;
  /** Preview of a link clip; `null` when previews are off or unavailable. */
  getLinkPreview(itemId: string): Promise<LinkPreview | null>;
  getSharedSettings(): Promise<SharedSettings>;
  updateSharedSettings(patch: Partial<SharedSettings>): Promise<SharedSettings>;
  getDesktopSettings(): Promise<DesktopSurfaceSettings>;
  updateDesktopSettings(patch: Partial<DesktopSurfaceSettings>): Promise<DesktopSurfaceSettings>;
  /** Settings-only native executable picker; cancellation returns null. */
  pickIgnoredAppExecutable(): Promise<string | null>;
  /** Settings-only icon lookup restricted to persisted ignored executables. */
  getIgnoredAppIcon(executable: string): Promise<string | null>;
  paste(request: PasteExecuteRequest): Promise<PasteResult>;
  /** Copies the item through main (suppressed from capture); never injects. */
  copyItem(request: PasteExecuteRequest): Promise<PasteResult>;
  /** Copies the joined text of several items through main; never injects. */
  copyItems(request: CopyItemsRequest): Promise<PasteResult>;
  /** Pastes ordered joined payloads through the existing main transaction. */
  pasteItems(request: CopyItemsRequest): Promise<PasteResult>;
  /** Opens an http(s) link item in the default browser. */
  openLink(itemId: string): Promise<{ success: boolean; error?: string }>;
  hideTooltip(): Promise<void>;
  setPreviewOpen(open: boolean): Promise<void>;
  hideArmory(): Promise<void>;
  getOverlayState(surface: OverlaySurface): Promise<OverlayState>;
  openSettings(): Promise<void>;
  getCryptoStatus(): Promise<CryptoStatusSnapshot>;
  unlockWithPassphrase(passphrase: string): Promise<UnlockOutcome>;
  lock(): Promise<void>;
  unlockWithRecoveryKey(recoveryKey: string): Promise<UnlockOutcome>;
  rotatePassphrase(
    currentPassphrase: string,
    nextPassphrase: string,
  ): Promise<{ success: boolean; error?: CryptoActionError }>;
  prepareEncryption(): Promise<string>;
  enableEncryption(
    passphrase: string,
    recoveryConfirmation: string,
  ): Promise<{ success: boolean; error?: CryptoActionError }>;
  resetPassphrase(
    recoveryKey: string,
    nextPassphrase: string,
  ): Promise<{ success: boolean; error?: CryptoActionError }>;
  /** Restores shared and desktop settings to their defaults. */
  resetSettings(): Promise<void>;
  /** Deletes every clip; the returned mutation carries an Undo token. */
  clearHistory(): Promise<HistoryMutation>;
  /** User-initiated plaintext JSON export of the history. */
  exportHistory(): Promise<string>;
  importHistory(json: string): Promise<{ imported: number; skipped: number }>;
  /** Redacted runtime diagnostics (watcher, paste, crypto, sync, shortcuts). */
  getDiagnostics(): Promise<Record<string, unknown>>;
  exportDiagnostics(): Promise<string>;
  getSyncStatus(): Promise<SurfaceSyncStatus>;
  getPairingState(): Promise<DesktopPairingState>;
  startPairing(): Promise<{ code: string; expiresAt: number }>;
  cancelPairing(): Promise<void>;
  approvePairing(pairingId: string): Promise<DesktopPairingState>;
  rejectPairing(pairingId: string): Promise<DesktopPairingState>;
  revokePairing(pairingId: string): Promise<DesktopPairingState>;
  generateRecoveryKey(): Promise<string>;
  createProfile(
    choice:
      | { mode: "plain" }
      | { mode: "encrypted"; passphrase: string; recoveryConfirmation: string },
  ): Promise<{ success: boolean; error?: string }>;
  getOnboardingState(): Promise<DesktopOnboardingState>;
  completeOnboarding(browserPairing: "paired" | "postponed"): Promise<void>;
  onHistoryInvalidated(
    listener: (event: DesktopHistoryInvalidation) => void,
  ): () => void;
  onQuickArmoryInvalidated(
    listener: (event: DesktopQuickArmoryInvalidation) => void,
  ): () => void;
  onSettingsInvalidated(
    listener: (event: DesktopSettingsInvalidation) => void,
  ): () => void;
  onLockStateChanged(
    listener: (event: DesktopLockStateInvalidation) => void,
  ): () => void;
  onSyncStatusChanged(
    listener: (event: DesktopSyncStatusInvalidation) => void,
  ): () => void;
  onOverlayStateChanged(
    listener: (event: DesktopOverlayStateEvent) => void,
  ): () => void;
  onPairingChanged(listener: (event: DesktopPairingInvalidation) => void): () => void;
}

declare global {
  interface Window {
    clipboardDesktop: ClipboardDesktopApi;
  }
}
