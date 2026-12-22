// Mock delle API WebExtension per modalità SPA/debug
// Permette di testare l'UI dell'estensione senza buildare e ricaricarla nel browser
import {
  createDefaultUserSettings,
  isOcrText,
  normalizeSnippetTag,
  normalizeUserSettings,
} from "../shared/data-contracts";
import { clipIdFor, PLAIN_CLIP_ID_KEY } from "../shared/clip-identity";
import { SNIPPET_TAG_CONFLICT_ERROR } from "../shared/surface-client";
import { CLIPBOARD_MESSAGES } from "../shared/clipboard-messages";
import { isDerivedImageDataUrl } from "../shared/derived-image";
import { buildQuickArmorySession } from "../shared/quick-armory";
import {
  createHistoryCatalogEntry,
  type HistoryCatalogSnapshot,
} from "../shared/history-repository";
import {
  isQuickSlotItemId,
  isQuickSlotNumber,
  type QuickSlot,
  type QuickSlotNumber,
} from "../shared/quick-slots";
import {
  addHistoryItem,
  deleteHistoryItems,
  replaceHistory,
  restoreHistoryItems,
  setHistoryItemPinned,
  updateHistoryItemLanguage,
} from "../shared/history-engine";
import type { ClipboardItem } from "../shared/types";
import { HistoryQueryService } from "../../src-bex/history-query-service";
import { ThumbnailService } from "../../src-bex/thumbnail-service";
import type { HistoryPayload, HistoryThumbnail, HistoryThumbnailState } from "../shared/history-repository";

const MOCK_QUICK_SLOT_STORAGE_KEY = "mock_local_quick_armory_slots";

function createMockStorage(area: "local" | "sync") {
  const prefix = `mock_${area}_`;

  function get(keys: string | string[] | Record<string, any> | null) {
    const result: any = {};
    if (keys === null) {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && key.startsWith(prefix)) {
          const realKey = key.slice(prefix.length);
          try {
            result[realKey] = JSON.parse(localStorage.getItem(key)!);
          } catch {
            result[realKey] = localStorage.getItem(key);
          }
        }
      }
    } else if (typeof keys === "string") {
      const raw = localStorage.getItem(prefix + keys);
      result[keys] = raw ? JSON.parse(raw) : undefined;
    } else if (Array.isArray(keys)) {
      for (const key of keys) {
        const raw = localStorage.getItem(prefix + key);
        result[key] = raw ? JSON.parse(raw) : undefined;
      }
    } else {
      for (const key of Object.keys(keys)) {
        const raw = localStorage.getItem(prefix + key);
        result[key] = raw !== null ? JSON.parse(raw) : keys[key];
      }
    }
    return result;
  }

  return {
    get(
      keys: string | string[] | Record<string, any> | null,
      callback?: (result: any) => void,
    ) {
      const result = get(keys);
      if (callback) {
        setTimeout(() => callback(result), 0);
        return;
      }
      return Promise.resolve(result);
    },
    set(items: Record<string, any>, callback?: () => void) {
      const changes: Record<string, { oldValue?: any; newValue?: any }> = {};
      for (const [key, value] of Object.entries(items)) {
        const previous = localStorage.getItem(prefix + key);
        changes[key] = {
          ...(previous === null
            ? {}
            : { oldValue: parseStorageValue(previous) }),
          newValue: value,
        };
        localStorage.setItem(prefix + key, JSON.stringify(value));
      }
      if (callback) {
        setTimeout(() => {
          mockStorageOnChangedListeners.forEach((cb) => cb(changes, area));
          callback();
        }, 0);
        return;
      }
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          mockStorageOnChangedListeners.forEach((cb) => cb(changes, area));
          resolve();
        }, 0);
      });
    },
    remove(keys: string | string[], callback?: () => void) {
      const keyArr = Array.isArray(keys) ? keys : [keys];
      const changes: Record<string, { oldValue?: any; newValue?: any }> = {};
      for (const key of keyArr) {
        const previous = localStorage.getItem(prefix + key);
        if (previous !== null)
          changes[key] = { oldValue: parseStorageValue(previous) };
        localStorage.removeItem(prefix + key);
      }
      if (callback) {
        setTimeout(() => {
          if (Object.keys(changes).length)
            mockStorageOnChangedListeners.forEach((cb) => cb(changes, area));
          callback();
        }, 0);
        return;
      }
      return new Promise<void>((resolve) => {
        setTimeout(() => {
          if (Object.keys(changes).length)
            mockStorageOnChangedListeners.forEach((cb) => cb(changes, area));
          resolve();
        }, 0);
      });
    },
  };
}

