import { createQuickPasteCommandHandler } from "./quick-paste-commands";
import { createBridge } from "#q-app/bex/background";
import browser, { type Storage, type Runtime } from "webextension-polyfill";
import { BrowserHistoryRepository } from "./browser-history-repository";
import { BrowserQuickSlotRepository } from "./browser-quick-slot-repository";
import { HistoryQueryService } from "./history-query-service";
import { HistoryQueryScheduler } from "./history-query-scheduler";
import { ThumbnailService } from "./thumbnail-service";
import { createHistoryMessageHandler } from "./history-background-messages";
import { createBrowserLinkPreviewService } from "./link-preview-service";
import { createOcrQueue } from "../src/shared/ocr-queue";
import { createBrowserOcrRecognizer } from "./ocr-recognizer";
import type { HistoryStorageArea } from "./history-repository";
import {
  createQuickArmoryHistoryInvalidation,
  createQuickArmoryMessageHandler,
} from "./quick-armory-background-messages";
import { CLIPBOARD_MESSAGES } from "../src/shared/clipboard-messages";
import type { HistoryMutation } from "../src/shared/history-repository";
import {
  createDefaultUserSettings,
  normalizeUserSettings,
} from "../src/shared/data-contracts";
import { NATIVE_HOST_NAME, type NativeClientKind } from "../src/shared/native-protocol";
import { APP_VERSION } from "../src/shared/version";
import { createNativeHostBridge, type NativePortLike } from "./native-host-bridge";
import { createBrowserSync, type BrowserSync } from "./browser-sync";
import { createBrowserClipIdentity } from "./clip-identity";
import { mergeSharedSettings, splitUserSettings } from "../src/shared/desktop-settings";
import {
  createIndexedDbIdentityStore,
  createKeySessionManager,
  type KeySessionManager,
  type KeyValueSlot,
  type StoredDesktopPairing,
} from "./key-session";

const bridge = createBridge({ debug: false });
const historySubscribers = new Set<number>();
const quickArmorySubscribers = new Set<number>();
const historyPanelPorts = new Set<Runtime.Port>();
browser.runtime.onConnect.addListener((port) => {
  if (port.name !== "history-panel") return;
  historyPanelPorts.add(port);
  port.onDisconnect.addListener(() => historyPanelPorts.delete(port));
});

function notifyHistoryPanelPorts(message: unknown): void {
  for (const port of historyPanelPorts) {
    try {
      port.postMessage(message);
    } catch {
      historyPanelPorts.delete(port);
    }
  }
}

type NativeMessagingRuntime = {
  connectNative?(application: string): NativePortLike;
  lastError?: { message?: string };
  getBrowserInfo?(): unknown;
};

function getNativeMessagingRuntime(): NativeMessagingRuntime | null {
  const extensionGlobals = globalThis as typeof globalThis & {
    browser?: { runtime?: NativeMessagingRuntime };
    chrome?: { runtime?: NativeMessagingRuntime };
  };
  const runtimes = [
    extensionGlobals.browser?.runtime,
    extensionGlobals.chrome?.runtime,
    browser.runtime as NativeMessagingRuntime,
  ];
  return (
    runtimes.find((runtime) => typeof runtime?.connectNative === "function") ??
    null
  );
}

const browserLocalStorage: HistoryStorageArea = {
  async get(keys) {
    return browser.storage.local.get(keys);
  },
  async set(values) {
    await browser.storage.local.set(values);
  },
  async remove(keys) {
    await browser.storage.local.remove(keys);
  },
};
const initialUserSettings = createDefaultUserSettings();
let historyRetentionSettings = {
  historyLimit: initialUserSettings.historyLimit,
  retentionDays: initialUserSettings.retentionDays,
};
let historyRetentionSettingsVersion = 0;
const historySettingsReadiness = loadSettings()
  .then((settings) => {
    if (historyRetentionSettingsVersion !== 0) return;
    historyRetentionSettings = {
      historyLimit: settings.historyLimit,
      retentionDays: settings.retentionDays,
    };
  })
  .catch((error) => {
    console.warn("BEX: Failed to load initial history retention settings:", error);
  });

