import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createClipboardStore, type ClipboardStore } from "../../../src/stores/clipboard";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import { replaceHistory } from "../../../src/shared/history-engine";
import type { ClipboardItem } from "../../../src/shared/types";
import type { QuickSlotView } from "../../../src/shared/quick-armory";

const mockSyncGet = vi.fn();
const mockSyncSet = vi.fn();
let mockHistory: ClipboardItem[] = [];
let mockRevision = 0;
let mockQuickSlots: QuickSlotView[] = [];
const mockRuntimeListeners: Function[] = [];
type MockQuickSlotResponse = {
  success: boolean;
  slots?: QuickSlotView[];
};
let mockQuickSlotResponder:
  | ((respond: (response: MockQuickSlotResponse) => void) => void)
  | undefined;

function quickSlotView(
  slot: number,
  itemId: string,
): QuickSlotView | undefined {
  const item = mockHistory.find((entry) => entry.id === itemId);
  if (!item || slot < 1 || slot > 9) return undefined;
  return {
    slot: slot as QuickSlotView["slot"],
    item: {
      id: item.id,
      timestamp: item.timestamp,
      type: item.type,
      preview: item.type === "image" ? "" : item.content.slice(0, 512),
      isPinned: item.isPinned,
      slot: slot as QuickSlotView["slot"],
    },
  };
}

vi.stubGlobal("chrome", {
  runtime: {
    lastError: undefined,
    sendMessage: vi.fn((message, cb) => {
      const type = message?.type;
      const respondWithMutation = (ids: string[]) => {
        const revision = ++mockRevision;
        cb?.({
          success: true,
          revision,
          mutation: { revision, reason: "replace", ids },
        });
      };

      if (type === CLIPBOARD_MESSAGES.queryHistory) {
        const offset = message.data?.offset || 0;
        const limit = message.data?.limit || 30;
        const tabCounts = mockHistory.reduce<Record<string, number>>(
          (counts, item) => ({
            ...counts,
            [item.type]: (counts[item.type] || 0) + 1,
          }),
          { all: mockHistory.length },
        );
        const items = mockHistory.slice(offset, offset + limit);
        cb?.({
          success: true,
          items: items.map((item) => ({
            ...item,
            preview: item.type === "image" ? "" : item.content.slice(0, 512),
            hasPayload: Boolean(item.content),
            thumbnailState: "missing",
          })),
          revision: mockRevision,
          token: message.data?.token || 0,
          hasMore: offset + items.length < mockHistory.length,
          reset: false,
          facets: { tabCounts, languages: [], apps: [], formats: [] },
        });
        return;
      }

      if (type === CLIPBOARD_MESSAGES.getQuickSlots) {
        if (mockQuickSlotResponder) {
          mockQuickSlotResponder((response) => cb?.(response));
          return;
        }
        cb?.({ success: true, slots: mockQuickSlots });
        return;
      }

      if (type === CLIPBOARD_MESSAGES.assignQuickSlot) {
        const slot = message.data?.slot;
        const itemId = message.data?.itemId;
        const occupied = mockQuickSlots.find((entry) => entry.slot === slot);
        if (
          occupied &&
          occupied.item.id !== itemId &&
          message.data?.replace !== true
        ) {
          cb?.({
            success: false,
            error: "Quick slot is occupied",
            occupant: occupied,
            slots: mockQuickSlots,
          });
          return;
        }

        const next = quickSlotView(slot, itemId);
        if (!next) {
          cb?.({ success: false, error: "Clipboard item no longer exists" });
          return;
        }
        mockQuickSlots = [
          ...mockQuickSlots.filter(
            (entry) => entry.slot !== slot && entry.item.id !== itemId,
          ),
          next,
        ].sort((left, right) => left.slot - right.slot);
        cb?.({ success: true, slots: mockQuickSlots });
        return;
      }

      if (type === CLIPBOARD_MESSAGES.removeQuickSlot) {
        mockQuickSlots = mockQuickSlots.filter(
          (entry) => entry.slot !== message.data?.slot,
        );
        cb?.({ success: true, slots: mockQuickSlots });
        return;
      }

      if (type === CLIPBOARD_MESSAGES.replaceHistory) {
        mockHistory = replaceHistory(message.data?.items || []);
        respondWithMutation(mockHistory.map(({ id }) => id));
        return;
      }
      cb?.({ success: false, error: "Unhandled message" });
    }),
    onMessage: {
      addListener: vi.fn((listener) => mockRuntimeListeners.push(listener)),
      removeListener: vi.fn(),
    },
  },
  storage: {
    sync: {
      get: mockSyncGet,
      set: mockSyncSet,
    },
    onChanged: {
      addListener: vi.fn(),
      removeListener: vi.fn(),
    },
  },
});