function parseStorageValue(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const mockStorageOnChangedListeners: Array<
  (changes: any, areaName: string) => void
> = [];

const mockStorage = {
  local: createMockStorage("local"),
  sync: createMockStorage("sync"),
  onChanged: {
    addListener(callback: (changes: any, areaName: string) => void) {
      mockStorageOnChangedListeners.push(callback);
    },
    removeListener(callback: (changes: any, areaName: string) => void) {
      const idx = mockStorageOnChangedListeners.indexOf(callback);
      if (idx !== -1) mockStorageOnChangedListeners.splice(idx, 1);
    },
  },
};

type MockRuntimeMessageListener = (
  message: any,
  sender: any,
  sendResponse: any,
) => void | boolean;

const mockRuntimeOnMessageListeners: MockRuntimeMessageListener[] = [];
const mockHistoryPanelListeners = new Set<(message: unknown) => void>();

function notifyHistoryPanels(message: unknown): void {
  for (const listener of mockHistoryPanelListeners) listener(message);
}
let mockQuickArmorySubscribed = false;
let mockHistoryRevision = 0;
let mockUndoToken = 0;
const mockHistoryTombstones = new Map<string, ClipboardItem[]>();
/** Content replacements awaiting Undo: the original clip and its replacement id. */
const mockReplacementTombstones = new Map<
  string,
  { original: ClipboardItem; replacementId: string }
>();

function currentItems(): ClipboardItem[] {
  return replaceHistory(
    JSON.parse(localStorage.getItem("mock_local_items") || "[]"),
  );
}

const mockThumbnails = new Map<string, HistoryThumbnail>();
const mockThumbnailStates = new Map<string, { state: HistoryThumbnailState; retryAt?: number }>();
const mockDerivedIndexes = new Map<string, unknown>();
let mockMediaRevision = 0;
const mockHistoryRepository = {
  async getCatalogSnapshot(): Promise<HistoryCatalogSnapshot> {
    return {
      schemaVersion: 2, revision: mockHistoryRevision, mediaRevision: mockMediaRevision,
      entries: currentItems().map((item) => {
        const thumbnail = mockThumbnailStates.get(item.id);
        return {
          ...createHistoryCatalogEntry(item, { thumbnailState: thumbnail?.state }),
          ...(thumbnail?.retryAt ? { thumbnailRetryAt: thumbnail.retryAt } : {}),
        };
      }),
    };
  },
  async getPayload(id: string): Promise<HistoryPayload | null> {
    const item = currentItems().find((entry) => entry.id === id);
    return item
      ? { id, type: item.type, content: item.content, ...(item.files ? { files: item.files } : {}) }
      : null;
  },
  async getThumbnail(id: string) {
    return mockThumbnails.get(id) || null;
  },
  async *streamTextPayloads() {
    for (const item of currentItems()) {
      if (item.type !== "image") yield { id: item.id, text: item.content };
    }
  },
  async getDerivedIndex(version: string) {
    return mockDerivedIndexes.get(version) ?? null;
  },
  async putDerivedIndex(version: string, value: unknown) {
    mockDerivedIndexes.set(version, value);
  },
  async saveThumbnail(value: Omit<HistoryThumbnail, "mediaRevision">) {
    const thumbnail = { ...value, mediaRevision: ++mockMediaRevision };
    mockThumbnails.set(value.id, thumbnail);
    mockThumbnailStates.set(value.id, { state: "ready" });
    return thumbnail;
  },
  async setThumbnailState(id: string, state: HistoryThumbnailState, retryAt?: number) {
    mockThumbnailStates.set(id, { state, retryAt });
    return this.getCatalogSnapshot();
  },
};
const mockHistoryQueries = new HistoryQueryService(mockHistoryRepository);
const mockThumbnailService = new ThumbnailService(mockHistoryRepository);

function readQuickSlots(): QuickSlot[] {
  const stored = JSON.parse(
    localStorage.getItem(MOCK_QUICK_SLOT_STORAGE_KEY) || "[]",
  ) as unknown;
  if (!Array.isArray(stored)) return [];

  const usedSlots = new Set<QuickSlotNumber>();
  const usedItemIds = new Set<string>();
  return stored
    .flatMap((value) => {
      if (!value || typeof value !== "object") return [];
      const entry = value as { slot?: unknown; itemId?: unknown };
      if (
        !isQuickSlotNumber(entry.slot) ||
        !isQuickSlotItemId(entry.itemId) ||
        usedSlots.has(entry.slot) ||
        usedItemIds.has(entry.itemId)
      )
        return [];
      usedSlots.add(entry.slot);
      usedItemIds.add(entry.itemId);
      return [{ slot: entry.slot, itemId: entry.itemId }];
    })
    .sort((left, right) => left.slot - right.slot);
}

function persistQuickSlots(slots: QuickSlot[]): void {
  localStorage.setItem(MOCK_QUICK_SLOT_STORAGE_KEY, JSON.stringify(slots));
}

function resolveQuickArmorySession() {
  const settings = normalizeUserSettings(
    JSON.parse(localStorage.getItem("mock_sync_settings") || "null"),
    createDefaultUserSettings(),
  );
  const snapshot: HistoryCatalogSnapshot = {
    schemaVersion: 2,
    revision: mockHistoryRevision,
    mediaRevision: 0,
    entries: currentItems().map((item) => createHistoryCatalogEntry(item)),
  };
  return buildQuickArmorySession({
    snapshot,
    slots: readQuickSlots(),
    mode: settings.armoryMode,
    historyLimit: settings.armoryHistoryLimit,
    colorCategory: settings.colorCategory,
  });
}

function reconcileQuickArmorySlots(): boolean {
  const current = readQuickSlots();
  const validIds = new Set(currentItems().map((item) => item.id));
  const next = current.filter((entry) => validIds.has(entry.itemId));
  if (sameQuickSlots(current, next)) return false;
  persistQuickSlots(next);
  return true;
}

function sameQuickSlots(
  left: readonly QuickSlot[],
  right: readonly QuickSlot[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.slot === right[index].slot &&
        entry.itemId === right[index].itemId,
    )
  );
}

