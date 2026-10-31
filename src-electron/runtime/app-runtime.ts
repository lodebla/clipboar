import { QUICK_PASTE_SHORTCUT_ACTIONS, resolveQuickPasteItem } from "../../src/shared/quick-paste";
import { promises as dns } from "node:dns";
import { createDesktopThumbnailGenerator } from "../clipboard/thumbnail-generator";
import { createImageDragService, type ImageDragService } from "../drag/image-drag-service";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  globalShortcut,
  Menu,
  nativeImage,
  screen,
  safeStorage,
  session,
  shell,
  Tray,
  type BrowserWindowConstructorOptions,
  type NativeImage,
} from "electron";
import { createDesktopLinkPreviewService } from "../link-preview/link-preview-service";
import { createAppIconService, getFileIconWithWindowsPathFallback } from "../app-icons/app-icon-service";
import type { DesktopIpcChannel, DesktopIpcEvent } from "../../src/desktop-bridge/channels";
import { DESKTOP_IPC_CHANNELS, DESKTOP_IPC_EVENTS } from "../../src/desktop-bridge/channels";
import {
  registerDesktopIpcHandlers,
  type DesktopCryptoController,
  type DesktopOverlayController,
  type DesktopHistoryController,
  type DesktopIpcControllers,
  type DesktopIpcRegistration,
  type DesktopPasteController,
  type DesktopSettingsController,
  type DesktopShellController,
  type DesktopSyncController,
} from "../ipc/register-handlers";
import {
  MAX_APP_ICON_DATA_URL_CHARS,
  MAX_HISTORY_TRANSFER_CHARS,
  parseHistoryInvalidatedEvent,
  parseLockStateChangedEvent,
  parseQuickArmoryInvalidatedEvent,
  parseOverlayStateChangedEvent,
  parseSettingsInvalidatedEvent,
  parseSyncStatusChangedEvent,
  parsePairingChangedEvent,
} from "../../src/desktop-bridge/validation";
import {
  createTooltipWindowController,
  DEFAULT_TOOLTIP_SIZE,
  MIN_TOOLTIP_SIZE,
  type OverlayDisplay,
  type TooltipWindowController,
} from "../windows/tooltip-window";
import { createOverlayToggle } from "../windows/overlay-toggle";
import {
  createSettingsWindowController,
  type SettingsWindowController,
} from "../windows/settings-window";
import {
  createTrayController,
  type TrayController,
  type TrayMenuItem,
  type TrayState,
} from "../tray/tray-controller";
import {
  createDiagnosticsService,
  type DiagnosticsService,
} from "../diagnostics/diagnostics-service";
import { APP_VERSION } from "../../src/shared/version";
import {
  ARMORY_WINDOW_SIZES,
  createArmoryWindowController,
  type ArmoryWindowController,
} from "../windows/armory-window";
import {
  summarizeLeaseTarget,
  type OverlayState,
  type OverlaySurface,
} from "../../src/shared/desktop-overlay";
import type {
  PasteResult,
  PasteTargetLease,
} from "../../src/shared/paste-contracts";
import {
  ProfileCryptoError,
  ProfileCryptoService,
  type UnlockResult,
} from "../crypto/profile-crypto";
import {
  createWindowsKeyStore,
  type WindowsKeyStore,
} from "../crypto/windows-key-store";
import { createClipboardWatcher } from "../clipboard/clipboard-watcher";
import { createWindowsClipboardReader } from "../clipboard/windows-clipboard-reader";
import { areFilesAvailable, writeWindowsFileList } from "../clipboard/file-clipboard";
import { createOcrQueue, type OcrQueue } from "../../src/shared/ocr-queue";
import { createDesktopOcrRecognizer } from "../ocr/recognizer";
import { createKeyedFingerprint } from "../clipboard/clipboard-capture";
import {
  createWriteSuppression,
  type WriteSuppression,
} from "../clipboard/write-suppression";
import {
  COPY_ONLY_TARGET_ADAPTER,
  type PasteTargetAdapter,
} from "../paste/adapters/paste-target-adapter";
import { createWindowsKeystrokeAdapter } from "../paste/adapters/windows-keystroke-adapter";
import {
  createPasteRuntimeComposition,
  type PasteRuntimeComposition,
  type PasteRuntimeWatcher,
} from "../paste/paste-runtime-composition";
import type {
  ClipboardSnapshot,
  PasteClipboardPort,
} from "../paste/paste-transaction-service";
import { writeAtomicJson } from "../repository/atomic-file";
import { clipIdFor, PLAIN_CLIP_ID_KEY } from "../../src/shared/clip-identity";
import {
  createSecretProtector,
  nativeHostConfigDir,
} from "../sync/desktop-endpoint";
import {
  generateRecoveryKey,
  sameRecoveryKey,
  readOnboardingState,
  writeOnboardingState,
} from "../install/first-run";
import {
  migrateLegacyHistory,
  type MigrationOutcome,
} from "../install/profile-migration";
import {
  createDesktopSyncService,
  type DesktopSyncService,
} from "../sync/desktop-sync-service";
import {
  createPairingService,
  type PairingService,
} from "../crypto/pairing-service";
import {
  FileDesktopHistoryRepository,
  loadCryptoProfileMetadataFromManifest,
} from "../repository/desktop-history-repository";
import type {
  DesktopCommit,
  DesktopHistoryCommand,
  DesktopHistoryRepository,
} from "../repository/types";
import {
  createDefaultDesktopSettings,
  normalizeDesktopSettings,
  normalizeIgnoredApps,
  splitUserSettings,
} from "../../src/shared/desktop-settings";
import {
  createDefaultUserSettings,
  hasValidClipFeatureFields,
  isClipboardType,
} from "../../src/shared/data-contracts";
import type { ClipboardItem, ClipboardType, FileEntry } from "../../src/shared/types";
import {
  createGlobalShortcutManager,
  type GlobalShortcutManager,
  type ShortcutApplyResult,
  type ShortcutConflict,
} from "../global-shortcuts";
import type {
  DesktopSurfaceSettings,
  SharedSettings,
} from "../../src/shared/desktop-settings";
import type {
  HistoryCatalogSnapshot,
  HistoryMutation,
} from "../../src/shared/history-repository";
import type {
  HistoryPayloadResponse,
  HistoryThumbnailResponse,
} from "../../src/shared/history-query";
import {
  buildQuickArmorySession,
  type QuickSlotView,
} from "../../src/shared/quick-armory";
import type { QuickSlot } from "../../src/shared/quick-slots";
import type {
  QuickSlotMutationResult,
  SurfaceSyncStatus,
} from "../../src/shared/surface-client";
import type {
  CryptoProfileMetadata,
  HybridLogicalClock,
  RevisionVector,
  SyncEnvelope,
  SyncOperation,
} from "../../src/shared/sync-contracts";
import { passphraseIssue } from "../../src/shared/passphrase-policy";
import type { CryptoActionError } from "../../src/shared/passphrase-policy";
import { recoverEncryptionMigration } from "../repository/encryption-migration";
import { MailboxBusyError } from "../sync/mailbox";

/**
 * Desktop runtime composition root.
 *
 * Owns the desktop repository (the only writer) and composes every dependent
 * service behind the typed IPC bridge:
 *
 *   repository → crypto/settings → query/mutation → paste → IPC → overlays →
 *   tray → watcher → shortcuts → sync
 *
 * The repository is the stack's first lifecycle component, so startup runs
 * that order exactly and one reverse-order shutdown loop awaits the
 * repository close/flush last. The main process never imports UI hooks,
 * renderer stores, or browser globals.
 */

const ACTOR_ID = "desktop-app";
const DEFAULT_PROFILE_ID = "desktop";
const REPOSITORY_SEGMENT = "profile";
const SETTINGS_SEGMENT = "settings";
const DESKTOP_SETTINGS_FILE = "desktop.json";
const SHARED_SETTINGS_TARGET_ID = "shared-settings";

/**
 * The repository contract the runtime adapters consume. The two read-only
 * accessors expose repository-owned shared settings and Quick Slots through
 * the repository itself so no second store or writer exists.
 */
export type DesktopRepositoryAccess = DesktopHistoryRepository & {
  getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  getSharedSettings(): Promise<SharedSettings>;
  getQuickSlots(): Promise<QuickSlot[]>;
};

export interface RuntimeComponent {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}

export type RuntimeComponentFactory = () =>
  RuntimeComponent | Promise<RuntimeComponent>;

export interface AppRuntimePastePorts {
  adapter: PasteTargetAdapter;
  suppression: WriteSuppression;
  fingerprint: (value: string) => string;
  createWatcher(deps: {
    suppression: WriteSuppression;
    fingerprint: (value: string) => string;
  }): PasteRuntimeWatcher;
}

export interface AppRuntimeOverrides {
  repository?: () =>
    DesktopHistoryRepository | Promise<DesktopHistoryRepository>;
  cryptoSettings?: RuntimeComponentFactory;
  queryMutation?: RuntimeComponentFactory;
  paste?: RuntimeComponentFactory;
  ipc?: RuntimeComponentFactory;
  overlays?: RuntimeComponentFactory;
  tray?: RuntimeComponentFactory;
  watcher?: RuntimeComponentFactory;
  shortcuts?: RuntimeComponentFactory;
  sync?: RuntimeComponentFactory;
  pasteRuntime?: AppRuntimePastePorts;
  /** Replaces the platform target adapter (tests and E2E harness only). */
  targetAdapter?: PasteTargetAdapter;
  /** Replaces the DPAPI key store (tests and E2E harness only). */
  keyStore?: WindowsKeyStore;
}

export interface AppRuntime {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Opens (or focuses) the Settings window: tray-first second-instance entry. */
  openSettings(): void;
  /** Capture the target, then show the Tooltip (shortcut/tray entry point). */
  openTooltip(): Promise<void>;
  /** Capture the target, then show Quick Armory (shortcut/tray entry point). */
  openArmory(): Promise<void>;
  /** Executes the same stable toggle used by global shortcut callbacks. */
  toggleOverlay(surface: OverlaySurface): Promise<void>;
  /** Menu currently installed on the tray (read by the Electron E2E harness). */
  trayMenu(): TrayMenuItem[];
  /**
   * Imports the pre-desktop app's history once (installed builds); while an
   * encrypted profile is locked it waits for the next successful unlock.
   */
  migrateLegacyHistory(
    homeDir: string,
  ): Promise<MigrationOutcome | { status: "locked" }>;
  /** Records an allowlisted diagnostics event (e.g. native host registration). */
  recordDiagnostic(event: Record<string, unknown>): void;
  isRunning(): boolean;
}

const EVENT_VALIDATORS: Record<string, (payload: unknown) => unknown> = {
  [DESKTOP_IPC_EVENTS.historyInvalidated]: parseHistoryInvalidatedEvent,
  [DESKTOP_IPC_EVENTS.quickArmoryInvalidated]: parseQuickArmoryInvalidatedEvent,
  [DESKTOP_IPC_EVENTS.settingsInvalidated]: parseSettingsInvalidatedEvent,
  [DESKTOP_IPC_EVENTS.lockStateChanged]: parseLockStateChangedEvent,
  [DESKTOP_IPC_EVENTS.syncStatusChanged]: parseSyncStatusChangedEvent,
  [DESKTOP_IPC_EVENTS.overlayStateChanged]: parseOverlayStateChangedEvent,
  [DESKTOP_IPC_EVENTS.pairingChanged]: parsePairingChangedEvent,
};

/**
 * Broadcasts one validated invalidation to every live renderer. The payload is
 * validated with the same rules the preload applies on delivery, so an invalid
 * event is dropped at the source instead of failing closed in a renderer.
 */
function broadcast(event: DesktopIpcEvent, payload: unknown): void {
  const validator = EVENT_VALIDATORS[event];
  if (!validator) return;
  const validated = validator(payload);
  if (validated === null) return;
  BrowserWindow.getAllWindows().forEach((window) => {
    if (isDestroyed(window)) return;
    window.webContents.send(event, validated);
  });
}