// Content-derived clip ids (Sync Conflict Rule 3); a key change renames clips.
const clipIdentity = createBrowserClipIdentity({
  storage: browserLocalStorage,
  onKeyChanged: async (identify) => {
    const { mutation } = await repository.rekey(identify);
    await applyPendingRenames();
    if (!mutation) return;
    historyQueryService.invalidate(mutation.revision);
    await broadcastHistoryInvalidated(mutation);
  },
});
const repository = new BrowserHistoryRepository(browserLocalStorage, {
  loadRetentionSettings: async () => {
    await historySettingsReadiness;
    return { ...historyRetentionSettings };
  },
  identify: clipIdentity.identify,
});
const quickSlots = new BrowserQuickSlotRepository(browserLocalStorage);
const historyQueryService = new HistoryQueryService(repository);
const historyQueryScheduler = new HistoryQueryScheduler((request) =>
  historyQueryService.query(request),
);
const thumbnailService = new ThumbnailService(repository);
const ocrQueue = createOcrQueue({
  recognizer: createBrowserOcrRecognizer(),
  enabled: async () => {
    if (!(await loadSettings()).ocrEnabled) return false;
    const state = await keySession?.state();
    return !state || state.status !== "paired" || nativeHostBridge.status().profile !== "encrypted" || state.session === "open";
  },
  exists: async (id) => (await repository.getCatalogSnapshot()).entries.some((entry) => entry.id === id && entry.type === "image"),
  getImage: async (id) => {
    const payload = await repository.getPayload(id);
    return payload?.type === "image" ? payload.content : null;
  },
  setOcrText: async (id, text) => {
    const mutation = await repository.setOcrText(id, text);
    historyQueryService.invalidate(mutation.revision);
    await broadcastHistoryInvalidated(mutation);
  },
});
const sessionArea = Reflect.get(browser.storage, "session") as Storage.StorageArea | undefined;
const linkPreviewSessionStorage = sessionArea
  ? {
      get: (key: string) => sessionArea.get(key),
      set: (values: Record<string, unknown>) => sessionArea.set(values),
      remove: (keys: string | string[]) => sessionArea.remove(keys),
      getAll: () => sessionArea.get(null),
    }
  : undefined;
const linkPreviewService = createBrowserLinkPreviewService({
  repository,
  loadSettings,
  ...(linkPreviewSessionStorage ? { storage: linkPreviewSessionStorage } : {}),
});

const reconcileQuickArmoryHistory = createQuickArmoryHistoryInvalidation({
  repository,
  quickSlots,
  onInvalidated: notifyQuickArmorySubscribers,
});

const handleQuickArmoryMessage = createQuickArmoryMessageHandler({
  repository,
  quickSlots,
  loadSettings,
  onHistoryMutation: async (mutation) => {
    historyQueryService.invalidate(mutation.revision);
    await broadcastHistoryInvalidated(mutation);
  },
  onSlotsChanged: notifyQuickArmorySubscribers,
});

const handleHistoryMessage = createHistoryMessageHandler({
  repository,
  queryService: historyQueryService,
  scheduler: historyQueryScheduler,
  thumbnailService,
  onMutation: broadcastHistoryInvalidated,
  // Never awaited: the commit and its invalidation go out at once, and a
  // preview read for this clip waits for the capture instead.
  onLinkCaptured: (itemId, context) => {
    void linkPreviewService.captureOnLinkCaptured(itemId, context);
  },
});

void Promise.all([repository.initialize(), historySettingsReadiness])
  .then(() => applyPendingRenames())
  .then(() => pruneStoredHistory("startup-prune"))
  .then(() => scheduleSync(0))
  .catch((error) => {
    console.error("BEX: Failed to initialize history retention:", error);
  });

async function loadSettings() {
  const result = await browser.storage.sync.get("settings");
  return normalizeUserSettings(result.settings, createDefaultUserSettings());
}


/** Sync after local changes settle: diff into the outbox, then relay. */
let browserSync: BrowserSync | null = null;
let syncTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleSync(delayMs = 300): void {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    void browserSync
      ?.reconcileLocal()
      .then(() => browserSync?.sync())
      .catch((error: unknown) => console.warn("BEX: sync deferred:", error instanceof Error ? error.message : "error"));
  }, delayMs);
}

function notifyQuickArmorySubscribers(): void {
  scheduleSync();
  notifyHistoryPanelPorts({ type: CLIPBOARD_MESSAGES.quickArmoryInvalidated });
  for (const tabId of [...quickArmorySubscribers]) {
    browser.tabs
      .sendMessage(tabId, { type: CLIPBOARD_MESSAGES.quickArmoryInvalidated })
      .catch(() => quickArmorySubscribers.delete(tabId));
  }
}