function notifyQuickArmorySubscribers(): void {
  notifyHistoryPanels({ type: CLIPBOARD_MESSAGES.quickArmoryInvalidated });
  if (!mockQuickArmorySubscribed) return;
  const message = { type: CLIPBOARD_MESSAGES.quickArmoryInvalidated };
  for (const listener of [...mockRuntimeOnMessageListeners]) {
    if (listener !== handleMockClipboardMessage)
      listener(message, {}, () => undefined);
  }
}

function subscribeQuickArmoryContext(): void {
  mockQuickArmorySubscribed = true;
}

function unsubscribeQuickArmoryContext(): void {
  mockQuickArmorySubscribed = false;
}

const mockRuntime = {
  id: "spa-mock-extension-id",
  getURL(path: string) {
    return path;
  },
  lastError: null,
  connect(options: { name: string }) {
    const listeners = new Set<(message: unknown) => void>();
    const disconnectListeners = new Set<() => void>();
    const dispatch = (message: unknown) => {
      for (const listener of listeners) listener(message);
    };
    if (options.name === "history-panel") mockHistoryPanelListeners.add(dispatch);
    return {
      name: options.name,
      onMessage: {
        addListener: (listener: (message: unknown) => void) => { listeners.add(listener); },
        removeListener: (listener: (message: unknown) => void) => { listeners.delete(listener); },
      },
      onDisconnect: {
        addListener: (listener: () => void) => { disconnectListeners.add(listener); },
        removeListener: (listener: () => void) => { disconnectListeners.delete(listener); },
      },
      disconnect() {
        mockHistoryPanelListeners.delete(dispatch);
        for (const listener of [...disconnectListeners]) listener();
        listeners.clear();
        disconnectListeners.clear();
      },
    };
  },
  sendMessage(message: any, callback?: (response: any) => void) {
    setTimeout(() => {
      let handled = false;
      for (const listener of mockRuntimeOnMessageListeners) {
        const result = listener(message, {}, (response: any) => {
          handled = true;
          callback?.(response);
        });
        if (result === true) {
          // Async response expected
          handled = true;
          break;
        }
      }
      if (!handled) {
        callback?.({ success: false, error: "No handler" });
      }
    }, 0);
  },
  onMessage: {
    addListener(callback: MockRuntimeMessageListener) {
      mockRuntimeOnMessageListeners.push(callback);
    },
    removeListener(callback: MockRuntimeMessageListener) {
      const idx = mockRuntimeOnMessageListeners.indexOf(callback);
      if (idx !== -1) mockRuntimeOnMessageListeners.splice(idx, 1);
    },
  },
  connectNative() {
    return {
      onMessage: { addListener() {}, removeListener() {} },
      onDisconnect: { addListener() {}, removeListener() {} },
      postMessage() {},
      disconnect() {},
    };
  },
};

