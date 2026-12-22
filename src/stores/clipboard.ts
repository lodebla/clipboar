import { useSyncExternalStore } from "preact/compat";
import type { ClipboardItem, UserSettings } from "../shared/types";
import { createDefaultUserSettings, normalizeClipboardItems, normalizeUserSettings } from "../shared/data-contracts";
import { CLIPBOARD_MESSAGES, type ClipboardHistoryResponse } from "../shared/clipboard-messages";
import { HISTORY_QUERY_DEFAULT_LIMIT, type HistoryPage } from "../shared/history-query";
import type { QuickSlotView } from "../shared/quick-armory";
import type { QuickSlotNumber } from "../shared/quick-slots";
import { pruneHistory } from "../shared/history-engine";
import { applyTheme } from "../themes";
import { DEFAULT_HISTORY_FILTERS } from "../shared/history-view";

function requestHistory<T>(message: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === "undefined" || !chrome.runtime) {
      reject(new Error("Extension runtime unavailable"));
      return;
    }
    chrome.runtime.sendMessage(message, (response: T) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(response);
    });
  });
}

function copyUserSettings(settings: UserSettings): UserSettings {
  return normalizeUserSettings(settings, createDefaultUserSettings());
}

export interface QuickSlotResponse {
  success: boolean;
  slots?: QuickSlotView[];
  occupant?: QuickSlotView;
  error?: string;
}

/** Settings and bounded slot-picker summaries only; history surfaces query their own clients. */
export class ClipboardStore {
  private currentItems: ClipboardItem[] = [];
  private currentSettings = createDefaultUserSettings();
  private currentQuickSlots: QuickSlotView[] = [];
  private persistedSettings = createDefaultUserSettings();
  private localSettingsKeys = new Set<keyof UserSettings>();
  private historySnapshotToken = 0;
  private quickSlotToken = 0;
  private revision = 0;
  private listeners = new Set<() => void>();
  private historyListener?: (message: { type?: string }) => void;
  private settingsListener?: (changes: Record<string, { newValue?: unknown }>, areaName: string) => void;

  get items() { return this.currentItems; }
  set items(value: ClipboardItem[]) { this.currentItems = value; this.publish(); }
  get settings() { return this.currentSettings; }
  set settings(value: UserSettings) { this.currentSettings = value; this.publish(); }
  get quickSlots() { return this.currentQuickSlots; }
  set quickSlots(value: QuickSlotView[]) { this.currentQuickSlots = value; this.publish(); }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  getSnapshot = () => this.revision;

  private publish() {
    this.revision += 1;
    this.listeners.forEach(listener => listener());
  }

  updateSettings(patch: Partial<UserSettings>) {
    for (const key of Object.keys(patch) as Array<keyof UserSettings>) {
      if (JSON.stringify(patch[key]) !== JSON.stringify(this.persistedSettings[key])) {
        this.localSettingsKeys.add(key);
      }
    }
    this.settings = { ...this.settings, ...patch };
  }

  dispose() {
    if (typeof chrome !== "undefined") {
      if (this.historyListener) chrome.runtime?.onMessage?.removeListener?.(this.historyListener);
      if (this.settingsListener) chrome.storage?.onChanged?.removeListener?.(this.settingsListener);
    }
    this.historyListener = undefined;
    this.settingsListener = undefined;
    this.historySnapshotToken += 1;
    this.quickSlotToken += 1;
    this.listeners.clear();
  }

  private commitQuickSlots(token: number, slots: QuickSlotView[]) {
    if (token === this.quickSlotToken) this.quickSlots = slots;
  }

  async loadQuickSlots(): Promise<QuickSlotView[]> {
    const token = ++this.quickSlotToken;
    const response = await requestHistory<QuickSlotResponse>({ type: CLIPBOARD_MESSAGES.getQuickSlots });
    if (!response.success) throw new Error(response.error || "Unable to load Quick Armory slots");
    const slots = Array.isArray(response.slots) ? response.slots : [];
    this.commitQuickSlots(token, slots);
    return slots;
  }

  async assignQuickSlot(slot: QuickSlotNumber, itemId: string, replace = false): Promise<QuickSlotResponse> {
    const token = ++this.quickSlotToken;
    const response = await requestHistory<QuickSlotResponse>({ type: CLIPBOARD_MESSAGES.assignQuickSlot, data: { slot, itemId, replace } });
    if (Array.isArray(response.slots)) this.commitQuickSlots(token, response.slots);
    return response;
  }

  async removeQuickSlot(slot: QuickSlotNumber): Promise<QuickSlotResponse> {
    const token = ++this.quickSlotToken;
    const response = await requestHistory<QuickSlotResponse>({ type: CLIPBOARD_MESSAGES.removeQuickSlot, data: { slot } });
    if (Array.isArray(response.slots)) this.commitQuickSlots(token, response.slots);
    return response;
  }