async function pruneStoredHistory(
  reason: "startup-prune" | "settings-change",
): Promise<void> {
  const mutation = await repository.prune(reason);
  if (!mutation) return;
  historyQueryService.invalidate(mutation.revision);
  await broadcastHistoryInvalidated(mutation);
}

/** Quick Slots follow clips renamed to their content id (recapture, rekey). */
async function applyPendingRenames(): Promise<void> {
  const renames = await repository.pendingRenames();
  if (renames.length === 0) return;
  await quickSlots.rename(renames);
  await repository.clearPendingRenames(renames);
}

async function broadcastHistoryInvalidated(
  mutation: HistoryMutation,
): Promise<void> {
  // Before slot reconciliation would drop the renamed ids.
  await applyPendingRenames();
  const snapshot = await reconcileQuickArmoryHistory(mutation);
  const data = {
    revision: mutation.revision,
    reason: mutation.reason,
    ids: mutation.ids,
  };
  browser.runtime
    .sendMessage({ type: CLIPBOARD_MESSAGES.historyInvalidated, data })
    .catch(() => undefined);
  notifyHistoryPanelPorts({
    type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated,
    data: { revision: mutation.revision, reason: mutation.reason },
  });
  for (const tabId of [...historySubscribers]) {
    browser.tabs
      .sendMessage(tabId, {
        type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated,
        data: { revision: mutation.revision, reason: mutation.reason },
      })
      .catch(() => historySubscribers.delete(tabId));
  }

  // New images, captured here, edited, or arriving through sync, get their thumbnails.
  if (mutation.reason === "add" || mutation.reason === "native-sync" || mutation.reason === "replace-content") {
    for (const id of mutation.ids) {
      const entry = snapshot.entries.find((value) => value.id === id);
      if (entry?.type === "image" && entry.thumbnailState === "pending")
        void thumbnailService.getOrCreate(id);
      if (mutation.reason === "add" && entry?.type === "image" && entry.ocrText === undefined && (await loadSettings()).ocrEnabled)
        ocrQueue.enqueue(id);
    }
  }
  // Local changes go to the desktop; remote ones were merged already. Clips
  // dropped by local retention are forgotten, not sent as deletions.
  if (mutation.reason !== "native-sync") {
    if (mutation.retentionDroppedIds?.length) void browserSync?.forgetLocally(mutation.retentionDroppedIds);
    scheduleSync();
  }
}

function nativeClientKind(): NativeClientKind {
  if (typeof (browser.runtime as NativeMessagingRuntime).getBrowserInfo === "function") {
    return "firefox";
  }
  return / Edg\//.test(globalThis.navigator?.userAgent ?? "") ? "edge" : "chrome";
}

/** Firefox exposes the port's disconnect reason as `port.error`. */
function portErrorMessage(port: unknown): string | undefined {
  if (typeof port !== "object" || port === null || !("error" in port)) return undefined;
  const { error } = port;
  if (typeof error !== "object" || error === null || !("message" in error)) return undefined;
  return typeof error.message === "string" ? error.message : undefined;
}

/** One key in a storage area (JSON-serializable values only). */
function storageSlot<T>(area: Storage.StorageArea, key: string): KeyValueSlot<T> {
  return {
    get: async () => ((await area.get(key))[key] as T | undefined) ?? null,
    set: async (value) => {
      await area.set({ [key]: value });
    },
    remove: async () => {
      await area.remove(key);
    },
  };
}

// Assigned right below; the bridge only calls back after connecting.
let keySession: KeySessionManager | null = null;
let desktopLive = false;

/**
 * Versioned native relay: handshake, reconnects, and the
 * desktop events that end a key session.
 */
const nativeHostBridge = createNativeHostBridge({
  connect: () => {
    const runtime = getNativeMessagingRuntime();
    if (!runtime?.connectNative) throw new Error("NATIVE_MESSAGING_UNAVAILABLE");
    return runtime.connectNative(NATIVE_HOST_NAME);
  },
  hello: { client: { kind: nativeClientKind(), extensionVersion: APP_VERSION } },
  // Reading lastError marks it handled (no "Unchecked runtime.lastError").
  readDisconnectError: (port) => getNativeMessagingRuntime()?.lastError?.message ?? portErrorMessage(port),
  onStatus: (status) => {
    console.info(`BEX: native relay ${status.sync}${status.lastError ? ` (${status.lastError})` : ""}`);
    // Reconnected: a lock or revocation may have been missed, so the key is
    // dropped and requested again; while connected, a STATUS after unlock opens it.
    const reconnected = status.sync === "live" && !desktopLive;
    desktopLive = status.sync === "live";
    if (reconnected) void keySession?.refreshSession().catch(() => undefined);
    else if (desktopLive) void keySession?.openSession().catch(() => undefined);
    if (desktopLive) scheduleSync();
  },
  onMessage: (message) => {
    // Desktop locked or a pairing was revoked: the session key must go.
    if (message.type === "LOCK") void keySession?.clearSession();
    // Operations the desktop committed, pushed live.
    if (message.type === "PUSH_OPERATIONS") void browserSync?.receive(message.operations).catch(() => undefined);
  },
});