const mockTabs = {
  create(options: { url?: string }, callback?: (tab: any) => void) {
    if (options.url) {
      window.open(options.url, "_blank");
    }
    callback?.({ id: 1, url: options.url });
  },
  query(queryInfo: any, callback?: (tabs: any[]) => void) {
    callback?.([{ id: 1, url: window.location.href, active: true }]);
  },
  sendMessage(tabId: number, message: any, callback?: (response: any) => void) {
    callback?.({ success: false });
  },
};

interface MockCommand {
  name: string;
  shortcut: string;
  description?: string;
}

const mockCommands = {
  onCommand: {
    addListener() {},
    removeListener() {},
  },
  getAll(callback?: (commands: MockCommand[]) => void): Promise<MockCommand[]> | void {
    const commands: MockCommand[] = [
      {
        name: "_execute_action",
        shortcut: "Ctrl+Shift+Y",
        description: "Open ClipBoard Manager popup",
      },
      {
        name: "toggle-tooltip",
        shortcut: "Ctrl+Shift+V",
        description: "Toggle clipboard tooltip on focused input",
      },
      {
        name: "toggle-armory",
        shortcut: "Ctrl+Shift+K",
        description: "Toggle Quick Armory",
      },
    ];
    if (callback) setTimeout(() => callback(commands), 0);
    else return Promise.resolve(commands);
  },
  update(details: { name: string; shortcut: string }, callback?: () => void) {
    if (callback) setTimeout(callback, 0);
    return Promise.resolve();
  },
  reset(name: string, callback?: () => void) {
    if (callback) setTimeout(callback, 0);
    return Promise.resolve();
  },
};

// Install mock on window
if (typeof window !== "undefined") {
  Object.assign(window, {
    chrome: {
      storage: mockStorage,
      runtime: mockRuntime,
      tabs: mockTabs,
      commands: mockCommands,
    },
  });
}

// Seed demo data if empty
function seedDemoData() {
  const existing = localStorage.getItem("mock_local_items");
  if (!existing) {
    const demoItems = [
      {
        id: "demo-1",
        timestamp: Date.now() - 1000 * 60 * 5,
        type: "text",
        content: "Hello world! This is a demo clipboard item.",
        isPinned: true,
        source: "extension",
        searchableText: "hello world! this is a demo clipboard item.",
      },
      {
        id: "demo-2",
        timestamp: Date.now() - 1000 * 60 * 30,
        type: "link",
        content: "https://github.com/lorenzo-clipboard/clipboard-manager",
        isPinned: false,
        source: "extension",
        searchableText:
          "https://github.com/lorenzo-clipboard/clipboard-manager",
      },
      {
        id: "demo-3",
        timestamp: Date.now() - 1000 * 60 * 60 * 2,
        type: "code",
        content:
          'const greeting = "Hello, developer!";\nconsole.log(greeting);',
        language: "javascript",
        isPinned: false,
        source: "extension",
        searchableText:
          'const greeting = "hello, developer!"; console.log(greeting);',
      },
      {
        id: "demo-4",
        timestamp: Date.now() - 1000 * 60 * 60 * 24,
        type: "text",
        content:
          "Meeting notes:\n- Review PRs\n- Update documentation\n- Deploy to staging",
        isPinned: false,
        source: "extension",
        searchableText:
          "meeting notes: - review prs - update documentation - deploy to staging",
      },
      {
        id: "demo-5",
        timestamp: Date.now() - 1000 * 60 * 60 * 48,
        type: "code",
        content:
          "function fibonacci(n) {\n  if (n <= 1) return n;\n  return fibonacci(n - 1) + fibonacci(n - 2);\n}",
        language: "javascript",
        isPinned: false,
        source: "extension",
        searchableText:
          "function fibonacci(n) { if (n <= 1) return n; return fibonacci(n - 1) + fibonacci(n - 2); }",
      },
    ];
    localStorage.setItem("mock_local_items", JSON.stringify(demoItems));
  }

  const existingSettings = localStorage.getItem("mock_sync_settings");
  if (!existingSettings) {
    const defaultSettings = createDefaultUserSettings();
    localStorage.setItem("mock_sync_settings", JSON.stringify(defaultSettings));
  }
}