  private connectHistory() {
    if (typeof chrome === "undefined" || !chrome.runtime?.onMessage || this.historyListener) return;
    this.historyListener = message => {
      if (message?.type === CLIPBOARD_MESSAGES.historyInvalidated) {
        void this.reloadHistorySnapshot();
        void this.loadQuickSlots().catch(() => undefined);
      }
    };
    chrome.runtime.onMessage.addListener(this.historyListener);
  }

  async applyHistoryResponse(response: ClipboardHistoryResponse) {
    if (!response.mutation) throw new Error("History mutation response is missing metadata");
    await this.reloadHistorySnapshot();
  }

  async reloadHistorySnapshot() {
    if (typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function") {
      this.connectHistory();
      const token = ++this.historySnapshotToken;
      try {
        const page = await requestHistory<HistoryPage>({
          type: CLIPBOARD_MESSAGES.queryHistory,
          data: { clientId: "settings", token, query: "", category: "all", filters: DEFAULT_HISTORY_FILTERS, offset: 0, limit: HISTORY_QUERY_DEFAULT_LIMIT },
        });
        if (token !== this.historySnapshotToken || page.stale || !page.success) return;
        this.items = page.items.map(entry => ({ ...entry, content: entry.preview })) as ClipboardItem[];
      } catch {
        // Preserve the last usable snapshot when history is unavailable.
      }
      return;
    }
    const raw = localStorage.getItem("clipboard_items");
    this.items = raw ? normalizeClipboardItems(JSON.parse(raw)) : [];
  }

  async saveToStorage() {
    const items = normalizeClipboardItems(JSON.parse(JSON.stringify(this.items)));
    if (typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function") {
      const response = await requestHistory<ClipboardHistoryResponse>({ type: CLIPBOARD_MESSAGES.replaceHistory, data: { items } });
      if (!response.success) throw new Error(response.error || "Unable to replace history");
      await this.applyHistoryResponse(response);
    } else {
      this.items = pruneHistory(items, this.settings);
      localStorage.setItem("clipboard_items", JSON.stringify(this.items));
    }
  }

  async saveSettings(): Promise<boolean> {
    const settingsToSave = copyUserSettings(this.settings);
    let previousLocalSettings: string | null = null;
    let localSettingsWritten = false;
    try {
      if (typeof chrome !== "undefined" && chrome.storage?.sync) {
        await chrome.storage.sync.set({ settings: settingsToSave });
      } else {
        previousLocalSettings = localStorage.getItem("clipboard_settings");
        localStorage.setItem("clipboard_settings", JSON.stringify(settingsToSave));
        localSettingsWritten = true;
        await this.saveToStorage();
      }
      this.persistedSettings = copyUserSettings(settingsToSave);
      this.publish();
      return true;
    } catch (err) {
      if (localSettingsWritten) {
        try {
          if (previousLocalSettings === null) localStorage.removeItem("clipboard_settings");
          else localStorage.setItem("clipboard_settings", previousLocalSettings);
        } catch {
          // The in-memory settings still revert to the last confirmed value.
        }
      }
      console.error("Store: Failed to save settings:", err);
      this.localSettingsKeys.clear();
      this.settings = copyUserSettings(this.persistedSettings);
      applyTheme(this.settings.themeName);
      return false;
    }
  }

  async loadSettings() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage?.sync) {
        const result = await chrome.storage.sync.get("settings");
        if (result.settings) {
          this.settings = normalizeUserSettings(result.settings, this.settings);
          if (!result.settings.themeName) {
            if (this.settings.theme === "dark" || this.settings.theme === "auto") this.settings.themeName = "midnight";
            else if (this.settings.theme === "light") this.settings.themeName = "light";
          }
        }
        if (chrome.storage.onChanged && !this.settingsListener) {
          this.settingsListener = (changes, areaName) => {
            if (areaName === "sync" && changes.settings) {
              const incoming = normalizeUserSettings(changes.settings.newValue, this.persistedSettings);
              const localPatch: Partial<UserSettings> = {};
              // An earlier write can be acknowledged after the next keyboard/drag edit.
              for (const key of this.localSettingsKeys) {
                if (JSON.stringify(this.settings[key]) === JSON.stringify(incoming[key])) {
                  this.localSettingsKeys.delete(key);
                } else {
                  Object.assign(localPatch, { [key]: this.settings[key] });
                }
              }
              this.persistedSettings = copyUserSettings(incoming);
              this.settings = { ...incoming, ...localPatch };
              applyTheme(this.settings.themeName);
            }
          };
          chrome.storage.onChanged.addListener(this.settingsListener);
        }
      } else {
        const raw = localStorage.getItem("clipboard_settings");
        if (raw) this.settings = normalizeUserSettings(JSON.parse(raw), this.settings);
      }
      this.persistedSettings = copyUserSettings(this.settings);
    } catch (err) {
      console.error("Store: Failed to load settings:", err);
    }
    applyTheme(this.settings.themeName);
    this.publish();
  }
}

export function createClipboardStore(): ClipboardStore { return new ClipboardStore(); }
export const clipboardStore = createClipboardStore();

export function useClipboardStore(store = clipboardStore): ClipboardStore {
  useSyncExternalStore(store.subscribe, store.getSnapshot);
  return store;
}