keySession = createKeySessionManager({
  bridge: nativeHostBridge,
  identities: createIndexedDbIdentityStore(),
  pairing: storageSlot<StoredDesktopPairing>(browser.storage.local, "native-pairing:v1"),
  browserLabel: { chrome: "Chrome", edge: "Edge", firefox: "Firefox", probe: "Browser" }[nativeClientKind()],
  // A newly opened session unblocks encrypted sync and fixes the clip-id key;
  // unpairing returns to the plain-profile key.
  onChanged: (state) => {
    if (state.status === "paired" && state.session !== "open") void ocrQueue.stop();
    if (state.session === "open") {
      void (async () => {
        const masterKey = keySession?.sessionKey();
        const profileId = await keySession?.profileId();
        try {
          if (masterKey && profileId) await clipIdentity.adopt({ profileId, masterKey });
        } finally {
          masterKey?.fill(0);
        }
        scheduleSync(0);
      })().catch(() => undefined);
    } else if (state.status === "unpaired") {
      void clipIdentity.adopt(null).catch(() => undefined);
    }
  },
});

browserSync = createBrowserSync({
  storage: browserLocalStorage,
  history: repository,
  slots: quickSlots,
  settings: {
    getShared: async () => splitUserSettings(await loadSettings()).shared,
    applyShared: async (patch) => {
      const current = await loadSettings();
      const shared = mergeSharedSettings(splitUserSettings(current).shared, patch);
      await browser.storage.sync.set({ settings: { ...current, ...shared } });
    },
  },
  bridge: nativeHostBridge,
  keys: {
    sessionKey: () => keySession?.sessionKey() ?? null,
    profileId: async () => (await keySession?.profileId()) ?? null,
  },
  onRemoteApplied: ({ mutation, slotsChanged }) => {
    if (mutation) {
      historyQueryService.invalidate(mutation.revision);
      void broadcastHistoryInvalidated(mutation);
    }
    if (slotsChanged) notifyQuickArmorySubscribers();
  },
});
// Catch up with the desktop periodically; an alarm also wakes a suspended worker.
browser.alarms.create("clipboard-sync", { periodInMinutes: 1 });
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "clipboard-sync") scheduleSync(0);
});

browser.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "sync" || !changes.settings) return;
  const settings = normalizeUserSettings(
    changes.settings.newValue,
    createDefaultUserSettings(),
  );
  historyRetentionSettingsVersion += 1;
  historyRetentionSettings = {
    historyLimit: settings.historyLimit,
    retentionDays: settings.retentionDays,
  };
  if (!settings.linkPreviews) linkPreviewService.clearCache();
  if (!settings.ocrEnabled) void ocrQueue.stop();
  void pruneStoredHistory("settings-change").catch((error) => {
    console.error("BEX: Failed to apply history retention settings:", error);
  });
  scheduleSync();
});

nativeHostBridge.start();
// The worker is being terminated: the session key goes with it (zeroed first).
browser.runtime.onSuspend?.addListener(() => {
  keySession?.stop();
  void ocrQueue.stop();
});

const handleQuickPasteCommand = createQuickPasteCommandHandler({
  getCatalogSnapshot: () => repository.getCatalogSnapshot(),
  getSlots: () => quickSlots.list(),
  getPayload: (id) => repository.getPayload(id),
  paste: async (payload) => {
    const tabs = await browser.tabs.query({ active: true, currentWindow: true });
    const tabId = tabs[0]?.id;
    if (tabId !== undefined) await browser.tabs.sendMessage(tabId, {
      type: "paste-to-active", data: { content: payload.content, type: payload.type, copyFallback: true },
    });
  },
});

