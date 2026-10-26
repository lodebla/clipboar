import { defineStore } from "pinia";
import type { ClipboardItem, UserSettings } from "../shared/types";
import {
  createDefaultUserSettings,
  normalizeClipboardItems,
  normalizeUserSettings,
} from "../shared/data-contracts";
import { CLIPBOARD_MESSAGES } from "../shared/clipboard-messages";
import type { ClipboardHistoryResponse } from "../shared/clipboard-messages";
import {
  HISTORY_QUERY_DEFAULT_LIMIT,
  type HistoryPage,
} from "../shared/history-query";
import type { QuickSlotView } from "../shared/quick-armory";
import type { QuickSlotNumber } from "../shared/quick-slots";
import { pruneHistory } from "../shared/history-engine";
import { applyTheme } from "../themes";
import { DEFAULT_HISTORY_FILTERS } from "../shared/history-view";

const storesWithHistoryListener = new WeakSet<object>();

async function requestHistory(message: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === "undefined" || !chrome.runtime) {
      reject(new Error("Extension runtime unavailable"));
      return;
    }

    chrome.runtime.sendMessage(
      message,
      (response: ClipboardHistoryResponse) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        resolve(response);
      },
    );
  });
}

function copyUserSettings(settings: UserSettings): UserSettings {
  return normalizeUserSettings(settings, createDefaultUserSettings());
}

function beginQuickSlotRequest(state: { quickSlotToken: number }): number {
  return ++state.quickSlotToken;
}

function commitQuickSlots(
  state: { quickSlotToken: number; quickSlots: QuickSlotView[] },
  token: number,
  slots: QuickSlotView[],
): void {
  if (token === state.quickSlotToken) state.quickSlots = slots;
}

export interface QuickSlotResponse {
  success: boolean;
  slots?: QuickSlotView[];
  occupant?: QuickSlotView;
  error?: string;
}