function isDestroyed(window: BrowserWindow | undefined): window is undefined {
  if (!window) return true;
  return typeof window.isDestroyed === "function"
    ? window.isDestroyed()
    : false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireRepository(services: RuntimeServices): DesktopRepositoryAccess {
  if (!services.repository) {
    throw new Error("Desktop repository is not available");
  }
  return services.repository;
}

function nextLocalClock(revisionVector: RevisionVector): HybridLogicalClock {
  const observed = Object.values(revisionVector);
  const maximumObservedWallTime = observed.reduce(
    (maximum, clock) => Math.max(maximum, clock.wallTime),
    -1,
  );
  const wallTime = Math.max(Date.now(), maximumObservedWallTime);
  const counter =
    wallTime > maximumObservedWallTime
      ? 0
      : observed.reduce(
          (maximum, clock) =>
            clock.wallTime === wallTime
              ? Math.max(maximum, clock.counter)
              : maximum,
          -1,
        ) + 1;
  return { wallTime, counter, actorId: ACTOR_ID };
}

/**
 * Names captured/imported clips by content (Sync Conflict Rule 3), so the
 * same content captured on a browser gets the same id here.
 */
async function identifyAddedItems(
  services: RuntimeServices,
  commands: readonly DesktopHistoryCommand[],
): Promise<DesktopHistoryCommand[]> {
  if (!commands.some((command) => command.type === "add")) return [...commands];
  const crypto = services.crypto?.mode === "encrypted" ? services.crypto : null;
  const key = crypto ? await crypto.clipIdKey() : PLAIN_CLIP_ID_KEY;
  try {
    return await Promise.all(
      commands.map(async (command) =>
        command.type === "add"
          ? {
              ...command,
              item: {
                ...command.item,
                id: await clipIdFor(
                  key,
                  command.item.type,
                  command.item.content,
                ),
              },
            }
          : command,
      ),
    );
  } finally {
    if (crypto) key.fill(0);
  }
}

function announceHistoryMutation(
  services: RuntimeServices,
  commit: DesktopCommit,
  slotsChanged: boolean,
): void {
  // Connected browsers receive the commit's operations live.
  services.syncService?.publishOperations(commit.operations);
  broadcast(DESKTOP_IPC_EVENTS.historyInvalidated, {
    type: "history-invalidated",
    revision: commit.revision,
  });
  if (slotsChanged) {
    broadcast(DESKTOP_IPC_EVENTS.quickArmoryInvalidated, {
      type: "quick-armory-invalidated",
    });
  }
}

async function buildQuickSlotViews(
  repository: DesktopRepositoryAccess,
): Promise<QuickSlotView[]> {
  const [slots, snapshot] = await Promise.all([
    repository.getQuickSlots(),
    repository.getCatalogSnapshot(),
  ]);
  const entriesById = new Map(
    snapshot.entries.map((entry) => [entry.id, entry] as const),
  );
  return slots
    .filter((slot) => entriesById.has(slot.itemId))
    .map(({ slot, itemId }) => {
      const entry = entriesById.get(itemId)!;
      return {
        slot,
        item: {
          id: entry.id,
          timestamp: entry.timestamp,
          type: entry.type,
          preview: entry.preview,
          isPinned: entry.isPinned,
          slot,
        },
      };
    })
    .sort((left, right) => left.slot - right.slot);
}

function quickSlotsChanged(before: QuickSlot[], after: QuickSlot[]): boolean {
  if (before.length !== after.length) return true;
  const afterBySlot = new Map(after.map(({ slot, itemId }) => [slot, itemId]));
  return before.some(({ slot, itemId }) => afterBySlot.get(slot) !== itemId);
}

const HISTORY_EXPORT_FORMAT = "clipboard-manager-history";

interface HistoryExportItem {
  type: ClipboardType;
  content: string;
  timestamp: number;
  isPinned: boolean;
  source: "extension" | "desktop";
  language?: string;
  ocrText?: string;
  files?: ClipboardItem["files"];
  sourceApp?: ClipboardItem["sourceApp"];
  snippetTag?: string;
  positionId?: string;
}

/** Optional clip-feature fields an export carries; each is validated by the shared contract. */
const HISTORY_EXPORT_FEATURE_FIELDS = [
  "ocrText",
  "files",
  "sourceApp",
  "snippetTag",
  "positionId",
] as const;

/**
 * Parses an exported history document; each entry is a clip ready to add
 * (without ID) or `null` when invalid. Returns `null` for a foreign document.
 */
export function parseHistoryExport(
  json: string,
): Array<Omit<ClipboardItem, "id"> | null> | null {
  let document: unknown;
  try {
    document = JSON.parse(json);
  } catch {
    return null;
  }
  if (
    typeof document !== "object" ||
    document === null ||
    Reflect.get(document, "format") !== HISTORY_EXPORT_FORMAT ||
    !Array.isArray(Reflect.get(document, "items"))
  ) {
    return null;
  }
  return (Reflect.get(document, "items") as unknown[]).map((raw) => {
    if (typeof raw !== "object" || raw === null) return null;
    const type = Reflect.get(raw, "type");
    const content = Reflect.get(raw, "content");
    const timestamp = Reflect.get(raw, "timestamp");
    const language = Reflect.get(raw, "language");
    if (!isClipboardType(type)) return null;
    if (typeof content !== "string" || content.length === 0) return null;
    if (typeof timestamp !== "number" || !Number.isFinite(timestamp))
      return null;
    const features: Partial<Pick<ClipboardItem, (typeof HISTORY_EXPORT_FEATURE_FIELDS)[number]>> = {};
    for (const field of HISTORY_EXPORT_FEATURE_FIELDS) {
      const value: unknown = Reflect.get(raw, field);
      if (value !== undefined) Reflect.set(features, field, value);
    }
    // A clip whose OCR text, file references, source app or tag break the
    // shared contract is skipped whole, never imported with fields dropped.
    if (!hasValidClipFeatureFields({ type, content, ...features })) return null;
    return {
      type,
      content,
      timestamp,
      isPinned: Reflect.get(raw, "isPinned") === true,
      source:
        Reflect.get(raw, "source") === "extension" ? "extension" : "desktop",
      ...(typeof language === "string" && language ? { language } : {}),
      ...features,
    };
  });
}

async function pairedBrowsers(services: RuntimeServices): Promise<number> {
  return (await services.ensurePairing().state()).paired.length;
}

/**
 * Imports clips through the capture path (content ids, one transaction each,
 * so deduplication and retention apply) and returns how many committed.
 * Shared by Settings import and the legacy history migration.
 */
async function importClips(
  services: RuntimeServices,
  items: ReadonlyArray<Omit<ClipboardItem, "id">>,
): Promise<number> {
  const repo = requireRepository(services);
  let imported = 0;
  for (const candidate of items) {
    try {
      const commit = await repo.transact(
        await identifyAddedItems(services, [
          { type: "add", item: { ...candidate, id: randomUUID() } },
        ]),
      );
      announceHistoryMutation(services, commit, false);
      imported += 1;
    } catch {
      // Counted by the caller as not imported.
    }
  }
  return imported;
}

function createHistoryController(
  services: RuntimeServices,
): DesktopHistoryController {
  const repository = () => requireRepository(services);
  const previewSession = session.fromPartition("link-preview");
  const linkPreviewService = createDesktopLinkPreviewService({
    repository: {
      getPayload: (id) => repository().getPayload(id),
      getLinkPreview: (id) => repository().getLinkPreview(id),
      saveLinkPreview: (id, preview) =>
        repository().saveLinkPreview(id, preview),
    },
    settings: {
      getSharedSettings: () => repository().getSharedSettings(),
    },
    fetch: (url, init) => previewSession.fetch(url, init),
    resolveHost: (host) => dns.lookup(host, { all: true }),
    clearSession: async () => {
      await Promise.allSettled([
        previewSession.clearStorageData(),
        previewSession.clearCache(),
        previewSession.closeAllConnections(),
      ]);
    },
    image: {
      createFromBuffer: (bytes) => nativeImage.createFromBuffer(bytes),
    },
  });
  services.clearLinkPreviewCache = () => linkPreviewService.clearCache();
  services.prefetchLinkPreview = (id) => linkPreviewService.prefetch(id);
  const appIconService = createAppIconService({
    referencedExecutables: async () => {
      const snapshot = await repository().getCatalogSnapshot();
      return new Set(
        snapshot.entries.flatMap((entry) =>
          entry.sourceApp ? [entry.sourceApp.executable] : [],
        ),
      );
    },
    getFileIcon: async (executable) => {
      if (!path.isAbsolute(executable)) throw new Error("APP_ICON_PATH_NOT_ABSOLUTE");
      const lookup = (filePath: string) => app.getFileIcon(filePath, { size: "normal" });
      return process.platform === "win32"
        ? getFileIconWithWindowsPathFallback(executable, lookup)
        : lookup(executable);
    },
    maxDataUrlChars: MAX_APP_ICON_DATA_URL_CHARS,
  });
  services.clearAppIconCache = () => appIconService.clear();
  return {
    queryHistory: (query) => repository().query(query),
    getPayload: async (id): Promise<HistoryPayloadResponse> => {
      const payload = await repository().getPayload(id);
      return payload
        ? { success: true, payload }
        : { success: false, error: "Clipboard item no longer exists" };
    },
    getThumbnail: async (id): Promise<HistoryThumbnailResponse> => {
      const repo = repository();
      const [thumbnail, snapshot] = await Promise.all([
        repo.getThumbnail(id),
        repo.getCatalogSnapshot(),
      ]);
      const entry = snapshot.entries.find((candidate) => candidate.id === id);
      return {
        success: Boolean(thumbnail),
        id,
        ...(thumbnail ? { thumbnail } : {}),
        state: entry?.thumbnailState ?? "missing",
        ...(entry ? {} : { error: "Clipboard item no longer exists" }),
      };
    },
    getLinkPreview: (itemId) => linkPreviewService.getPreview(itemId),
    deleteItems: async (ids): Promise<HistoryMutation> => {
      const repo = repository();
      const before = await repo.getQuickSlots();
      const commit = await repo.transact([{ type: "delete", ids }]);
      const after = await repo.getQuickSlots();
      announceHistoryMutation(
        services,
        commit,
        quickSlotsChanged(before, after),
      );
      return commit.mutation;
    },
    restoreDelete: async (undoToken): Promise<HistoryMutation> => {
      const repo = repository();
      const before = await repo.getQuickSlots();
      const commit = await repo.transact([{ type: "restore", undoToken }]);
      const after = await repo.getQuickSlots();
      // Undoing a content edit moves Quick Slots back to the original id.
      announceHistoryMutation(
        services,
        commit,
        Boolean(commit.mutation.replacement) || quickSlotsChanged(before, after),
      );
      return commit.mutation;
    },
    setPinned: async (id, isPinned): Promise<HistoryMutation> => {
      const commit = await repository().transact([
        { type: "set-pinned", id, isPinned },
      ]);
      announceHistoryMutation(services, commit, false);
      return commit.mutation;
    },

    updateLanguage: async (id, language): Promise<HistoryMutation> => {
      const commit = await repository().transact([
        { type: "set-language", id, language },
      ]);
      announceHistoryMutation(services, commit, false);
      return commit.mutation;
    },
    setOcrText: async (id, text): Promise<HistoryMutation> => {
      const commit = await repository().setOcrText(id, text);
      announceHistoryMutation(services, commit, false);
      return commit.mutation;
    },
    replaceItemContent: async (id, content): Promise<HistoryMutation> => {
      const commit = await repository().replaceItemContent(id, content);
      // Quick Slots follow the edited clip to its new id.
      announceHistoryMutation(services, commit, Boolean(commit.mutation.replacement));
      return commit.mutation;
    },
    addDerivedImage: async (dataUrl): Promise<HistoryMutation> => {
      const commit = await repository().transact(await identifyAddedItems(services, [{
        type: "add",
        item: { id: randomUUID(), type: "image", content: dataUrl, timestamp: Date.now(), isPinned: false, source: "desktop" },
      }]));
      announceHistoryMutation(services, commit, false);
      void (async () => {
        if (!(await repository().getSharedSettings()).ocrEnabled) return;
        const snapshot = await repository().getCatalogSnapshot();
        for (const id of commit.mutation.ids) {
          const entry = snapshot.entries.find(item => item.id === id);
          if (entry?.type === "image" && entry.ocrText === undefined) services.ocrQueue.enqueue(id);
        }
      })().catch(() => undefined);
      return commit.mutation;
    },
    // A taken tag rejects with SnippetTagConflictError("SNIPPET_TAG_CONFLICT");
    // the renderer client unwraps Electron's message to that code.
    setSnippetTag: async (id, tag): Promise<HistoryMutation> => {
      const commit = await repository().setSnippetTag(id, tag);
      announceHistoryMutation(services, commit, false);
      return commit.mutation;
    },
    getItemBySnippetTag: (tag) => repository().getItemBySnippetTag(tag),
    getAppIcon: (executable) => appIconService.getIcon(executable),
    getFileAvailability: async (id) => {
      const payload = await repository().getPayload(id);
      return payload?.type === "file" && await areFilesAvailable(payload.files ?? []);
    },
    getQuickSlots: () => buildQuickSlotViews(repository()),
    assignQuickSlot: async (
      slot,
      itemId,
      replace,
    ): Promise<QuickSlotMutationResult> => {
      const repo = repository();
      try {
        const commit = await repo.transact([
          { type: "assign-slot", slot, itemId, replace },
        ]);
        announceHistoryMutation(services, commit, true);
        return { success: true, slots: await buildQuickSlotViews(repo) };
      } catch (error) {
        // The repository transaction is the authority: an occupied slot is
        // rejected there, and the occupant read afterwards is reported as a
        // conflict (browser `occupant` parity) so the surface can ask before
        // replacing, even when the slot filled concurrently.
        const slots = await buildQuickSlotViews(repo);
        const conflict = replace
          ? undefined
          : slots.find((view) => view.slot === slot && view.item.id !== itemId);
        return {
          success: false,
          slots,
          ...(conflict ? { conflict } : {}),
          error: conflict
            ? `Quick Slot ${slot} is occupied`
            : errorMessage(error),
        };
      }
    },
    clearHistory: async (): Promise<HistoryMutation> => {
      const repo = repository();
      services.clearLinkPreviewCache?.();
      const snapshot = await repo.getCatalogSnapshot();
      if (snapshot.entries.length === 0) {
        return { revision: snapshot.revision, reason: "delete", ids: [] };
      }
      const before = await repo.getQuickSlots();
      // Enumerated inside the serialized transaction: a capture committed
      // after the click is cleared too.
      const commit = await repo.transact([
        { type: "delete", ids: [], all: true },
      ]);
      const after = await repo.getQuickSlots();
      announceHistoryMutation(
        services,
        commit,
        quickSlotsChanged(before, after),
      );
      return commit.mutation;
    },
    exportHistory: async (): Promise<string> => {
      const repo = repository();
      const snapshot = await repo.getCatalogSnapshot();
      const items: string[] = [];
      // Envelope + separators; each item adds its JSON length + 1.
      let length = 64;
      for (const entry of snapshot.entries) {
        const payload = await repo.getPayload(entry.id);
        if (!payload) continue;
        const files = payload.files ?? entry.files;
        const item: HistoryExportItem = {
          type: payload.type,
          content: payload.content,
          timestamp: entry.timestamp,
          isPinned: entry.isPinned,
          source: entry.source,
          ...(entry.language ? { language: entry.language } : {}),
          ...(entry.ocrText !== undefined ? { ocrText: entry.ocrText } : {}),
          ...(files ? { files } : {}),
          ...(entry.sourceApp ? { sourceApp: entry.sourceApp } : {}),
          ...(entry.snippetTag ? { snippetTag: entry.snippetTag } : {}),
          ...(entry.positionId ? { positionId: entry.positionId } : {}),
        };
        const encoded = JSON.stringify(item);
        length += encoded.length + 1;
        if (length > MAX_HISTORY_TRANSFER_CHARS)
          throw new Error("HISTORY_EXPORT_TOO_LARGE");
        items.push(encoded);
      }
      return `{"format":${JSON.stringify(HISTORY_EXPORT_FORMAT)},"version":1,"items":[${items.join(",")}]}`;
    },
    importHistory: async (json) => {
      const items = parseHistoryExport(json);
      if (items === null) return { imported: 0, skipped: 0 };
      const candidates = items.filter(
        (item): item is Omit<ClipboardItem, "id"> => item !== null,
      );
      const imported = await importClips(services, candidates);
      return { imported, skipped: items.length - imported };
    },
    getArmorySession: async () => {
      const repo = repository();
      const [snapshot, slots, shared] = await Promise.all([
        repo.getCatalogSnapshot(),
        repo.getQuickSlots(),
        repo.getSharedSettings(),
      ]);
      return buildQuickArmorySession({
        snapshot,
        slots,
        mode: shared.armoryMode,
        historyLimit: shared.armoryHistoryLimit,
        colorCategory: shared.colorCategory,
      });
    },
    removeQuickSlot: async (slot): Promise<QuickSlotMutationResult> => {
      const repo = repository();
      try {
        const commit = await repo.transact([{ type: "remove-slot", slot }]);
        announceHistoryMutation(services, commit, true);
        return { success: true, slots: await buildQuickSlotViews(repo) };
      } catch (error) {
        return {
          success: false,
          slots: await buildQuickSlotViews(repo),
          error: errorMessage(error),
        };
      }
    },
  };
}

/**
 * Desktop settings ownership. Surface-local settings persist under
 * `userData/settings/` through the repository's atomic-write primitive.
 * Shared settings stay repository-owned: desktop updates are committed as
 * frozen `shared-setting-set` sync operations so browser and desktop converge
 * through the standard sync rules.
 */
class DesktopSettingsService implements DesktopSettingsController {
  private readonly settingsFile: string;
  private readonly repository: () => DesktopRepositoryAccess;
  private readonly crypto: () => ProfileCryptoService | null;
  private readonly watcherPauseListeners = new Set<
    (watcherPaused: boolean) => void | Promise<void>
  >();
  private desktopSettingsUpdateQueue: Promise<void> = Promise.resolve();
  /**
   * Shared edits are serialized: each operation's clock comes from the
   * snapshot it reads, so concurrent edits (fast segmented-control clicks)
   * could share a clock or commit out of request order, letting an older
   * value of the same setting win.
   */
  private sharedSettingsUpdateQueue: Promise<void> = Promise.resolve();
  private readonly changeListeners = new Set<
    (next: DesktopSurfaceSettings, previous: DesktopSurfaceSettings) => void
  >();
  private shortcutGate:
    | ((next: DesktopSurfaceSettings["shortcuts"]) => ShortcutApplyResult)
    | null = null;

  private readonly onCommit: (commit: DesktopCommit) => void;
  private readonly clearLinkPreviewCache: () => void;
  private readonly clearOcrQueue: () => void;

  constructor(options: {
    userDataRoot: string;
    repository: () => DesktopRepositoryAccess;
    crypto: () => ProfileCryptoService | null;
    clearLinkPreviewCache?: () => void;
    clearOcrQueue?: () => void;
    /** Shared-setting commits, published to connected browsers. */
    onCommit?: (commit: DesktopCommit) => void;
  }) {
    this.onCommit = options.onCommit ?? (() => undefined);
    this.clearLinkPreviewCache = options.clearLinkPreviewCache ?? (() => undefined);
    this.clearOcrQueue = options.clearOcrQueue ?? (() => undefined);
    this.settingsFile = path.join(
      options.userDataRoot,
      SETTINGS_SEGMENT,
      DESKTOP_SETTINGS_FILE,
    );
    this.repository = options.repository;
    this.crypto = options.crypto;
  }

  /** Restores shared (synced) and surface-local settings to defaults. */
  async resetSettings(): Promise<void> {
    await this.updateSharedSettings(
      splitUserSettings(createDefaultUserSettings()).shared,
    );
    await this.resetDesktopSettings();
  }

  async getSharedSettings(): Promise<SharedSettings> {
    return this.repository().getSharedSettings();
  }

  updateSharedSettings(
    patch: Partial<SharedSettings>,
  ): Promise<SharedSettings> {
    const update = this.sharedSettingsUpdateQueue.then(async () => {
      const repository = this.repository();
      if (Object.keys(patch).length > 0) {
        const snapshot = await repository.open();
        const operation = await this.createSharedSettingOperation(
          patch,
          snapshot.revisionVector,
        );
        this.onCommit(await repository.applyOperations([operation]));
        broadcast(DESKTOP_IPC_EVENTS.settingsInvalidated, {
          type: "settings-invalidated",
          namespace: "shared",
        });
      }
      const sharedSettings = await repository.getSharedSettings();
      if (!sharedSettings.linkPreviews) this.clearLinkPreviewCache();
      if (!sharedSettings.ocrEnabled) this.clearOcrQueue();
      return sharedSettings;
    });
    this.sharedSettingsUpdateQueue = update.then(
      () => undefined,
      () => undefined,
    );
    return update;
  }

  async getDesktopSettings(): Promise<DesktopSurfaceSettings> {
    const stored = await this.readStoredSettings();
    return normalizeDesktopSettings(stored);
  }

  async pickIgnoredAppExecutable(): Promise<string | null> {
    const result = await dialog.showOpenDialog({
      title: "Scegli eseguibile da ignorare",
      buttonLabel: "Ignora app",
      properties: process.platform === "darwin" ? ["openFile", "openDirectory"] : ["openFile"],
      ...(process.platform === "win32" ? { filters: [{ name: "Applicazioni", extensions: ["exe"] }] } : {}),
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  }

  async getIgnoredAppIcon(executable: string): Promise<string | null> {
    const normalized = normalizeIgnoredApps([executable])?.[0];
    const ignored = (await this.getDesktopSettings()).ignoredApps;
    if (!normalized || !ignored.includes(normalized) || !path.isAbsolute(normalized)) return null;
    // No retained Settings icon cache: removal immediately revokes access and releases media.
    const icons = createAppIconService({
      referencedExecutables: async () => new Set(ignored),
      getFileIcon: (file) => app.getFileIcon(file, { size: "normal" }),
      maxDataUrlChars: MAX_APP_ICON_DATA_URL_CHARS,
    });
    return icons.getIcon(normalized);
  }

  onWatcherPauseChanged(
    listener: (watcherPaused: boolean) => void | Promise<void>,
  ): () => void {
    this.watcherPauseListeners.add(listener);
    return () => {
      this.watcherPauseListeners.delete(listener);
    };
  }
  /** Any durable surface-settings change (tray, startup, shortcuts). */
  onSettingsChanged(
    listener: (
      next: DesktopSurfaceSettings,
      previous: DesktopSurfaceSettings,
    ) => void,
  ): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  /**
   * Installed by the shortcuts component: new accelerators are registered
   * before they are persisted, so a refused (conflicting) configuration is
   * rejected instead of being saved while the old one stays active.
   */
  setShortcutGate(
    gate:
      | ((next: DesktopSurfaceSettings["shortcuts"]) => ShortcutApplyResult)
      | null,
  ): void {
    this.shortcutGate = gate;
  }

  async updateDesktopSettings(
    patch: Record<string, unknown>,
  ): Promise<DesktopSurfaceSettings> {
    return this.enqueue(async () => {
      const current = await this.getDesktopSettings();
      const merged: Record<string, unknown> = { ...current };
      for (const [field, value] of Object.entries(patch)) {
        if (
          field === "shortcuts" &&
          Boolean(value) &&
          typeof value === "object"
        ) {
          merged.shortcuts = {
            ...(current.shortcuts as Record<string, string>),
            ...(value as Record<string, string>),
          };
          continue;
        }
        merged[field] = value;
      }
      return this.persist(normalizeDesktopSettings(merged), current);
    });
  }

  /** Restores every surface-local setting to its default. */
  async resetDesktopSettings(): Promise<DesktopSurfaceSettings> {
    return this.enqueue(async () =>
      this.persist(
        createDefaultDesktopSettings(),
        await this.getDesktopSettings(),
      ),
    );
  }

  private enqueue(
    work: () => Promise<DesktopSurfaceSettings>,
  ): Promise<DesktopSurfaceSettings> {
    const update = this.desktopSettingsUpdateQueue.then(work);
    this.desktopSettingsUpdateQueue = update.then(
      () => undefined,
      () => undefined,
    );
    return update;
  }

  private async persist(
    normalized: DesktopSurfaceSettings,
    current: DesktopSurfaceSettings,
  ): Promise<DesktopSurfaceSettings> {
    const shortcutsChanged = (
      Object.keys(normalized.shortcuts) as Array<
        keyof DesktopSurfaceSettings["shortcuts"]
      >
    ).some(
      (action) => normalized.shortcuts[action] !== current.shortcuts[action],
    );
    if (shortcutsChanged && this.shortcutGate) {
      const result = this.shortcutGate(normalized.shortcuts);
      if (!result.applied) {
        throw new Error(
          `SHORTCUT_CONFLICT:${result.conflicts.map((conflict) => conflict.action).join(",")}`,
        );
      }
    }
    try {
      await writeAtomicJson(this.settingsFile, normalized);
    } catch (error) {
      // Live bindings must match the durable file: restore the saved set.
      if (shortcutsChanged && this.shortcutGate)
        this.shortcutGate(current.shortcuts);
      throw error;
    }
    if (normalized.watcherPaused !== current.watcherPaused) {
      for (const listener of this.watcherPauseListeners) {
        try {
          await listener(normalized.watcherPaused);
        } catch {
          // The durable file remains authoritative; watcher polling resynchronizes.
        }
      }
    }
    for (const listener of this.changeListeners) {
      try {
        listener(normalized, current);
      } catch {
        // Observers (tray, startup registration) never block persistence.
      }
    }
    broadcast(DESKTOP_IPC_EVENTS.settingsInvalidated, {
      type: "settings-invalidated",
      namespace: "surface",
    });
    return normalized;
  }

  private async readStoredSettings(): Promise<unknown> {
    try {
      return JSON.parse(await readFile(this.settingsFile, "utf8"));
    } catch {
      return undefined;
    }
  }

  private async createSharedSettingOperation(
    patch: Partial<SharedSettings>,
    revisionVector: RevisionVector,
  ): Promise<SyncOperation> {
    const clock = nextLocalClock(revisionVector);
    let encryptedBody: SyncEnvelope;
    const crypto = this.crypto();
    if (crypto && crypto.mode === "encrypted") {
      encryptedBody = await crypto.encryptSyncBody({
        kind: "shared-setting-set",
        targetId: SHARED_SETTINGS_TARGET_ID,
        body: patch,
      });
    } else {
      encryptedBody = { mode: "none", body: patch };
    }
    return {
      schemaVersion: 1,
      operationId: randomUUID(),
      actorId: clock.actorId,
      clock,
      kind: "shared-setting-set",
      targetId: SHARED_SETTINGS_TARGET_ID,
      encryptedBody,
    };
  }
}

function createCryptoController(
  services: RuntimeServices,
): DesktopCryptoController {
  let pendingRecoveryKey: string | null = null;
  let busy = false;
  const actionError = (error: unknown): CryptoActionError => {
    if (error instanceof MailboxBusyError) return "BUSY";
    if (!(error instanceof ProfileCryptoError)) return "FAILED";
    switch (error.code) {
      case "WRONG_PASSPHRASE":
      case "WRONG_RECOVERY_KEY":
      case "PASSPHRASE_INVALID":
      case "ALREADY_ENCRYPTED":
      case "UNSUPPORTED_CRYPTO_MODE":
        return error.code;
      case "PROFILE_LOCKED": return "BUSY";
      default: return "FAILED";
    }
  };
  const announceLockState = (locked: boolean): void => {
    broadcast(DESKTOP_IPC_EVENTS.lockStateChanged, {
      type: "lock-state-changed",
      locked,
    });
    void services.trayController?.refresh();
    services.syncService?.notifyLockChanged(locked);
  };
  const unlockWith = async (
    unlock: (crypto: ProfileCryptoService) => Promise<UnlockResult>,
  ): Promise<UnlockResult | { success: false; error: string }> => {
    const crypto = await services.ensureCrypto();
    if (!crypto) return { success: false, error: "UNSUPPORTED_CRYPTO_MODE" };
    let result: UnlockResult;
    try {
      result = await unlock(crypto);
    } catch (error) {
      if (error instanceof ProfileCryptoError) {
        return { success: false, error: error.code };
      }
      throw error;
    }
    if (result.success) {
      announceLockState(crypto.locked);
      const legacyHome = services.pendingLegacyHome;
      if (legacyHome)
        void services.runLegacyMigration(legacyHome).catch(() => undefined);
    }
    return result;
  };
  return {
    getStatus: async () => {
      const crypto = await services.ensureCrypto();
      if (!crypto) return { mode: "plain", locked: false, keyVersion: 0 };
      return {
        mode: crypto.mode,
        locked: crypto.locked,
        keyVersion: crypto.keyVersion,
      };
    },
    unlockWithPassphrase: (passphrase) =>
      unlockWith((crypto) => crypto.unlockWithPassphrase(passphrase)),
    unlockWithRecoveryKey: (recoveryKey) =>
      unlockWith((crypto) => crypto.unlockWithRecoveryKey(recoveryKey)),
    prepareEncryption: async () => {
      if (busy) throw new Error("BUSY");
      busy = true;
      try {
        const crypto = await services.ensureCrypto();
        if (!crypto) throw new Error("UNSUPPORTED_CRYPTO_MODE");
        if (crypto.mode !== "plain") throw new Error("ALREADY_ENCRYPTED");
        pendingRecoveryKey = generateRecoveryKey();
        return pendingRecoveryKey;
      } finally {
        busy = false;
      }
    },
    enableEncryption: async (passphrase, recoveryConfirmation) => {
      if (busy) return { success: false, error: "BUSY" };
      busy = true;
      try {
        const crypto = await services.ensureCrypto();
        if (!crypto) return { success: false, error: "UNSUPPORTED_CRYPTO_MODE" };
        if (crypto.mode !== "plain") return { success: false, error: "ALREADY_ENCRYPTED" };
        if (passphraseIssue(passphrase)) return { success: false, error: "PASSPHRASE_INVALID" };
        if (!pendingRecoveryKey) return { success: false, error: "NO_PENDING_RECOVERY_KEY" };
        if (!sameRecoveryKey(pendingRecoveryKey, recoveryConfirmation)) return { success: false, error: "RECOVERY_MISMATCH" };
        await requireRepository(services).enableEncryption(passphrase, pendingRecoveryKey, services.keyStore());
        pendingRecoveryKey = null;
        announceLockState(crypto.locked);
        const pairing = services.ensurePairing();
        for (const browser of (await pairing.state()).paired) await pairing.revoke(browser.pairingId);
        services.diagnostics.record({ code: "ENCRYPTION_ENABLED_BROWSER_REPAIR_REQUIRED" });
        broadcast(DESKTOP_IPC_EVENTS.pairingChanged, { type: "pairing-changed" });
        return { success: true };
      } catch (error) {
        return { success: false, error: actionError(error) };
      } finally {
        busy = false;
      }
    },
    resetPassphrase: async (recoveryKey, nextPassphrase) => {
      if (busy) return { success: false, error: "BUSY" };
      busy = true;
      try {
        if (passphraseIssue(nextPassphrase)) return { success: false, error: "PASSPHRASE_INVALID" };
        await requireRepository(services).resetPassphrase(recoveryKey, nextPassphrase);
        announceLockState(false);
        const legacyHome = services.pendingLegacyHome;
        if (legacyHome) void services.runLegacyMigration(legacyHome).catch(() => undefined);
        return { success: true };
      } catch (error) {
        return { success: false, error: actionError(error) };
      } finally {
        busy = false;
      }
    },
    rotatePassphrase: async (currentPassphrase, nextPassphrase) => {
      if (busy) return { success: false, error: "BUSY" };
      busy = true;
      try {
        if (passphraseIssue(nextPassphrase)) return { success: false, error: "PASSPHRASE_INVALID" };
        await requireRepository(services).rotatePassphrase(currentPassphrase, nextPassphrase);
        announceLockState(false);
        return { success: true };
      } catch (error) {
        return { success: false, error: actionError(error) };
      } finally {
        busy = false;
      }
    },
    lock: async () => {
      const crypto = await services.ensureCrypto();
      services.clearLinkPreviewCache?.();
      services.clearAppIconCache?.();
      if (!crypto || crypto.locked) return;
      crypto.lock();
      void services.ocrQueue.stop();
      announceLockState(crypto.locked);
    },
  };
}

function createElectronPasteClipboard(): PasteClipboardPort {
  return {
    filesAvailable: areFilesAvailable,
    ...(process.platform === "win32" ? {
      writeFiles: (files: readonly FileEntry[]) => writeWindowsFileList(files.map(file => file.path)),
      readFiles: async () => {
        const reader = createWindowsClipboardReader();
        try {
          const snapshot = await reader.readSnapshot();
          return snapshot && snapshot !== "stale" ? snapshot.paths : [];
        } finally { reader.dispose(); }
      },
    } : {}),
    writeText: (content) => clipboard.writeText(content),
    writeImage: (content) => {
      const image = nativeImage.createFromDataURL(content);
      if (image.isEmpty()) throw new Error("CLIPBOARD_IMAGE_INVALID");
      clipboard.writeImage(image);
      return image.toDataURL();
    },
    readText: () => clipboard.readText(),
    readImage: () => {
      const image = clipboard.readImage();
      return image.isEmpty() ? "" : image.toDataURL();
    },
    snapshot: (): ClipboardSnapshot => {
      // Only a clipboard holding exactly the representation we can write back
      // is restorable; HTML/RTF/files alongside it would be destroyed.
      const formats = clipboard.availableFormats();
      const image = clipboard.readImage();
      if (!image.isEmpty()) {
        return {
          type: "image",
          content: image.toDataURL(),
          complete: formats.every((format) => format === "image/png"),
        };
      }
      return {
        type: "text",
        content: clipboard.readText(),
        complete: formats.every((format) => format === "text/plain"),
      };
    },
  };
}

/**
 * Stable sync controller for IPC, tray, and diagnostics: registered before the
 * sync component starts, it always reads the current service.
 */
function syncStatusController(
  services: RuntimeServices,
): DesktopSyncController {
  return {
    getStatus: (): Promise<SurfaceSyncStatus> =>
      services.syncService?.getStatus() ?? Promise.resolve("offline"),
  };
}

function prefetchCommittedLinkPreviews(
  services: RuntimeServices,
  commit: DesktopCommit,
): void {
  const prefetch = services.prefetchLinkPreview;
  if (!prefetch) return;
  const committedIds = new Set(commit.mutation.ids);
  const prefetchedIds = new Set<string>();
  for (const operation of commit.operations) {
    if (
      (operation.kind !== "clip-upsert" && operation.kind !== "clip-replace") ||
      !committedIds.has(operation.targetId) ||
      prefetchedIds.has(operation.targetId)
    ) {
      continue;
    }
    prefetchedIds.add(operation.targetId);
    void prefetch(operation.targetId).catch(() => undefined);
  }
}

/** Applies relayed/mailbox operations and announces what changed. */
async function applyRemoteOperations(
  services: RuntimeServices,
  operations: readonly SyncOperation[],
): Promise<void> {
  const repository = requireRepository(services);
  const before = await repository.getQuickSlots();
  const commit = await repository.applyOperations(operations);
  prefetchCommittedLinkPreviews(services, commit);
  if (commit.operations.length === 0) return;
  // A sync-applied opt-out drops cached previews; an unreadable (locked)
  // profile has nothing to preview, so its settings read may fail.
  const previewsOn = await repository
    .getSharedSettings()
    .then((shared) => shared.linkPreviews, () => false);
  if (!previewsOn) services.clearLinkPreviewCache?.();
  if (!(await repository.getSharedSettings().catch(() => null))?.ocrEnabled) void services.ocrQueue.stop();
  const after = await repository.getQuickSlots();
  announceHistoryMutation(services, commit, quickSlotsChanged(before, after));
}

function defaultSyncComponent(services: RuntimeServices): RuntimeComponent {
  let starting: Promise<void> = Promise.resolve();
  return {
    start: async () => {
      const service = createDesktopSyncService({
        profileRoot: path.join(
          services.ensureUserDataRoot(),
          REPOSITORY_SEGMENT,
        ),
        configDir: nativeHostConfigDir({
          platform: process.platform,
          env: process.env,
          homeDir: os.homedir(),
        }),
        platform: process.platform,
        protector: createSecretProtector(process.platform),
        actorId: ACTOR_ID,
        profileId: () =>
          services.crypto?.profileId ??
          services.cryptoProfileId ??
          DEFAULT_PROFILE_ID,
        repository: () => services.repository,
        crypto: () =>
          services.crypto?.mode === "encrypted" ? services.crypto : null,
        isLocked: () =>
          services.crypto?.mode === "encrypted" && services.crypto.locked,
        applyRemote: (operations) =>
          applyRemoteOperations(services, operations),
        onStatus: (status) => {
          broadcast(DESKTOP_IPC_EVENTS.syncStatusChanged, {
            type: "sync-status-changed",
            status,
          });
          void services.trayController?.refresh();
        },
        onDeadLetter: (reason) =>
          services.diagnostics.record({ code: "SYNC_DEAD_LETTER", reason }),
        pairing: services.ensurePairing(),
      });
      services.syncService = service;
      // Publishing the endpoint writes durable files and, on Windows, protects the
      // link secret through DPAPI: never delay app startup for it.
      starting = service.start().catch(() => undefined);
    },
    stop: async () => {
      const service = services.syncService;
      services.syncService = null;
      await starting;
      await service?.stop();
    },
  };
}

/**
 * Maps Electron's DIP display list into overlay displays keyed like the
 * TargetLease. The lease's physical monitor bounds identify its display; any
 * other display (or a lease without bounds) keeps an `electron:` key, and the
 * display under the cursor is the fallback.
 */
function overlayDisplaysFor(lease: PasteTargetLease | null): {
  displays: OverlayDisplay[];
  fallbackDisplayId: string;
} {
  let leaseDisplay: number | undefined;
  if (lease?.displayBounds) {
    const rect =
      process.platform === "win32"
        ? screen.screenToDipRect(null, lease.displayBounds)
        : lease.displayBounds;
    leaseDisplay = screen.getDisplayMatching(rect).id;
  }
  const keyFor = (id: number): string =>
    lease && id === leaseDisplay ? lease.displayId : `electron:${id}`;
  const cursorDisplay = screen.getDisplayNearestPoint(
    screen.getCursorScreenPoint(),
  );
  return {
    displays: screen
      .getAllDisplays()
      .map((display) => ({
        id: keyFor(display.id),
        workArea: display.workArea,
      })),
    fallbackDisplayId: keyFor(cursorDisplay.id),
  };
}

/**
 * Windows reports caret bounds in physical pixels; overlay placement works in
 * Electron DIP. The lease itself stays untouched (it is the paste identity).
 */
function leaseForPlacement(
  lease: PasteTargetLease | null,
): PasteTargetLease | null {
  if (!lease?.caretBounds || process.platform !== "win32") return lease;
  return {
    ...lease,
    caretBounds: screen.screenToDipRect(null, lease.caretBounds),
  };
}

function createShellController(
  services: RuntimeServices,
): DesktopShellController {
  return {
    openLink: async (itemId) => {
      const payload = await requireRepository(services).getPayload(itemId);
      if (!payload)
        return { success: false, error: "Clipboard item no longer exists" };
      let url: URL;
      try {
        url = new URL(payload.content.trim());
      } catch {
        return { success: false, error: "LINK_INVALID" };
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return { success: false, error: "LINK_PROTOCOL_UNSUPPORTED" };
      }
      await shell.openExternal(url.toString());
      return { success: true };
    },
  };
}

interface RuntimeServices {
  /** Onboarding paste capability: a native target adapter (not copy-only) is installed. */
  probeDirectPaste(): Promise<boolean>;
  /** Legacy history waiting for an unlock (the profile was locked at startup). */
  pendingLegacyHome: string | null;
  /** Single-flight legacy migration. */
  runLegacyMigration(
    homeDir: string,
  ): Promise<MigrationOutcome | { status: "locked" }>;
  tooltipWindow: TooltipWindowController | null;
  armoryWindow: ArmoryWindowController | null;
  settingsWindow: SettingsWindowController | null;
  ipcWindows: Partial<Record<"tooltip" | "armory" | "settings", BrowserWindow>>;
  trayController: TrayController | null;
  shortcutManager: GlobalShortcutManager | null;
  /** Hooks Settings focus once its BrowserWindow is prepared. */
  observeSettingsWindow: ((window: BrowserWindow) => void) | null;
  isShuttingDown: boolean;
  diagnostics: DiagnosticsService;
  repository: DesktopRepositoryAccess | null;
  ocrQueue: OcrQueue;
  clearLinkPreviewCache: (() => void) | null;
  prefetchLinkPreview: ((id: string) => Promise<void>) | null;
  /** Drops in-memory source-app icons (profile lock, runtime stop). */
  clearAppIconCache: (() => void) | null;
  crypto: ProfileCryptoService | null;
  cryptoProfileId: string | undefined;
  cryptoComposition: Promise<ProfileCryptoService | null> | null;
  userDataRoot: string | null;
  settings: DesktopSettingsService | null;
  historyController: DesktopHistoryController | null;
  pasteController: DesktopPasteController | null;
  syncService: DesktopSyncService | null;
  /** Browser pairing and key handoff, created on first use. */
  ensurePairing(): PairingService;
  overlayController: DesktopOverlayController & {
    showTooltip(): Promise<void>;
    showArmory(): Promise<void>;
  };
  pasteRuntime: PasteRuntimeComposition | null;
  cryptoController: DesktopCryptoController;
  registration: DesktopIpcRegistration | null;

  ensureUserDataRoot(): string;
  /** Key store for encrypted-profile Windows slots (DPAPI in production). */
  keyStore(): WindowsKeyStore;
  ensureCrypto(): Promise<ProfileCryptoService | null>;
  ensureSettings(): DesktopSettingsService;
  ensurePasteController(): DesktopPasteController;
  announceOverlay(surface: OverlaySurface): void;
  toggleOverlay: Record<OverlaySurface, () => Promise<void>>;
  /**
   * Opens Settings, or remembers the request until the window controller
   * exists (a second launch during startup must not be dropped).
   */
  requestSettings(): void;
  flushSettingsRequest(): void;
}

function isOverlayVisible(
  services: RuntimeServices,
  surface: OverlaySurface,
): boolean {
  return surface === "tooltip"
    ? Boolean(services.tooltipWindow?.isVisible())
    : Boolean(services.armoryWindow?.isVisible());
}

function createRuntimeServices(): RuntimeServices {
  // Populated after construction so service closures can reference the shared
  // container safely.
  const services = {} as RuntimeServices;

  services.tooltipWindow = null;
  services.armoryWindow = null;
  services.settingsWindow = null;
  services.ipcWindows = {};
  services.trayController = null;
  services.shortcutManager = null;
  services.observeSettingsWindow = null;
  services.isShuttingDown = false;
  let settingsRequested = false;
  services.requestSettings = () => {
    if (services.settingsWindow) services.settingsWindow.open();
    else settingsRequested = true;
  };
  services.flushSettingsRequest = () => {
    if (!settingsRequested || !services.settingsWindow) return;
    settingsRequested = false;
    services.settingsWindow.open();
  };
  services.repository = null;
  services.ocrQueue = createOcrQueue({
    recognizer: createDesktopOcrRecognizer(),
    enabled: async () => {
      if (services.isShuttingDown || services.crypto?.locked) return false;
      return (await requireRepository(services).getSharedSettings()).ocrEnabled;
    },
    exists: async (id) => (await requireRepository(services).getCatalogSnapshot()).entries.some((entry) => entry.id === id && entry.type === "image"),
    getImage: async (id) => {
      const payload = await requireRepository(services).getPayload(id);
      return payload?.type === "image" ? payload.content : null;
    },
    setOcrText: async (id, text) => {
      const commit = await requireRepository(services).setOcrText(id, text);
      announceHistoryMutation(services, commit, false);
    },
  });
  services.clearLinkPreviewCache = null;
  services.prefetchLinkPreview = null;
  services.clearAppIconCache = null;
  services.crypto = null;
  services.cryptoProfileId = undefined;
  services.cryptoComposition = null;
  services.userDataRoot = null;
  services.settings = null;
  services.historyController = null;
  services.pasteController = null;
  services.pasteRuntime = null;
  services.syncService = null;
  services.registration = null;
  let pairing: PairingService | null = null;
  services.ensurePairing = () => {
    pairing ??= createPairingService({
      directory: path.join(services.ensureUserDataRoot(), "pairing"),
      keyStore: services.keyStore(),
      profileId: () =>
        services.crypto?.profileId ??
        services.cryptoProfileId ??
        DEFAULT_PROFILE_ID,
      isEncrypted: () => services.crypto?.mode === "encrypted",
      isLocked: () =>
        services.crypto?.mode === "encrypted" && services.crypto.locked,
      exportMasterKey: () => {
        if (!services.crypto)
          throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
        return services.crypto.exportMasterKeyForHandoff();
      },
      onRevoked: (pairingId) =>
        services.syncService?.notifyPairingRevoked(pairingId),
      onChanged: () =>
        broadcast(DESKTOP_IPC_EVENTS.pairingChanged, {
          type: "pairing-changed",
        }),
    });
    return pairing;
  };

  const overlayState = (surface: OverlaySurface): OverlayState => {
    const lease = services.pasteRuntime?.coordinator.leaseFor(surface) ?? null;
    const visible = isOverlayVisible(services, surface);
    return { surface, visible, target: summarizeLeaseTarget(lease), pasteWarmup: services.pasteRuntime?.coordinator.pasteWarmupFor(surface) ?? null };
  };
  const announceOverlay = (surface: OverlaySurface): void => {
    broadcast(DESKTOP_IPC_EVENTS.overlayStateChanged, {
      type: "overlay-state-changed",
      state: overlayState(surface),
    });
  };
  services.announceOverlay = announceOverlay;
  services.toggleOverlay = {
    tooltip: overlayToggle(services, "tooltip"),
    "quick-armory": overlayToggle(services, "quick-armory"),
  };

  // Renderer and shortcut-toggle hides are user dismissals. Windows does not
  // give the foreground back to the previous app when a focused overlay
  // hides, so a focused overlay hands it back to its captured target. Without
  // a lease, minimizing first lets Windows activate the next window in Z-order.
  // After a blur the user already chose another window, so nothing is restored.
  const dismissOverlay = async (surface: OverlaySurface): Promise<void> => {
    const window =
      surface === "tooltip" ? services.tooltipWindow : services.armoryWindow;
    if (!window) return;
    const hadFocus = window.isFocused();
    const handBackWithoutLease =
      hadFocus && !services.pasteRuntime?.coordinator.leaseFor(surface);
    // Keep the fallback minimized and hidden: restore() would show it again.
    if (handBackWithoutLease) window.minimize();
    window.hide();
    if (hadFocus && !handBackWithoutLease)
      await services.pasteRuntime?.restoreFocus(surface);
  };
  services.overlayController = {
    hideTooltip: () => dismissOverlay("tooltip"),
    setPreviewOpen: async (open) => {
      await services.tooltipWindow?.setPreviewOpen(open);
    },
    hideArmory: () => dismissOverlay("quick-armory"),
    showTooltip: async () => {
      const lease =
        services.pasteRuntime?.coordinator.leaseFor("tooltip") ?? null;
      await services.tooltipWindow?.show(leaseForPlacement(lease));
      announceOverlay("tooltip");
      if (services.pasteRuntime?.coordinator.pasteWarmupFor("tooltip") === "starting")
        services.diagnostics.record({ code: "OVERLAY_OPENED_WHILE_HELPER_STARTING", surface: "tooltip" });
    },
    showArmory: async () => {
      // Opening Armory closes the Tooltip; the coordinator keeps each
      // source's TargetLease, so the Tooltip's destination is not discarded.
      services.tooltipWindow?.hide();
      const lease =
        services.pasteRuntime?.coordinator.leaseFor("quick-armory") ?? null;
      await services.armoryWindow?.show(leaseForPlacement(lease));
      announceOverlay("quick-armory");
      if (services.pasteRuntime?.coordinator.pasteWarmupFor("quick-armory") === "starting")
        services.diagnostics.record({ code: "OVERLAY_OPENED_WHILE_HELPER_STARTING", surface: "quick-armory" });
    },
    getState: async (surface) => overlayState(surface),
    openSettings: async () => {
      services.requestSettings();
    },
  };

  services.cryptoController = createCryptoController(services);
  services.diagnostics = createDiagnosticsService({
    version: APP_VERSION,
    platform: process.platform,
    arch: process.arch,
    sources: {
      watcher: () =>
        services.pasteRuntime?.watcher?.getStatus?.() ?? { running: false },
      crypto: () => services.cryptoController.getStatus(),
      sync: () => syncStatusController(services).getStatus(),
      shortcuts: () => ({
        conflicts: services.shortcutManager?.conflicts() ?? [],
      }),
      settings: async () => {
        const surface = await services.ensureSettings().getDesktopSettings();
        return {
          launchAtLogin: surface.launchAtLogin,
          watcherPaused: surface.watcherPaused,
          autoPasteEnabled: surface.autoPasteEnabled,
          pasteDelayMs: surface.pasteDelayMs,
          tooltipPlacement: surface.tooltipPlacement,
          armoryPlacement: surface.armoryPlacement,
        };
      },
    },
  });

  services.ensureUserDataRoot = () => {
    if (!services.userDataRoot) {
      services.userDataRoot = app.getPath("userData");
    }
    return services.userDataRoot;
  };

  services.ensureCrypto = () => {
    if (!services.cryptoComposition) {
      const root = path.join(services.ensureUserDataRoot(), REPOSITORY_SEGMENT);
      services.cryptoComposition = composeCryptoProfile(
        root,
        services.keyStore,
      ).then(async (composition) => {
        services.crypto = composition.crypto;
        services.cryptoProfileId = composition.profileId;
        // An encrypted profile auto-unlocks through the injected Windows key
        // store; a locked profile fails closed when the repository opens.
        if (services.crypto?.mode === "encrypted") {
          try {
            await services.crypto.unlockWithWindows();
          } catch {
            // Kept locked on purpose: the repository refuses locked access.
          }
        }
        return services.crypto;
      });
    }
    return services.cryptoComposition;
  };

  services.ensureSettings = () => {
    if (!services.settings) {
      services.settings = new DesktopSettingsService({
        userDataRoot: services.ensureUserDataRoot(),
        repository: () => requireRepository(services),
        crypto: () => services.crypto,
        clearLinkPreviewCache: () => services.clearLinkPreviewCache?.(),
        clearOcrQueue: () => { void services.ocrQueue.stop(); },
        onCommit: (commit) =>
          services.syncService?.publishOperations(commit.operations),
      });
    }
    return services.settings;
  };

  return services;
}

/**
 * Composes the crypto profile the repository codec will use. Metadata is
 * reconstructed from the plain repository manifest through the repository's
 * validated bootstrap loader; a fresh install binds the default plain profile.
 * The native Windows key store is injected here — the composition root is its
 * only owner.
 */
async function composeCryptoProfile(
  root: string,
  keyStore: () => WindowsKeyStore,
): Promise<{
  profileId?: string;
  crypto: ProfileCryptoService | null;
}> {
  await recoverEncryptionMigration(root);
  const manifest = await readManifest(root);
  if (!manifest) {
    return {
      profileId: DEFAULT_PROFILE_ID,
      crypto: ProfileCryptoService.createPlain(DEFAULT_PROFILE_ID),
    };
  }
  const metadata = loadCryptoProfileMetadataFromManifest(manifest);
  if (!metadata) {
    // Malformed manifest: let the repository surface the exact recovery error.
    return { crypto: null };
  }
  if (metadata.mode === "encrypted") {
    return {
      profileId: metadata.profileId,
      crypto: new ProfileCryptoService({
        metadata,
        keyStore: keyStore(),
      }),
    };
  }
  return {
    profileId: metadata.profileId,
    crypto: ProfileCryptoService.createPlain(metadata.profileId),
  };
}

async function readManifest(root: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function defaultRepositoryFactory(
  services: RuntimeServices,
): Promise<DesktopRepositoryAccess> {
  const root = path.join(services.ensureUserDataRoot(), REPOSITORY_SEGMENT);
  await services.ensureCrypto();
  const repository = new FileDesktopHistoryRepository({
    root,
    actorId: ACTOR_ID,
    deduplicateContent: true,
    thumbnailGenerator: createDesktopThumbnailGenerator(
      (dataUrl) => nativeImage.createFromDataURL(dataUrl),
      (filePath) => nativeImage.createFromPath(filePath),
    ),
    ...(services.cryptoProfileId
      ? { profileId: services.cryptoProfileId }
      : {}),
    ...(services.crypto ? { cryptoProfile: services.crypto } : {}),
  });
  return repository;
}

/** Directory of the bundled main script (the production build is ESM). */
function mainModuleDir(): string {
  return path.dirname(fileURLToPath(import.meta.url));
}

/**
 * Default renderer document. APP_URL may name a development server directory
 * or an HTML entry; installed builds load Settings beside the bundled main.
 */
export function resolveAppUrl(): string {
  const configured = process.env.APP_URL;
  if (configured) {
    const base = new URL(configured);
    if (!base.pathname.endsWith("/") && !base.pathname.endsWith(".html")) {
      base.pathname += "/";
    }
    return new URL("settings.html", base).href;
  }
  return pathToFileURL(path.resolve(mainModuleDir(), "settings.html")).href;
}

/** The bundled CommonJS preload lives separately from the ESM main script. */
function resolvePreloadPath(): string | undefined {
  const folder = process.env.DESKTOP_PRELOAD_FOLDER;
  const extension = process.env.DESKTOP_PRELOAD_EXTENSION;
  if (!folder || !extension) return undefined;
  return path.resolve(mainModuleDir(), folder, `electron-preload${extension}`);
}

function resolveTrayIcon(): NativeImage {
  return nativeImage.createFromPath(
    path.resolve(mainModuleDir(), "icons", "icon.png"),
  );
}

export function createWindow(
  url: string,
  options: BrowserWindowConstructorOptions,
  onCreated?: (window: BrowserWindow) => void,
): BrowserWindow {
  const preload = resolvePreloadPath();
  const window = new BrowserWindow({
    ...options,
    webPreferences: {
      ...(preload ? { preload } : {}),
      ...(options.webPreferences ?? {}),
      // Security posture is forced last: callers cannot weaken it.
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Privileged windows never leave the app document: the preload bridge (and
  // its IPC authorization) must not reach foreign content.
  const document = appDocument(url);
  const stayInApp = (event: { preventDefault(): void }, target: string) => {
    if (appDocument(target) !== document) event.preventDefault();
  };
  window.webContents.on("will-navigate", (event, target) =>
    stayInApp(event, target),
  );
  window.webContents.on("will-redirect", (event, target) =>
    stayInApp(event, target),
  );
  window.webContents.on("will-attach-webview", (event) =>
    event.preventDefault(),
  );
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  void window.loadURL(url);
  onCreated?.(window);
  return window;
}

/** A renderer URL without its hash route: the app document it belongs to. */
function appDocument(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.search = "";
    return parsed.href.replace(/\/$/, "");
  } catch {
    return "";
  }
}

function defaultOverlaysComponent(services: RuntimeServices): RuntimeComponent {
  const requireAppUrl = resolveAppUrl;
  return {
    start: async () => {
      const appUrl = requireAppUrl();

      // Tray-first: no window at startup. Settings opens on demand.
      services.settingsWindow = createSettingsWindowController({
        createWindow: () =>
          createWindow(
            new URL("settings.html#/desktop-settings", appUrl).href,
            {
              width: 900,
              height: 760,
              useContentSize: true,
              show: false,
              title: "ClipBoard Manager — Impostazioni",
              // Settings is kept prepared in the background for a quick open.
              // Avoid background page throttling while its first render runs.
              webPreferences: { backgroundThrottling: false },
            },
            (window) => {
              services.ipcWindows.settings = window;
              services.observeSettingsWindow?.(window);
              if (process.env.DEBUGGING) {
                window.webContents.openDevTools();
              } else {
                window.webContents.on("devtools-opened", () => {
                  window.webContents.closeDevTools();
                });
              }
            },
          ),
      });

      // Each overlay loads its own renderer entry. Existing route fragments
      // continue to identify the surfaces to the desktop E2E harness.
      const settings = services.ensureSettings();
      services.tooltipWindow = createTooltipWindowController({
        createWindow: () =>
          createWindow(
            new URL("tooltip.html#/tooltip", appUrl).href,
            {
              width: DEFAULT_TOOLTIP_SIZE.width,
              height: DEFAULT_TOOLTIP_SIZE.height,
              minWidth: MIN_TOOLTIP_SIZE.width,
              minHeight: MIN_TOOLTIP_SIZE.height,
              show: false,
              frame: false,
              resizable: true,
              skipTaskbar: true,
              alwaysOnTop: true,
              backgroundColor: "#11131a",
              // The hidden overlay prepares the next session; keep it live.
              webPreferences: { backgroundThrottling: false },
            },
            (window) => {
              services.ipcWindows.tooltip = window;
            },
          ),
        getDisplays: overlayDisplaysFor,
        getSettings: () => settings.getDesktopSettings(),
        isDragActive: async () => {
          const window = services.ipcWindows.tooltip;
          if (!window || isDestroyed(window)) return false;
          return await window.webContents.executeJavaScript(
            'Boolean(document.getElementById("clipboard-manager-tooltip-host")?.shadowRoot?.querySelector("[data-clip-drag-active=\\"true\\"]"))',
          ) === true;
        },
        saveBounds: async (displayId, bounds) => {
          const current = await settings.getDesktopSettings();
          await settings.updateDesktopSettings({
            tooltipBoundsByDisplay: {
              ...current.tooltipBoundsByDisplay,
              [displayId]: bounds,
            },
          });
        },
        onHidden: () => services.announceOverlay("tooltip"),
      });
      services.tooltipWindow.start();

      services.armoryWindow = createArmoryWindowController({
        createWindow: () =>
          createWindow(
            new URL("armory.html#/armory", appUrl).href,
            {
              width: ARMORY_WINDOW_SIZES.standard.width,
              height: ARMORY_WINDOW_SIZES.standard.height,
              show: false,
              frame: false,
              resizable: false,
              skipTaskbar: true,
              alwaysOnTop: true,
              transparent: true,
              webPreferences: { backgroundThrottling: false },
            },
            (window) => {
              services.ipcWindows.armory = window;
            },
          ),
        getDisplays: overlayDisplaysFor,
        // A locked encrypted profile cannot read shared settings: the HUD
        // still opens (locked state) at the standard size.
        getSettings: async () => ({
          ...(await settings.getDesktopSettings()),
          armorySize: await settings
            .getSharedSettings()
            .then((shared) => shared.armorySize, () => "standard" as const),
        }),
        onHidden: () => services.announceOverlay("quick-armory"),
      });
      services.armoryWindow.start();
      services.flushSettingsRequest();
    },
    stop: async () => {
      services.tooltipWindow?.dispose();
      services.tooltipWindow = null;
      services.armoryWindow?.dispose();
      services.armoryWindow = null;
      services.settingsWindow?.dispose();
      services.settingsWindow = null;
      services.ipcWindows = {};
    },
  };
}

/**
 * Shortcut/tray entry point: the coordinator captures the target before the
 * overlay can take focus. Without a paste runtime the overlay still opens.
 */
function openOverlay(
  services: RuntimeServices,
  surface: OverlaySurface,
): Promise<void> {
  const coordinator = services.pasteRuntime?.coordinator;
  const opening = coordinator
    ? surface === "tooltip"
      ? coordinator.openTooltip()
      : coordinator.openArmory()
    : Promise.resolve(
        surface === "tooltip"
          ? services.overlayController.showTooltip()
          : services.overlayController.showArmory(),
      );
  return opening.catch(() => {
    console.error(
      surface === "tooltip"
        ? "OVERLAY_TOOLTIP_OPEN_FAILED"
        : "OVERLAY_ARMORY_OPEN_FAILED",
    );
  });
}

function overlayToggle(
  services: RuntimeServices,
  surface: OverlaySurface,
): () => Promise<void> {
  return createOverlayToggle({
    isVisible: () => isOverlayVisible(services, surface),
    open: () => openOverlay(services, surface),
    hide: () =>
      surface === "tooltip"
        ? services.overlayController.hideTooltip()
        : services.overlayController.hideArmory(),
  });
}

/** Snapshot the tray reflects: watcher, sync, and crypto state. */
async function readTrayState(services: RuntimeServices): Promise<TrayState> {
  const [surface, sync, crypto] = await Promise.all([
    services.ensureSettings().getDesktopSettings(),
    syncStatusController(services).getStatus(),
    services.cryptoController.getStatus(),
  ]);
  return {
    watcherPaused: surface.watcherPaused,
    sync,
    crypto: { mode: crypto.mode, locked: crypto.locked },
  };
}

function toggleWatcherPause(services: RuntimeServices): Promise<void> {
  const settings = services.ensureSettings();
  return settings
    .getDesktopSettings()
    .then((latest) =>
      settings.updateDesktopSettings({
        watcherPaused: latest.watcherPaused === false,
      }),
    )
    .then(
      () => undefined,
      () => console.error("WATCHER_TOGGLE_FAILED"),
    );
}

function defaultTrayComponent(services: RuntimeServices): RuntimeComponent {
  let unsubscribe: (() => void) | undefined;
  return {
    start: async () => {
      const controller = createTrayController({
        createTray: () => {
          const tray = new Tray(resolveTrayIcon());
          return {
            setContextMenu: (template) =>
              tray.setContextMenu(Menu.buildFromTemplate(template)),
            setToolTip: (text) => tray.setToolTip(text),
            destroy: () => tray.destroy(),
          };
        },
        getState: () => readTrayState(services),
        actions: {
          openTooltip: () => void openOverlay(services, "tooltip"),
          openArmory: () => void openOverlay(services, "quick-armory"),
          toggleWatcher: () => void toggleWatcherPause(services),
          lock: () =>
            void services.cryptoController.lock().catch(() => undefined),
          openSettings: () => void services.overlayController.openSettings(),
          quit: () => app.quit(),
        },
      });
      services.trayController = controller;
      unsubscribe = services
        .ensureSettings()
        .onSettingsChanged(() => void controller.refresh());
      await controller.start();
    },
    stop: async () => {
      unsubscribe?.();
      unsubscribe = undefined;
      services.trayController?.stop();
      services.trayController = null;
    },
  };
}

/**
 * Windows login item. Registered from the persisted `launchAtLogin` setting
 * (default on) and updated when it changes; development builds never
 * register the bare Electron binary.
 */
function applyLaunchAtLogin(enabled: boolean): void {
  if (!app.isPackaged || process.platform !== "win32") return;
  // Fixed Run value name: build/installer.nsh removes exactly this value on uninstall.
  app.setLoginItemSettings({ openAtLogin: enabled, name: "ClipBoard Manager" });
}

function defaultShortcutsComponent(
  services: RuntimeServices,
): RuntimeComponent {
  let unsubscribe: (() => void) | undefined;
  let stopped = false;
  let observeSettingsWindow: ((window: BrowserWindow) => void) | null = null;
  return {
    start: async () => {
      stopped = false;
      const settings = services.ensureSettings();
      const manager = createGlobalShortcutManager({
        port: {
          register: (accelerator, handler) =>
            globalShortcut.register(accelerator, handler),
          unregister: (accelerator) => globalShortcut.unregister(accelerator),
        },
        handlers: {
          toggleTooltip: services.toggleOverlay.tooltip,
          toggleArmory: services.toggleOverlay["quick-armory"],
          pauseWatcher: () => void toggleWatcherPause(services),
          ...Object.fromEntries(QUICK_PASTE_SHORTCUT_ACTIONS.map((action, index) => [
            action, () => {
              void (async () => {
                const repository = requireRepository(services);
                const [snapshot, slots] = await Promise.all([
                  repository.getCatalogSnapshot(), repository.getQuickSlots(),
                ]);
                const item = resolveQuickPasteItem(snapshot.entries, slots, index + 1);
                if (item) {
                  services.ensurePasteController();
                  await services.pasteRuntime?.pasteController.pasteForeground(item.id);
                }
              })().catch(() => undefined);
            },
          ])) as Record<typeof QUICK_PASTE_SHORTCUT_ACTIONS[number], () => void>,
        },
      });
      services.shortcutManager = manager;

      const reportConflicts = (conflicts: ShortcutConflict[]): void => {
        if (conflicts.length === 0) return;
        services.diagnostics.record({ code: "SHORTCUT_CONFLICT", conflicts });
      };
      observeSettingsWindow = (window) => {
        const isCurrent = (): boolean =>
          !stopped &&
          !services.isShuttingDown &&
          services.ipcWindows.settings === window &&
          !window.isDestroyed();
        const onBlur = (): void => {
          if (!isCurrent() || window.isFocused()) return;
          reportConflicts(manager.setSuspended(false));
        };
        window.on("focus", () => {
          if (isCurrent()) manager.setSuspended(true);
        });
        window.on("blur", onBlur);
        window.on("closed", () => {
          if (services.ipcWindows.settings !== window) return;
          delete services.ipcWindows.settings;
          if (stopped || services.isShuttingDown) return;
          reportConflicts(manager.setSuspended(false));
        });
        // The hidden startup-prepared window is not focused and must keep the
        // configured shortcuts active. This also covers an already focused
        // Settings window when the component starts.
        if (isCurrent() && window.isFocused()) manager.setSuspended(true);
      };
      services.observeSettingsWindow = observeSettingsWindow;

      const existingSettingsWindow = services.ipcWindows.settings;
      if (existingSettingsWindow) observeSettingsWindow(existingSettingsWindow);

      const current = await settings.getDesktopSettings();
      const initial = manager.apply(current.shortcuts);
      reportConflicts(initial.conflicts);
      settings.setShortcutGate((next) => manager.apply(next));
      applyLaunchAtLogin(current.launchAtLogin);
      unsubscribe = settings.onSettingsChanged((next, previous) => {
        if (next.launchAtLogin !== previous.launchAtLogin) {
          applyLaunchAtLogin(next.launchAtLogin);
        }
      });
    },
    stop: async () => {
      stopped = true;
      unsubscribe?.();
      unsubscribe = undefined;
      if (services.observeSettingsWindow === observeSettingsWindow) {
        services.observeSettingsWindow = null;
      }
      observeSettingsWindow = null;
      services.settings?.setShortcutGate(null);
      services.shortcutManager?.unregisterAll();
      services.shortcutManager = null;
    },
  };
}

/** Paste/copy outcomes feed diagnostics as codes only, never content. */
function recordingPasteController(
  services: RuntimeServices,
  paste: DesktopPasteController,
): DesktopPasteController {
  const record = (
    code: string,
    surface: string,
    result: PasteResult,
  ): PasteResult => {
    services.diagnostics.record({
      code,
      surface,
      status: result.status,
      adapter: result.adapter,
      copied: result.copied,
      injected: result.injected,
      ...(result.diagnosticCode
        ? { diagnosticCode: result.diagnosticCode }
        : {}),
    });
    return result;
  };
  return {
    paste: async (request) =>
      record("paste", request.source, await paste.paste(request)),
    copy: async (request) =>
      record("copy", request.source, await paste.copy(request)),
    copyItems: async (request) =>
      record("copy-items", request.source, await paste.copyItems(request)),
    pasteItems: async (request) => {
      if (!paste.pasteItems) throw new Error("PASTE_UNAVAILABLE");
      return record("paste", request.source, await paste.pasteItems(request));
    },
  };
}

type IpcSurface = "tooltip" | "armory" | "settings";
const C = DESKTOP_IPC_CHANNELS;

/**
 * Exactly the channels each surface's renderer calls (IPC sender
 * authorization, least privilege). Kept in lockstep with the renderer
 * clients: DesktopTooltipShell / desktop-surface-client (Tooltip),
 * desktop-armory-client / armory-entry (Armory), DesktopSettingsPage (Settings).
 */
const SURFACE_IPC: Record<IpcSurface, ReadonlySet<DesktopIpcChannel>> = {
  tooltip: new Set<DesktopIpcChannel>([
    C.historyQuery,
    C.historyGetPayload,
    C.historyGetThumbnail,
    C.historyStartImageDrag,
    C.historyGetLinkPreview,
    C.historyGetAppIcon,
    C.historySetOcrText,
    C.historyReplaceContent,
    C.historyAddDerivedImage,
    C.historySetSnippetTag,
    C.historyGetBySnippetTag,
    C.historyGetFileAvailability,
    C.historyDeleteItems,
    C.historyRestoreDelete,
    C.historySetPinned,
    C.historyUpdateLanguage,
    C.historyGetQuickSlots,
    C.historyAssignQuickSlot,
    C.historyRemoveQuickSlot,
    C.settingsGetShared,
    C.settingsUpdateShared,
    C.settingsGetDesktop,
    C.settingsUpdateDesktop,
    C.pasteExecute,
    C.clipboardCopyItem,
    C.clipboardCopyItems,
    C.clipboardPasteItems,
    C.shellOpenLink,
    C.overlayHideTooltip,
    C.tooltipSetPreviewOpen,
    C.overlayGetState,
    C.overlayOpenSettings,
    C.cryptoGetStatus,
    C.cryptoUnlock,
    C.syncGetStatus,
  ]),
  armory: new Set<DesktopIpcChannel>([
    C.historyGetArmorySession,
    C.historyGetThumbnail,
    C.historyGetFileAvailability,
    C.pasteExecute,
    C.historyGetLinkPreview,
    C.historyGetAppIcon,
    C.overlayHideArmory,
    C.overlayGetState,
    C.settingsGetShared,
    C.syncGetStatus,
  ]),
  settings: new Set<DesktopIpcChannel>([
    C.historyQuery,
    C.historyRestoreDelete,
    C.historyGetQuickSlots,
    C.historyAssignQuickSlot,
    C.historyRemoveQuickSlot,
    C.settingsGetShared,
    C.settingsUpdateShared,
    C.settingsGetDesktop,
    C.settingsUpdateDesktop,
    C.settingsPickIgnoredAppExecutable,
    C.settingsGetIgnoredAppIcon,
    C.cryptoGetStatus,
    C.cryptoUnlock,
    C.cryptoLock,
    C.cryptoUnlockRecovery,
    C.cryptoRotatePassphrase,
    C.cryptoPrepareEncryption,
    C.cryptoEnableEncryption,
    C.cryptoResetPassphrase,
    C.settingsReset,
    C.historyClear,
    C.historyExport,
    C.historyImport,
    C.diagnosticsGet,
    C.diagnosticsExport,
    C.syncGetStatus,
    C.pairingGetState,
    C.pairingStart,
    C.pairingCancel,
    C.pairingApprove,
    C.pairingReject,
    C.pairingRevoke,
    C.onboardingGetState,
    C.onboardingComplete,
  ]),
};

/** Whether `surface` may send `payload` on `channel`; overlay state only for the caller's own overlay. */
export function surfaceMayInvoke(
  surface: IpcSurface,
  channel: DesktopIpcChannel,
  payload?: unknown,
): boolean {
  if (!SURFACE_IPC[surface].has(channel)) return false;
  if (channel !== C.overlayGetState) return true;
  const requested =
    payload !== null && typeof payload === "object"
      ? Reflect.get(payload, "surface")
      : undefined;
  return requested === (surface === "armory" ? "quick-armory" : "tooltip");
}

function defaultIpcComponent(services: RuntimeServices): RuntimeComponent {
  let imageDrag: ImageDragService | null = null;
  return {
    start: async () => {
      imageDrag = createImageDragService({
        root: path.join(services.ensureUserDataRoot(), "image-drag"),
        platform: process.platform,
        repository: {
          getPayload: (id) => requireRepository(services).getPayload(id),
          getThumbnail: (id) => requireRepository(services).getThumbnail(id),
        },
        fromBuffer: (bytes) => nativeImage.createFromBuffer(bytes),
        fromDataUrl: (dataUrl) => nativeImage.createFromDataURL(dataUrl),
        startDrag: (item) => {
          const window = services.ipcWindows.tooltip;
          if (!window || isDestroyed(window) || services.isShuttingDown)
            throw new Error("IMAGE_DRAG_UNAVAILABLE");
          window.webContents.startDrag(item);
        },
      });
      await imageDrag.initialize();
      const controllers: DesktopIpcControllers = {
        imageDrag,
        history:
          services.historyController ?? createHistoryController(services),
        settings: services.ensureSettings(),
        paste: recordingPasteController(
          services,
          services.pasteController ?? services.ensurePasteController(),
        ),
        overlays: services.overlayController,
        crypto: services.cryptoController,
        sync: syncStatusController(services),
        pairing: {
          getState: () => services.ensurePairing().state(),
          start: () => services.ensurePairing().startPairing(),
          cancel: async () => services.ensurePairing().cancelPairing(),
          approve: async (pairingId) => {
            await services.ensurePairing().approve(pairingId);
            return services.ensurePairing().state();
          },
          reject: async (pairingId) => {
            await services.ensurePairing().reject(pairingId);
            return services.ensurePairing().state();
          },
          revoke: async (pairingId) => {
            await services.ensurePairing().revoke(pairingId);
            return services.ensurePairing().state();
          },
        },
        shell: createShellController(services),
        diagnostics: {
          snapshot: () => services.diagnostics.snapshot(),
          export: () => services.diagnostics.export(),
        },
        onboarding: {
          getState: async () => {
            const userData = services.ensureUserDataRoot();
            let state = await readOnboardingState(userData);
            // A browser paired later (from Settings) completes a postponed pairing.
            if (
              state?.browserPairing === "postponed" &&
              (await pairedBrowsers(services)) > 0
            ) {
              state = { ...state, browserPairing: "paired" };
              await writeOnboardingState(userData, state);
            }
            const desktop = await services
              .ensureSettings()
              .getDesktopSettings();
            return {
              // Phase B runs for profiles created by first-run setup until completed.
              active: state !== null && state.completedAt === null,
              completedAt: state?.completedAt ?? null,
              browserPairing: state?.browserPairing ?? "pending",
              profileMode:
                services.crypto?.mode === "encrypted" ? "encrypted" : "plain",
              launchAtLogin: desktop.launchAtLogin,
              shortcuts: { ...desktop.shortcuts },
              shortcutConflicts: (
                services.shortcutManager?.conflicts() ?? []
              ).map(({ action }) => action),
              directPaste: await services.probeDirectPaste(),
            };
          },
          complete: async (browserPairing) => {
            if (
              browserPairing === "paired" &&
              (await pairedBrowsers(services)) === 0
            )
              throw new Error("NOT_PAIRED");
            await writeOnboardingState(services.ensureUserDataRoot(), {
              version: 1,
              completedAt: Date.now(),
              browserPairing,
            });
          },
        },
      };
      services.registration = registerDesktopIpcHandlers(
        controllers,
        (event, channel, payload) => {
          const sender = event?.sender;
          if (
            !sender ||
            (event.senderFrame && event.senderFrame !== sender.mainFrame)
          )
            return false;
          const { tooltip, armory, settings } = services.ipcWindows;
          const surface =
            tooltip && !isDestroyed(tooltip) && tooltip.webContents === sender
              ? "tooltip"
              : armory && !isDestroyed(armory) && armory.webContents === sender
                ? "armory"
                : settings &&
                    !isDestroyed(settings) &&
                    settings.webContents === sender
                  ? "settings"
                  : null;
          // Defense in depth behind the navigation lock: the sender still shows the app document.
          if (
            surface === null ||
            appDocument(sender.getURL()) !==
              appDocument(new URL(`${surface}.html`, resolveAppUrl()).href)
          )
            return false;
          return surfaceMayInvoke(surface, channel, payload);
        },
      );
    },
    stop: async () => {
      services.registration?.dispose();
      services.registration = null;
      await imageDrag?.stop();
      imageDrag = null;
    },
  };
}

/**
 * Creates the single-writer desktop runtime. Overrides replace lifecycle
 * components only; the service layer stays the composition root's property.
 */
export function createAppRuntime(
  overrides: AppRuntimeOverrides = {},
): AppRuntime {
  const services = createRuntimeServices();
  services.keyStore = () =>
    overrides.keyStore ??
    createWindowsKeyStore({ platform: process.platform, safeStorage });
  const runtimeSuppression =
    overrides.pasteRuntime?.suppression ?? createWriteSuppression();
  const runtimeFingerprint =
    overrides.pasteRuntime?.fingerprint ?? createKeyedFingerprint(randomUUID());
  const pasteRuntimePorts: AppRuntimePastePorts = overrides.pasteRuntime ?? {
    adapter:
      overrides.targetAdapter ??
      (process.platform === "win32"
        ? createWindowsKeystrokeAdapter({ onDiagnostic: (event) => services.diagnostics.record(event) })
        : COPY_ONLY_TARGET_ADAPTER),
    suppression: runtimeSuppression,
    fingerprint: runtimeFingerprint,
    createWatcher({ suppression, fingerprint }) {
      const settings = services.ensureSettings();
      return createClipboardWatcher({
        clipboard,
        // Captures commit through the single writer and announce the new
        // revision like any other mutation, so open overlays refresh live.
        repository: {
          transact: async (commands) => {
            const commit = await requireRepository(services).transact(
              await identifyAddedItems(services, commands),
            );
            prefetchCommittedLinkPreviews(services, commit);
            announceHistoryMutation(services, commit, false);
            if (commands.some((command) => command.type === "add" && command.item.type === "image")) {
              void (async () => {
                if (!(await requireRepository(services).getSharedSettings()).ocrEnabled) return;
                const snapshot = await requireRepository(services).getCatalogSnapshot();
                for (const id of commit.mutation.ids) {
                  const entry = snapshot.entries.find((item) => item.id === id);
                  if (entry?.type === "image" && entry.ocrText === undefined) services.ocrQueue.enqueue(id);
                }
              })().catch(() => undefined);
            }
            return commit;
          },
          getSharedSettings: () =>
            requireRepository(services).getSharedSettings(),
        },
        settings,
        suppression,
        fingerprint,
        ...(process.platform === "win32" ? { nativeReader: createWindowsClipboardReader() } : {}),
        onActivation: (listener) => {
          app.on("browser-window-focus", listener);
          return () => app.off("browser-window-focus", listener);
        },
      });
    },
  };
  // Capability, not a live capture: during onboarding the foreground is this
  // app's own Settings window, which the paste path excludes by design.
  services.pendingLegacyHome = null;
  let migrating: Promise<MigrationOutcome | { status: "locked" }> | null = null;
  services.runLegacyMigration = (homeDir) => {
    migrating ??= (async () => {
      if (services.crypto?.mode === "encrypted" && services.crypto.locked) {
        // Retried by the next successful unlock.
        services.pendingLegacyHome = homeDir;
        return { status: "locked" as const };
      }
      services.pendingLegacyHome = null;
      const outcome = await migrateLegacyHistory({
        homeDir,
        importItems: (items) => importClips(services, items),
      });
      if (outcome.status !== "none") {
        services.diagnostics.record({
          code:
            outcome.status === "migrated"
              ? "LEGACY_HISTORY_MIGRATED"
              : `LEGACY_HISTORY_${outcome.code}`,
          ...(outcome.status === "migrated" ? { count: outcome.imported } : {}),
        });
      }
      return outcome;
    })().finally(() => {
      migrating = null;
    });
    return migrating;
  };
  services.probeDirectPaste = async () =>
    pasteRuntimePorts.adapter !== COPY_ONLY_TARGET_ADAPTER;
  services.ensurePasteController = () => {
    if (!services.pasteRuntime) {
      services.pasteRuntime = createPasteRuntimeComposition({
        adapter: pasteRuntimePorts.adapter,
        clipboard: createElectronPasteClipboard(),
        suppression: pasteRuntimePorts.suppression,
        fingerprint: pasteRuntimePorts.fingerprint,
        overlays: {
          showTooltip: () => services.overlayController.showTooltip(),
          showArmory: () => services.overlayController.showArmory(),
          // A paste hides its overlay and reactivates the target itself.
          hideTooltip: () => services.tooltipWindow?.hide(),
          hideArmory: () => services.armoryWindow?.hide(),
        },
        settings: services.ensureSettings(),
        resolvePayload: (itemId) =>
          requireRepository(services).getPayload(itemId),
        // Electron's top-level windows (overlays, main, tray menu) belong to
        // the browser process, so its pid identifies "our own" foreground.
        excludedProcessIds: [process.pid],
        onPasteWarmupChange: (surface) => services.announceOverlay(surface),
        activeOverlay: () =>
          isOverlayVisible(services, "tooltip")
            ? "tooltip"
            : isOverlayVisible(services, "quick-armory")
              ? "quick-armory"
              : null,
        createWatcher:
          overrides.watcher === undefined
            ? pasteRuntimePorts.createWatcher
            : undefined,
      });
    }
    services.pasteController = services.pasteRuntime.pasteController;
    return services.pasteController;
  };

  const COMPONENT_ORDER = [
    "repository",
    "cryptoSettings",
    "queryMutation",
    "paste",
    // Before IPC/Settings: shortcut edits are gated from the first request.
    "shortcuts",
    "ipc",
    "overlays",
    "tray",
    "watcher",
    "sync",
  ] as const;

  const repositoryFactory =
    overrides.repository ?? (async () => defaultRepositoryFactory(services));

  const factories: Record<
    (typeof COMPONENT_ORDER)[number],
    RuntimeComponentFactory
  > = {
    // First lifecycle component: startup opens the single-writer repository
    // here; the one reverse-order shutdown loop closes it last.
    repository: (): RuntimeComponent => ({
      start: async () => {
        const repository =
          (await repositoryFactory()) as DesktopRepositoryAccess;
        services.repository = repository;
        try {
          await repository.open();
        } catch (error) {
          // A locked encrypted profile is a valid running state: overlays show
          // the unlock form and the repository opens lazily after unlock.
          if (!(
            error instanceof ProfileCryptoError &&
            error.code === "PROFILE_LOCKED"
          )) {
            throw error;
          }
        }
      },
      stop: async () => {
        await closeRepository();
      },
    }),
    cryptoSettings:
      overrides.cryptoSettings ??
      ((): RuntimeComponent => ({
        start: async () => {
          // Attach the crypto/settings service layer.
          services.ensureSettings();
        },
        stop: async () => {
          services.settings = null;
        },
      })),
    queryMutation:
      overrides.queryMutation ??
      ((): RuntimeComponent => ({
        start: async () => {
          services.historyController = createHistoryController(services);
        },
        stop: async () => {
          services.historyController = null;
          services.clearLinkPreviewCache = null;
          services.prefetchLinkPreview = null;
          services.clearAppIconCache?.();
          services.clearAppIconCache = null;
        },
      })),
    paste: async (): Promise<RuntimeComponent> => {
      const overridden = overrides.paste ? await overrides.paste() : undefined;
      return {
        start: async () => {
          if (overridden) await overridden.start();
          else services.ensurePasteController();
        },
        stop: async () => {
          await services.pasteRuntime?.stop();
          services.pasteController = null;
          services.pasteRuntime = null;
          if (overridden) await overridden.stop();
        },
      };
    },
    ipc:
      overrides.ipc ?? ((): RuntimeComponent => defaultIpcComponent(services)),
    overlays:
      overrides.overlays ??
      ((): RuntimeComponent => defaultOverlaysComponent(services)),
    tray:
      overrides.tray ??
      ((): RuntimeComponent => defaultTrayComponent(services)),
    watcher:
      overrides.watcher ??
      ((): RuntimeComponent => {
        let watcher: PasteRuntimeWatcher | undefined;
        return {
          start: async () => {
            watcher =
              services.pasteRuntime?.watcher ??
              pasteRuntimePorts.createWatcher({
                suppression: pasteRuntimePorts.suppression,
                fingerprint: pasteRuntimePorts.fingerprint,
              });
            await watcher.prepare?.();
            watcher.start();
          },
          stop: async () => {
            watcher?.stop();
            watcher = undefined;
            await services.ocrQueue.stop();
          },
        };
      }),
    shortcuts:
      overrides.shortcuts ??
      ((): RuntimeComponent => defaultShortcutsComponent(services)),
    sync:
      overrides.sync ??
      ((): RuntimeComponent => defaultSyncComponent(services)),
  };

  let state: "idle" | "starting" | "running" | "stopping" = "idle";
  const started: RuntimeComponent[] = [];
  let startPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;

  async function closeRepository(): Promise<void> {
    if (!services.repository) return;
    const closing = services.repository.close();
    services.repository = null;
    await closing;
    services.clearLinkPreviewCache?.();
    // The master key never outlives the runtime.
    services.crypto?.lock();
  }

  /**
   * The single reverse-order shutdown loop. The repository is pushed as the
   * first component, so this always awaits its close/flush last.
   */
  async function shutdown(): Promise<void> {
    services.isShuttingDown = true;
    for (let index = started.length - 1; index >= 0; index -= 1) {
      await started[index]!.stop();
    }
    started.length = 0;
    services.pasteController = null;
    services.pasteRuntime = null;
  }

  async function runStart(): Promise<void> {
    services.isShuttingDown = false;
    try {
      for (const name of COMPONENT_ORDER) {
        const component = await factories[name]();
        // Register before start so a partial initialization is torn down.
        started.push(component);
        await component.start();
      }
      // IPC registration and runtime services now exist, so the hidden
      // Settings renderer can initialize without blocking visible startup UI.
      services.settingsWindow?.prepare();
      state = "running";
    } catch (error) {
      await shutdown();
      state = "idle";
      throw error;
    }
  }

  return {
    start(): Promise<void> {
      if (state !== "idle") {
        throw new Error(`Cannot start the desktop runtime while ${state}`);
      }
      state = "starting";
      const operation = runStart();
      const tracked = operation.finally(() => {
        if (startPromise === tracked) startPromise = null;
      });
      startPromise = tracked;
      return tracked;
    },

    stop(): Promise<void> {
      if (state === "idle") return Promise.resolve();
      if (stopPromise) return stopPromise;

      const operation = (async () => {
        if (state === "starting" && startPromise) {
          try {
            await startPromise;
          } catch {
            return;
          }
        }
        if (state !== "running") return;
        state = "stopping";
        try {
          await shutdown();
        } finally {
          state = "idle";
        }
      })();
      const tracked = operation.finally(() => {
        if (stopPromise === tracked) stopPromise = null;
      });
      stopPromise = tracked;
      return tracked;
    },

    openSettings(): void {
      services.requestSettings();
    },

    openTooltip: () => openOverlay(services, "tooltip"),
    openArmory: () => openOverlay(services, "quick-armory"),
    toggleOverlay: (surface) => services.toggleOverlay[surface](),
    trayMenu: () => services.trayController?.currentMenu() ?? [],

    migrateLegacyHistory: (homeDir) => services.runLegacyMigration(homeDir),

    recordDiagnostic: (event) => services.diagnostics.record(event),

    isRunning: () => state !== "idle",
  };
}