describe("useClipboardStore", () => {
  let store: ClipboardStore;

  beforeEach(() => {
    store = createClipboardStore();
    mockHistory = [];
    mockRevision = 0;
    mockQuickSlots = [];
    mockQuickSlotResponder = undefined;
    mockRuntimeListeners.length = 0;
    vi.clearAllMocks();
  });

  afterEach(() => store.dispose());

  describe("browser snapshot boundary", () => {
    it("refreshes the Settings history and slots after a generic invalidation", async () => {
      const assigned = {
        id: "assigned",
        timestamp: 1,
        type: "text" as const,
        content: "assigned clip",
        isPinned: true,
        source: "extension" as const,
      };
      mockHistory = [assigned];
      mockQuickSlots = [quickSlotView(1, assigned.id)!];
      await store.reloadHistorySnapshot();
      await store.loadQuickSlots();

      mockHistory = [];
      mockQuickSlots = [];
      mockRuntimeListeners.at(-1)?.({
        type: CLIPBOARD_MESSAGES.historyInvalidated,
      });

      await vi.waitFor(() => {
        expect(store.items).toEqual([]);
        expect(store.quickSlots).toEqual([]);
      });
    });

    it("loads only one bounded, unfiltered page for Settings slot choices", async () => {
      mockHistory = Array.from({ length: 35 }, (_, index) => ({
        id: `query-${index}`,
        timestamp: 35 - index,
        type: "text" as const,
        content: `summary ${index}`,
        isPinned: false,
        source: "extension" as const,
      }));

      await store.reloadHistorySnapshot();

      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CLIPBOARD_MESSAGES.queryHistory,
          data: expect.objectContaining({
            clientId: "settings",
            query: "",
            category: "all",
            filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
            offset: 0,
            limit: 30,
          }),
        }),
        expect.any(Function),
      );
      expect(store.items).toHaveLength(30);
      expect(store.items[0]).toMatchObject({
        id: "query-0",
        content: "summary 0",
      });
    });

    it("persists a Settings history replacement and reloads its summary snapshot", async () => {
      store.items = [
        {
          id: "settings-item",
          timestamp: 12,
          type: "text",
          content: "saved from Settings",
          isPinned: false,
          source: "extension",
        },
      ];

      await store.saveToStorage();

      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CLIPBOARD_MESSAGES.replaceHistory,
          data: { items: [expect.objectContaining({ id: "settings-item" })] },
        }),
        expect.any(Function),
      );
      expect(mockHistory).toMatchObject([
        { id: "settings-item", content: "saved from Settings" },
      ]);
      expect(store.items).toMatchObject([
        { id: "settings-item", content: "saved from Settings" },
      ]);
    });
  });

  describe("Quick Armory slots", () => {
    beforeEach(() => {
      mockHistory = [
        {
          id: "item-1",
          timestamp: 1,
          type: "text",
          content: "safe summary source",
          isPinned: false,
          source: "extension",
        },
      ];
    });

    it("loads, assigns, and removes summary-only quick slots without fetching a payload", async () => {
      await store.loadQuickSlots();
      await store.assignQuickSlot(3, "item-1");

      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CLIPBOARD_MESSAGES.assignQuickSlot,
          data: { slot: 3, itemId: "item-1", replace: false },
        }),
        expect.any(Function),
      );
      expect(store.quickSlots).toMatchObject([
        { slot: 3, item: { id: "item-1", preview: "safe summary source" } },
      ]);
      expect(chrome.runtime.sendMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: CLIPBOARD_MESSAGES.getHistoryPayload }),
        expect.any(Function),
      );

      await store.removeQuickSlot(3);

      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CLIPBOARD_MESSAGES.removeQuickSlot,
          data: { slot: 3 },
        }),
        expect.any(Function),
      );
      expect(store.quickSlots).toEqual([]);
    });

    it("keeps the newest quick-slot load when an older response resolves later", async () => {
      mockHistory = [
        ...mockHistory,
        {
          id: "item-2",
          timestamp: 2,
          type: "text",
          content: "new slot summary",
          isPinned: false,
          source: "extension",
        },
      ];
      const staleSlots = [quickSlotView(1, "item-1")!];
      const freshSlots = [quickSlotView(2, "item-2")!];
      let requestCount = 0;
      let resolveStaleResponse!: () => void;
      mockQuickSlotResponder = (respond) => {
        requestCount += 1;
        if (requestCount === 1) {
          resolveStaleResponse = () =>
            respond({
              success: true,
              slots: staleSlots,
            });
          return;
        }
        respond({ success: true, slots: freshSlots });
      };

      const staleLoad = store.loadQuickSlots();
      const freshLoad = store.loadQuickSlots();
      await freshLoad;
      resolveStaleResponse();
      await staleLoad;

      expect(store.quickSlots).toEqual(freshSlots);
    });

    it("does not let an older pending load overwrite a successful slot removal", async () => {
      const staleSlots = [quickSlotView(1, "item-1")!];
      mockQuickSlots = staleSlots;
      let resolveStaleResponse!: () => void;
      mockQuickSlotResponder = (respond) => {
        resolveStaleResponse = () =>
          respond({
            success: true,
            slots: staleSlots,
          });
      };

      const staleLoad = store.loadQuickSlots();
      await store.removeQuickSlot(1);
      resolveStaleResponse();
      await staleLoad;

      expect(store.quickSlots).toEqual([]);
    });

    it("does not let an older pending load overwrite a successful slot assignment", async () => {
      const staleSlots: QuickSlotView[] = [];
      let resolveStaleResponse!: () => void;
      mockQuickSlotResponder = (respond) => {
        resolveStaleResponse = () =>
          respond({
            success: true,
            slots: staleSlots,
          });
      };

      const staleLoad = store.loadQuickSlots();
      await store.assignQuickSlot(4, "item-1");
      resolveStaleResponse();
      await staleLoad;

      expect(store.quickSlots).toMatchObject([
        { slot: 4, item: { id: "item-1" } },
      ]);
    });

    it("returns the occupied summary so the popup can require explicit replacement", async () => {
      mockQuickSlots = [
        {
          slot: 3,
          item: {
            id: "occupant",
            timestamp: 2,
            type: "text",
            preview: "occupied summary",
            isPinned: true,
            slot: 3,
          },
        },
      ];

      const response = await store.assignQuickSlot(3, "item-1");

      expect(response).toMatchObject({
        success: false,
        error: "Quick slot is occupied",
        occupant: {
          slot: 3,
          item: { id: "occupant", preview: "occupied summary" },
        },
      });
      expect(chrome.runtime.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: CLIPBOARD_MESSAGES.assignQuickSlot,
          data: { slot: 3, itemId: "item-1", replace: false },
        }),
        expect.any(Function),
      );
    });
  });

  describe("saveSettings", () => {
    it("saves settings to chrome.storage.sync", async () => {
      mockSyncSet.mockResolvedValue(undefined);
      store.settings.themeName = "nord";
      await store.saveSettings();
      expect(mockSyncSet).toHaveBeenCalledWith(
        expect.objectContaining({
          settings: expect.objectContaining({ themeName: "nord" }),
        }),
      );
    });

    it("restores the last persisted settings when a save is rejected", async () => {
      const logError = vi.spyOn(console, "error").mockImplementation(() => {});
      mockSyncSet.mockResolvedValueOnce(undefined).mockRejectedValueOnce(
        new Error("storage unavailable"),
      );

      store.settings.themeName = "nord";
      await store.saveSettings();
      store.settings.themeName = "noir";
      store.settings.tooltipShowIcon = false;

      await expect(store.saveSettings()).resolves.toBe(false);
      expect(store.settings.themeName).toBe("nord");
      expect(store.settings.tooltipShowIcon).toBe(true);
      expect(document.documentElement.dataset.theme).toBe("nord");
      logError.mockRestore();
    });

    it("keeps newer local edits when an older save is acknowledged", async () => {
      mockSyncGet.mockResolvedValue({ settings: { armoryHistoryLimit: 20 } });
      mockSyncSet.mockResolvedValue(undefined);
      await store.loadSettings();
      const listener = vi.mocked(chrome.storage.onChanged.addListener).mock.calls[0]?.[0];
      expect(listener).toBeDefined();

      store.updateSettings({ armoryHistoryLimit: 19 });
      await store.saveSettings();
      store.updateSettings({ armoryHistoryLimit: 18 });
      listener?.(
        { settings: { newValue: { armoryHistoryLimit: 19, themeName: "light" } } },
        "sync",
      );
      expect(store.settings).toMatchObject({ armoryHistoryLimit: 18, themeName: "light" });

      await store.saveSettings();
      listener?.({ settings: { newValue: { armoryHistoryLimit: 18 } } }, "sync");
      store.updateSettings({ armoryHistoryLimit: 18 });
      listener?.({ settings: { newValue: { armoryHistoryLimit: 7 } } }, "sync");
      expect(store.settings.armoryHistoryLimit).toBe(7);
    });

  });

  describe("loadSettings", () => {
    it("loads and merges settings from chrome.storage.sync", async () => {
      const savedSettings = {
        themeName: "cyberpunk",
        tooltipShowIcon: false,
        tooltipOpenOnFocus: true,
        tooltipPosition: "top-left",
      };
      mockSyncGet.mockResolvedValue({ settings: savedSettings });

      store.settings.themeName = "midnight";
      await store.loadSettings();

      expect(store.settings.themeName).toBe("cyberpunk");
      expect(document.documentElement.dataset.theme).toBe("cyberpunk");
      expect(store.settings.tooltipShowIcon).toBe(false);
      expect(store.settings.tooltipOpenOnFocus).toBe(true);
      expect(store.settings.tooltipPosition).toBe("top-left");
    });

    it("preserves existing fields if not in loaded settings", async () => {
      const partialSettings = { themeName: "nord" };
      mockSyncGet.mockResolvedValue({ settings: partialSettings });

      store.settings.historyLimit = 100;
      await store.loadSettings();

      expect(store.settings.themeName).toBe("nord");
      expect(store.settings.historyLimit).toBe(100);
      expect(document.documentElement.dataset.theme).toBe("nord");
    });

    it("handles missing settings gracefully", async () => {
      mockSyncGet.mockResolvedValue({});

      store.settings.themeName = "light";
      await store.loadSettings();
      expect(store.settings.themeName).toBe("light");
    });

    it("recolors an open window when synchronized settings change", async () => {
      mockSyncGet.mockResolvedValue({ settings: { themeName: "nord" } });
      await store.loadSettings();
      const listener = vi.mocked(chrome.storage.onChanged.addListener).mock.calls[0]?.[0];
      expect(listener).toBeDefined();
      listener?.(
        { settings: { newValue: { themeName: "light" } } },
        "sync",
      );
      expect(document.documentElement.dataset.theme).toBe("light");
    });
  });
});