export const useClipboardStore = defineStore("clipboard", {
  state: () => ({
    items: [] as ClipboardItem[],
    settings: createDefaultUserSettings(),
    persistedSettings: createDefaultUserSettings(),
    historySnapshotToken: 0,
    quickSlotToken: 0,
    quickSlots: [] as QuickSlotView[],
  }),

  actions: {
    async loadQuickSlots(): Promise<QuickSlotView[]> {
      const token = beginQuickSlotRequest(this);
      const response = (await requestHistory({
        type: CLIPBOARD_MESSAGES.getQuickSlots,
      })) as QuickSlotResponse;
      if (!response.success)
        throw new Error(response.error || "Unable to load Quick Armory slots");
      const slots = Array.isArray(response.slots) ? response.slots : [];
      commitQuickSlots(this, token, slots);
      return slots;
    },

    async assignQuickSlot(
      slot: QuickSlotNumber,
      itemId: string,
      replace = false,
    ): Promise<QuickSlotResponse> {
      const token = beginQuickSlotRequest(this);
      const response = (await requestHistory({
        type: CLIPBOARD_MESSAGES.assignQuickSlot,
        data: { slot, itemId, replace },
      })) as QuickSlotResponse;
      if (Array.isArray(response.slots))
        commitQuickSlots(this, token, response.slots);
      return response;
    },

    async removeQuickSlot(slot: QuickSlotNumber): Promise<QuickSlotResponse> {
      const token = beginQuickSlotRequest(this);
      const response = (await requestHistory({
        type: CLIPBOARD_MESSAGES.removeQuickSlot,
        data: { slot },
      })) as QuickSlotResponse;
      if (Array.isArray(response.slots))
        commitQuickSlots(this, token, response.slots);
      return response;
    },

    async waitForBridge() {
      if (
        process.env.MODE !== "bex" ||
        typeof chrome === "undefined" ||
        !chrome.runtime
      )
        return;

      if (
        chrome.runtime.onMessage &&
        !storesWithHistoryListener.has(this)
      ) {
        chrome.runtime.onMessage.addListener((message) => {
          if (message?.type === CLIPBOARD_MESSAGES.historyInvalidated) {
            void this.reloadHistorySnapshot();
            void this.loadQuickSlots().catch(() => undefined);
          }
        });
        storesWithHistoryListener.add(this);
      }
    },

    async applyHistoryResponse(response: ClipboardHistoryResponse) {
      if (!response.mutation)
        throw new Error("History mutation response is missing metadata");
      await this.reloadHistorySnapshot();
    },

    async reloadHistorySnapshot() {
      if (process.env.MODE === "bex") {
        await this.waitForBridge();
        const token = ++this.historySnapshotToken;
        try {
          const page = (await requestHistory({
            type: CLIPBOARD_MESSAGES.queryHistory,
            data: {
              clientId: "settings",
              token,
              query: "",
              category: "all",
              filters: DEFAULT_HISTORY_FILTERS,
              offset: 0,
              limit: HISTORY_QUERY_DEFAULT_LIMIT,
            },
          })) as HistoryPage;
          if (
            token !== this.historySnapshotToken ||
            page.stale ||
            !page.success
          )
            return;
          this.items = page.items.map((entry) => ({
            ...entry,
            content: entry.preview,
          })) as ClipboardItem[];
        } catch {
          // Preserve the last usable snapshot when history is unavailable.
        }
        return;
      }
      const raw = localStorage.getItem("clipboard_items");
      this.items = raw ? normalizeClipboardItems(JSON.parse(raw)) : [];
    },

    async saveToStorage() {
      const items = normalizeClipboardItems(
        JSON.parse(JSON.stringify(this.items)),
      );
      if (process.env.MODE === "bex") {
        const response = await requestHistory({
          type: CLIPBOARD_MESSAGES.replaceHistory,
          data: { items },
        });
        if (!response.success)
          throw new Error(response.error || "Unable to replace history");
        await this.applyHistoryResponse(response);
      } else {
        this.items = pruneHistory(items, this.settings);
        localStorage.setItem("clipboard_items", JSON.stringify(this.items));
      }
    },

    async saveSettings(): Promise<boolean> {
      const settingsToSave = copyUserSettings(this.settings);
      let previousLocalSettings: string | null = null;
      let localSettingsWritten = false;
      try {
        if (
          typeof chrome !== "undefined" &&
          chrome.storage &&
          chrome.storage.sync
        ) {
          await chrome.storage.sync.set({ settings: settingsToSave });
        } else {
          // Fallback to localStorage for SPA/Electron debug
          previousLocalSettings = localStorage.getItem("clipboard_settings");
          localStorage.setItem(
            "clipboard_settings",
            JSON.stringify(settingsToSave),
          );
          localSettingsWritten = true;
          await this.saveToStorage();
        }
        this.persistedSettings = copyUserSettings(settingsToSave);
        return true;
      } catch (err) {
        if (localSettingsWritten) {
          try {
            if (previousLocalSettings === null)
              localStorage.removeItem("clipboard_settings");
            else
              localStorage.setItem("clipboard_settings", previousLocalSettings);
          } catch {
            // The in-memory settings still revert to the last confirmed value.
          }
        }
        console.error("Store: Failed to save settings:", err);
        this.settings = copyUserSettings(this.persistedSettings);
        applyTheme(this.settings.themeName);
        return false;
      }
    },

    async loadSettings() {
      try {
        if (
          typeof chrome !== "undefined" &&
          chrome.storage &&
          chrome.storage.sync
        ) {
          const result = await chrome.storage.sync.get("settings");
          if (result.settings) {
            this.settings = normalizeUserSettings(
              result.settings,
              this.settings,
            );
            if (!result.settings.themeName) {
              if (
                this.settings.theme === "dark" ||
                this.settings.theme === "auto"
              ) {
                this.settings.themeName = "midnight";
              } else if (this.settings.theme === "light") {
                this.settings.themeName = "light";
              }
            }
          }

          // Listen for real-time settings changes
          if (chrome.storage.onChanged) {
            chrome.storage.onChanged.addListener((changes, areaName) => {
              if (areaName === "sync" && changes.settings) {
                this.settings = normalizeUserSettings(
                  changes.settings.newValue,
                  this.settings,
                );
                this.persistedSettings = copyUserSettings(this.settings);
                applyTheme(this.settings.themeName);
              }
            });
          }
        } else {
          // Fallback to localStorage for SPA/Electron debug
          const raw = localStorage.getItem("clipboard_settings");
          if (raw) {
            this.settings = normalizeUserSettings(
              JSON.parse(raw),
              this.settings,
            );
          }
        }
        this.persistedSettings = copyUserSettings(this.settings);
      } catch (err) {
        console.error("Store: Failed to load settings:", err);
      }
      applyTheme(this.settings.themeName);
    },
  },
});