browser.commands.onCommand.addListener((command) => {
  if (/^paste-item-[1-9]$/.test(command)) {
    void handleQuickPasteCommand(command).catch(() => undefined);
  } else if (command === "toggle-tooltip") {
    void browser.tabs
      .query({ active: true, currentWindow: true })
      .then((tabs) => {
        if (tabs[0]?.id)
          return browser.tabs
            .sendMessage(tabs[0].id, { type: "toggle-tooltip" })
            .catch(() => undefined);
        return undefined;
      });
  } else if (command === "toggle-armory") {
    void browser.tabs
      .query({ active: true, currentWindow: true })
      .then((tabs) => {
        const tabId = tabs[0]?.id;
        return tabId
          ? browser.tabs
              .sendMessage(tabId, { type: "quick-armory:toggle" })
              .catch(() => undefined)
          : undefined;
      });
  }
});

if (typeof chrome !== "undefined" && chrome.runtime) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const type = typeof message === "string" ? message : message?.type;
    if (
      type === CLIPBOARD_MESSAGES.historyInvalidated ||
      type === CLIPBOARD_MESSAGES.quickArmoryInvalidated
    )
      return false;

    const respond = async () => {
      if (type === CLIPBOARD_MESSAGES.queryHistory) {
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") historySubscribers.add(tabId);
      }
      if (type === CLIPBOARD_MESSAGES.unsubscribeTooltip) {
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") historySubscribers.delete(tabId);
      }
      if (type === CLIPBOARD_MESSAGES.subscribeQuickArmory) {
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") quickArmorySubscribers.add(tabId);
      }
      if (type === CLIPBOARD_MESSAGES.unsubscribeQuickArmory) {
        const tabId = sender.tab?.id;
        if (typeof tabId === "number") quickArmorySubscribers.delete(tabId);
      }

      const quickArmoryResponse = await handleQuickArmoryMessage(
        typeof message === "string" ? { type: message } : message,
      );
      if (quickArmoryResponse !== null) return quickArmoryResponse;
      if (type === CLIPBOARD_MESSAGES.getLinkPreview) {
        const itemId = message.data?.id;
        const preview =
          typeof itemId === "string" && itemId.trim() && itemId.length <= 512
            ? await linkPreviewService.getPreview(itemId)
            : null;
        return { success: true, preview };
      }

      const historyResponse = await handleHistoryMessage(
        typeof message === "string" ? { type: message } : message,
        sender,
      );
      if (historyResponse !== null) return historyResponse;

      if (type === "paste-to-active") {
        const tabs = await browser.tabs.query({
          active: true,
          currentWindow: true,
        });
        const tabId = tabs[0]?.id;
        if (!tabId) return { success: false, data: [], error: "No active tab" };
        try {
          const response = (await browser.tabs.sendMessage(tabId, {
            type: "paste-to-active",
            data: { content: message.data?.content, type: message.data?.type },
          })) as { success?: boolean; error?: string } | undefined;
          return response?.success
            ? { success: true, data: [] }
            : { success: false, data: [], error: response?.error || "Paste failed" };
        } catch {
          // No content script in the active tab (browser pages, store, PDFs).
          return { success: false, data: [], error: "Active tab cannot receive paste" };
        }
      }

      if (type === CLIPBOARD_MESSAGES.getNativeStatus) {
        return { success: true, status: nativeHostBridge.status() };
      }
      if (keySession) {
        if (type === CLIPBOARD_MESSAGES.nativePairingState) {
          return { success: true, state: await keySession.state() };
        }
        if (type === CLIPBOARD_MESSAGES.nativePair) {
          const code = typeof message.data?.code === "string" ? message.data.code : "";
          if (!/^[0-9A-Za-z]{8}$/.test(code.trim())) return { success: false, error: "INVALID_CODE" };
          return { success: true, state: await keySession.pair(code) };
        }
        if (type === CLIPBOARD_MESSAGES.nativePairConfirm) {
          return { success: true, state: await keySession.confirm() };
        }
        if (type === CLIPBOARD_MESSAGES.nativeUnpair) {
          return { success: true, state: await keySession.unpair() };
        }
      }

      if (type === "open-url") {
        if (message.data?.url)
          await browser.tabs.create({ url: message.data.url });
        return { success: true, data: [] };
      }
      return null;
    };

    respond()
      .then((response) => {
        if (response !== null) sendResponse(response);
      })
      .catch((error) => {
        console.error("BEX Background: Message failed:", type, error);
        sendResponse({ success: false, data: [], error: String(error) });
      });
    return true;
  });
}