// Register built-in message handlers for clipboard operations
function handleMockClipboardMessage(
  message: any,
  sender: any,
  sendResponse: any,
) {
  const type = typeof message === "string" ? message : message.type;
  if (type === CLIPBOARD_MESSAGES.getLinkPreview) {
    sendResponse({ success: true, preview: null });
    return true;
  }
  if (type === CLIPBOARD_MESSAGES.queryHistory ||
      type === CLIPBOARD_MESSAGES.getHistoryPayload ||
      type === CLIPBOARD_MESSAGES.getHistoryThumbnail) {
    const response = type === CLIPBOARD_MESSAGES.queryHistory
      ? mockHistoryQueries.query(message.data)
      : type === CLIPBOARD_MESSAGES.getHistoryPayload
        ? mockHistoryQueries.getPayload(message.data?.id)
        : mockThumbnailService.getOrCreate(message.data?.id);
    void response.then(sendResponse, () => sendResponse({ success: false, error: "History unavailable" }));
    return true;
  }
  const commitHistoryMutation = (
    items: ClipboardItem[],
    reason:
      | "add"
      | "delete"
      | "restore"
      | "pin"
      | "update-language"
      | "update-ocr"
      | "update-snippet"
      | "replace-content"
      | "replace",
    ids: string[],
    extra: Record<string, unknown> = {},
  ) => {
    localStorage.setItem("mock_local_items", JSON.stringify(items));
    const revision = ++mockHistoryRevision;
    mockHistoryQueries.invalidate(revision);
    mockDerivedIndexes.clear();
    for (const id of ids) {
      mockThumbnails.delete(id);
      mockThumbnailStates.delete(id);
    }
    reconcileQuickArmorySlots();
    notifyQuickArmorySubscribers();
    notifyHistoryPanels({
      type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated, data: { revision, reason },
    });
    sendResponse({
      success: true,
      revision,
      mutation: { revision, reason, ids, ...extra },
    });
  };

  if (type === CLIPBOARD_MESSAGES.addDerivedImage) {
    const dataUrl = message.data?.dataUrl;
    if (!isDerivedImageDataUrl(dataUrl) || Object.keys(message.data || {}).length !== 1) {
      sendResponse({ success: false, error: "INVALID_REQUEST" });
      return true;
    }
    const items = addHistoryItem(currentItems(), { type: "image", content: dataUrl, timestamp: Date.now(), source: "extension", isPinned: false });
    commitHistoryMutation(items, "add", items[0] ? [items[0].id] : []);
    return true;
  }
  if (type === CLIPBOARD_MESSAGES.add) {
    const items = addHistoryItem(currentItems(), message.data || {});
    commitHistoryMutation(items, "add", items[0] ? [items[0].id] : []);
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.delete) {
    const ids = message.data?.ids || [];
    const result = deleteHistoryItems(currentItems(), ids);
    const token = `mock-undo-${++mockUndoToken}`;
    mockHistoryTombstones.set(token, result.removed);
    commitHistoryMutation(result.items, "delete", ids, {
      undoToken: token,
      expiresAt: Date.now() + 6_000,
    });
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.restore) {
    const token = message.data?.token || "";
    const replacement = mockReplacementTombstones.get(token);
    if (replacement) {
      mockReplacementTombstones.delete(token);
      const { original, replacementId } = replacement;
      const items = currentItems().map((item) =>
        item.id === replacementId ? original : item,
      );
      persistQuickSlots(
        readQuickSlots().map((entry) =>
          entry.itemId === replacementId ? { ...entry, itemId: original.id } : entry,
        ),
      );
      const ids = replacementId === original.id ? [original.id] : [replacementId, original.id];
      commitHistoryMutation(items, "restore", ids, {
        replacement: { from: replacementId, to: original.id },
      });
      return true;
    }
    const restored = mockHistoryTombstones.get(token) || [];
    mockHistoryTombstones.delete(token);
    const items = restoreHistoryItems(currentItems(), restored);
    commitHistoryMutation(
      items,
      "restore",
      restored.map(({ id }) => id),
    );
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.setPinned) {
    const id = message.data?.id || "";
    const items = setHistoryItemPinned(
      currentItems(),
      id,
      message.data?.isPinned,
    );
    commitHistoryMutation(items, "pin", [id]);
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.updateLanguage) {
    const id = message.data?.id || "";
    const items = updateHistoryItemLanguage(
      currentItems(),
      id,
      message.data?.language || "",
    );
    commitHistoryMutation(items, "update-language", [id]);
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.setOcrText) {
    const id = message.data?.id;
    const text = message.data?.text;
    const items = currentItems();
    const target = items.find((item) => item.id === id);
    if (!target || target.type !== "image" || !isOcrText(text)) {
      sendResponse({ success: false, error: "INVALID_REQUEST" });
      return true;
    }
    commitHistoryMutation(
      items.map((item) => (item.id === id ? { ...item, ocrText: text } : item)),
      "update-ocr",
      [id],
    );
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.setSnippetTag) {
    const id = message.data?.id;
    const tag = message.data?.tag === null ? null : normalizeSnippetTag(message.data?.tag);
    const items = currentItems();
    const target = items.find((item) => item.id === id);
    // Snippets are text-like clips only; images and files never carry a tag.
    if (
      !target ||
      (tag === null && message.data?.tag !== null) ||
      (tag !== null && (target.type === "image" || target.type === "file"))
    ) {
      sendResponse({ success: false, error: "INVALID_REQUEST" });
      return true;
    }
    if (tag !== null && items.some((item) => item.id !== id && item.snippetTag === tag)) {
      sendResponse({ success: false, error: SNIPPET_TAG_CONFLICT_ERROR });
      return true;
    }
    commitHistoryMutation(
      items.map((item) => {
        if (item.id !== id) return item;
        const { snippetTag: _previous, ...rest } = item;
        return tag === null ? rest : { ...rest, snippetTag: tag };
      }),
      "update-snippet",
      [id],
    );
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.getItemBySnippetTag) {
    const tag = normalizeSnippetTag(message.data?.tag);
    sendResponse(
      tag === null
        ? { success: false, error: "INVALID_REQUEST" }
        : { success: true, item: currentItems().find((item) => item.snippetTag === tag) ?? null },
    );
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.replaceItemContent) {
    const id = message.data?.id;
    const content = message.data?.content;
    const original = currentItems().find((item) => item.id === id);
    // File clips are references: their content must stay the joined paths.
    if (!original || original.type === "file" || typeof content !== "string" || !content.trim()) {
      sendResponse({ success: false, error: "INVALID_REQUEST" });
      return true;
    }
    void clipIdFor(PLAIN_CLIP_ID_KEY, original.type, content).then((replacementId) => {
      const items = currentItems();
      if (replacementId !== id && items.some((item) => item.id === replacementId)) {
        sendResponse({ success: false, error: "Replacement content matches another clip" });
        return;
      }
      const { searchableText: _stale, ...kept } = original;
      persistQuickSlots(
        readQuickSlots().map((entry) =>
          entry.itemId === id ? { ...entry, itemId: replacementId } : entry,
        ),
      );
      const token = `mock-undo-${++mockUndoToken}`;
      mockReplacementTombstones.set(token, { original, replacementId });
      commitHistoryMutation(
        items.map((item) =>
          // The edited clip keeps its list slot among equal timestamps.
          item.id === id
            ? { ...kept, id: replacementId, content, positionId: original.positionId ?? id }
            : item,
        ),
        "replace-content",
        // Raw-different content can share the content id: the edit still lands and stays undoable.
        replacementId === id ? [id] : [id, replacementId],
        {
          replacement: { from: id, to: replacementId },
          undoToken: token,
          expiresAt: Date.now() + 6_000,
        },
      );
    });
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.replaceHistory) {
    const items = replaceHistory(message.data?.items || []);
    commitHistoryMutation(
      items,
      "replace",
      items.map(({ id }) => id),
    );
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.unsubscribeTooltip) {
    sendResponse({ success: true });
    return true;
  }

  if (
    type === CLIPBOARD_MESSAGES.getQuickArmorySession ||
    type === CLIPBOARD_MESSAGES.subscribeQuickArmory
  ) {
    if (type === CLIPBOARD_MESSAGES.subscribeQuickArmory)
      subscribeQuickArmoryContext();
    const session = resolveQuickArmorySession();
    sendResponse({ success: true, session, slots: session.slots });
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.getQuickSlots) {
    sendResponse({ success: true, slots: resolveQuickArmorySession().slots });
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.unsubscribeQuickArmory) {
    unsubscribeQuickArmoryContext();
    sendResponse({ success: true });
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.assignQuickSlot) {
    const slot = message.data?.slot;
    const itemId = message.data?.itemId;
    if (!isQuickSlotNumber(slot)) {
      sendResponse({ success: false, error: "Invalid quick slot" });
      return true;
    }
    if (
      !isQuickSlotItemId(itemId) ||
      !currentItems().some((item) => item.id === itemId)
    ) {
      sendResponse({
        success: false,
        error: "Clipboard item no longer exists",
      });
      return true;
    }

    const slots = readQuickSlots();
    const occupied = slots.find((entry) => entry.slot === slot);
    if (
      occupied &&
      occupied.itemId !== itemId &&
      message.data?.replace !== true
    ) {
      const session = resolveQuickArmorySession();
      sendResponse({
        success: false,
        error: "Quick slot is occupied",
        occupant: session.slots.find((entry) => entry.slot === slot),
        slots: session.slots,
      });
      return true;
    }

    const pinned = setHistoryItemPinned(currentItems(), itemId, true);
    localStorage.setItem("mock_local_items", JSON.stringify(pinned));
    persistQuickSlots(
      [
        ...slots.filter(
          (entry) => entry.slot !== slot && entry.itemId !== itemId,
        ),
        { slot, itemId },
      ].sort((left, right) => left.slot - right.slot),
    );
    reconcileQuickArmorySlots();
    mockHistoryRevision += 1;
    mockHistoryQueries.invalidate(mockHistoryRevision);
    notifyHistoryPanels({
      type: CLIPBOARD_MESSAGES.tooltipHistoryInvalidated, data: { revision: mockHistoryRevision },
    });
    notifyQuickArmorySubscribers();
    const session = resolveQuickArmorySession();
    sendResponse({ success: true, session, slots: session.slots });
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.removeQuickSlot) {
    const slot = message.data?.slot;
    if (!isQuickSlotNumber(slot)) {
      sendResponse({ success: false, error: "Invalid quick slot" });
      return true;
    }
    persistQuickSlots(readQuickSlots().filter((entry) => entry.slot !== slot));
    reconcileQuickArmorySlots();
    notifyQuickArmorySubscribers();
    const session = resolveQuickArmorySession();
    sendResponse({ success: true, session, slots: session.slots });
    return true;
  }

  if (type === CLIPBOARD_MESSAGES.quickArmoryInvalidated) {
    sendResponse({ success: true });
    return true;
  }

  if (type === "paste-to-active") {
    sendResponse({ success: true, data: [] });
    return true;
  }

  if (type === "open-url") {
    if (message.data?.url) window.open(message.data.url, "_blank");
    sendResponse({ success: true, data: [] });
    return true;
  }

  return false;
}

mockRuntime.onMessage.addListener(handleMockClipboardMessage);

seedDemoData();
