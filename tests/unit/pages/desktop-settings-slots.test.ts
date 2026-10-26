import { flushPromises, shallowMount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage.vue";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";
import type { QuickSlotView } from "../../../src/shared/quick-armory";

vi.mock("vue-router", () => ({ useRouter: () => ({ replace: vi.fn() }) }));

const imageUrl = "data:image/png;base64,aGVsbG8=";
const slots: QuickSlotView[] = [
  { slot: 1, item: { id: "text", timestamp: 1, type: "text", preview: "Nota semplice", isPinned: false } },
  { slot: 2, item: { id: "link", timestamp: 2, type: "link", preview: "https://example.org", isPinned: false } },
  { slot: 3, item: { id: "code", timestamp: 3, type: "code", preview: "const answer = 42", isPinned: false } },
  { slot: 4, item: { id: "image", timestamp: 4, type: "image", preview: imageUrl, isPinned: false } },
];

const desktop = {
  getCryptoStatus: vi.fn().mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 }),
  getSyncStatus: vi.fn().mockResolvedValue("offline"),
  getDiagnostics: vi.fn().mockResolvedValue({}),
  getSharedSettings: vi.fn().mockResolvedValue({
    historyLimit: 200,
    retentionDays: 30,
    tooltipDensity: "compact",
    themeName: "midnight",
    categoryRules: [],
    armoryMode: "chronological",
    armoryHistoryLimit: 9,
    armorySize: "standard",
    dateFormat: "relative",
    showAbsoluteDateInDetail: true,
    linkPreviews: false,
  }),
  getDesktopSettings: vi.fn().mockResolvedValue(createDefaultDesktopSettings()),
  getQuickSlots: vi.fn().mockResolvedValue(slots),
  getThumbnail: vi.fn().mockResolvedValue({ success: true, id: "image", state: "ready", thumbnail: { dataUrl: imageUrl } }),
  queryHistory: vi.fn().mockResolvedValue({ items: [] }),
  getPairingState: vi.fn().mockResolvedValue({ available: false, pending: [], paired: [] }),
  getOnboardingState: vi.fn().mockResolvedValue({ active: false, completedAt: 1, browserPairing: "paired" }),
  onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
  onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
  onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
  onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
  onPairingChanged: vi.fn().mockReturnValue(vi.fn()),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("desktop Settings Quick Slot previews", () => {
  it("shows text, link, code and thumbnail without leaking an image data URL as text", async () => {
    Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
    const wrapper = shallowMount(DesktopSettingsPage, {
      global: { stubs: { CategoryRuleEditor: true, DesktopBrowserPairing: true, "q-input": true, "q-toggle": true, "q-btn": true } },
    });
    try {
      await flushPromises();
      expect(wrapper.find('[data-slot="1"] .slot-preview').text()).toContain("Nota semplice");
      expect(wrapper.find('[data-slot="2"] .slot-preview').text()).toContain("https://example.org");
      expect(wrapper.find('[data-slot="3"] .slot-preview').text()).toContain("const answer = 42");
      const image = wrapper.find('[data-slot="4"] .slot-preview img');
      expect(image.attributes("src")).toBe(imageUrl);
      expect(wrapper.find('[data-slot="4"] .slot-preview').text()).not.toContain("data:image/");
      expect(desktop.getThumbnail).toHaveBeenCalledWith("image");
    } finally {
      wrapper.unmount();
    }
  });

  it("recolors the settings window when shared theme changes locally or remotely", async () => {
    Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
    desktop.getSharedSettings.mockResolvedValueOnce({
      historyLimit: 200, retentionDays: 30, tooltipDensity: "compact",
      themeName: "nord", categoryRules: [], armoryMode: "chronological",
      armoryHistoryLimit: 9, armorySize: "standard", dateFormat: "relative",
      showAbsoluteDateInDetail: true, linkPreviews: false,
    });
    const wrapper = shallowMount(DesktopSettingsPage, {
      global: { stubs: { CategoryRuleEditor: true, DesktopBrowserPairing: true, "q-input": true, "q-toggle": true, "q-btn": true } },
    });
    try {
      await flushPromises();
      expect(document.documentElement.dataset.theme).toBe("nord");
      const shared = wrapper.vm.$.setupState.shared;
      shared.themeName = "cyberpunk";
      await flushPromises();
      expect(document.documentElement.dataset.theme).toBe("cyberpunk");
      desktop.getSharedSettings.mockResolvedValueOnce({ ...shared, themeName: "light" });
      const listener = desktop.onSettingsInvalidated.mock.calls[0]?.[0] as (() => void) | undefined;
      expect(listener).toBeDefined();
      listener?.();
      await flushPromises();
      expect(document.documentElement.dataset.theme).toBe("light");
    } finally {
      wrapper.unmount();
    }
  });
});
