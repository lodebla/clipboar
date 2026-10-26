import { flushPromises, shallowMount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage.vue";

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("vue-router", () => ({ useRouter: () => router }));
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";

const fingerprint = "ABCD-EFGH-JKLM-NPQR";
const pending = { pairingId: "browser_123", label: "Firefox", fingerprint, expiresAt: Date.now() + 300000 };
const paired = { pairingId: "browser_123", label: "Firefox", fingerprint, pairedAt: Date.now() };
const state = (overrides = {}) => ({
  available: true,
  desktopFingerprint: fingerprint,
  code: null,
  pending: [],
  paired: [],
  ...overrides,
});

const desktop = {
  getCryptoStatus: vi.fn(), getSyncStatus: vi.fn(), getDiagnostics: vi.fn(),
  getSharedSettings: vi.fn(), getDesktopSettings: vi.fn(), getQuickSlots: vi.fn(),
  queryHistory: vi.fn(), getPairingState: vi.fn(), startPairing: vi.fn(),
  cancelPairing: vi.fn(), approvePairing: vi.fn(), rejectPairing: vi.fn(), revokePairing: vi.fn(),
  onSettingsInvalidated: vi.fn(), onLockStateChanged: vi.fn(), onSyncStatusChanged: vi.fn(),
  onQuickArmoryInvalidated: vi.fn(), onPairingChanged: vi.fn(), getOnboardingState: vi.fn(),
};

const onboarding = (overrides = {}) => ({
  active: false, completedAt: 1, browserPairing: "paired", profileMode: "plain", launchAtLogin: true,
  shortcuts: { toggleTooltip: "Alt+V", toggleArmory: "Alt+K", pauseWatcher: "Alt+P" },
  shortcutConflicts: [], directPaste: false, ...overrides,
});

const stubs = {
  CategoryRuleEditor: { template: "<div />" },
  "q-input": { template: "<input />" },
  "q-toggle": { template: "<div />" },
  "q-btn": {
    props: ["label"], emits: ["click"],
    template: '<button v-bind="$attrs" @click="$emit(\'click\')">{{ label }}</button>',
  },
};

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  for (const method of Object.values(desktop)) method.mockReset();
  desktop.getCryptoStatus.mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 });
  desktop.getSyncStatus.mockResolvedValue("offline");
  desktop.getDiagnostics.mockResolvedValue({});
  desktop.getSharedSettings.mockResolvedValue({
    historyLimit: 200, retentionDays: 30, tooltipDensity: "compact",
    themeName: "midnight", categoryRules: [], armoryMode: "chronological",
    armoryHistoryLimit: 9, armorySize: "standard", dateFormat: "relative",
    showAbsoluteDateInDetail: true, linkPreviews: false,
  });
  desktop.getDesktopSettings.mockResolvedValue(createDefaultDesktopSettings());
  desktop.getQuickSlots.mockResolvedValue([]);
  desktop.queryHistory.mockResolvedValue({ items: [] });
  desktop.getPairingState.mockResolvedValue(state());
  desktop.getOnboardingState.mockResolvedValue(onboarding());
  router.replace.mockReset();
  for (const name of ["onSettingsInvalidated", "onLockStateChanged", "onSyncStatusChanged", "onQuickArmoryInvalidated", "onPairingChanged"] as const) {
    desktop[name].mockReturnValue(vi.fn());
  }
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountPage() {
  // The shared pairing component renders for real inside the page.
  return shallowMount(DesktopSettingsPage, { global: { stubs: { ...stubs, DesktopBrowserPairing: false, SettingsSegmented: false } } });
}

async function clickButton(wrapper: VueWrapper, label: string) {
  const button = wrapper.findAll("button").find((candidate) => candidate.text() === label);
  if (!button) throw new Error(`Missing button: ${label}`);
  await button.trigger("click");
  await flushPromises();
}

describe("desktop browser pairing", () => {
  it("exposes desktop history density without a popup density control", async () => {
    const wrapper = mountPage();
    await flushPromises();
    const labels = wrapper
      .findAll(".settings-segmented .settings-control__label")
      .map((label) => label.text());
    expect(labels).toContain("Densità elenco");
    expect(labels).not.toContain("Densità Popup");
    wrapper.unmount();
  });

  it("displays an expiring code, handles pending approval, and refreshes on pairing change", async () => {
    const wrapper = mountPage();
    try {
      await flushPromises();
      desktop.startPairing.mockResolvedValue({ code: "ABCDEFGH", expiresAt: Date.now() + 300000 });
      desktop.getPairingState.mockResolvedValueOnce(state({ code: { code: "ABCDEFGH", expiresAt: Date.now() + 300000 } }));
      await clickButton(wrapper, "Associa un browser");
      expect(wrapper.find('[data-testid="pairing-code"]').text()).toBe("ABCDEFGH");

      desktop.getPairingState.mockResolvedValueOnce(state({ pending: [pending] }));
      desktop.onPairingChanged.mock.calls[0][0]({ type: "pairing-changed" });
      await flushPromises();
      expect(wrapper.find('[data-testid="pairing-pending-fingerprint"]').text()).toContain(fingerprint);
      expect(wrapper.text()).toContain("Approva solo se nel browser è mostrata la stessa impronta digitale.");
      desktop.approvePairing.mockResolvedValue(state({ paired: [paired] }));
      await clickButton(wrapper, "Approva");
      expect(desktop.approvePairing).toHaveBeenCalledWith("browser_123");
      expect(wrapper.text()).toContain("Associato il");
    } finally {
      wrapper.unmount();
    }
    expect(desktop.onPairingChanged.mock.results[0].value).toHaveBeenCalledOnce();
  });

  it("does not revoke without confirmation or offer pairing without the Windows key store", async () => {
    desktop.getPairingState.mockResolvedValue(state({ available: false, paired: [paired] }));
    const wrapper = mountPage();
    try {
      await flushPromises();
      expect(wrapper.text()).toContain("archivio chiavi di Windows");
      expect(wrapper.findAll("button").some((button) => button.text() === "Associa un browser")).toBe(false);
      desktop.getPairingState.mockResolvedValueOnce(state({ paired: [paired] }));
      desktop.onPairingChanged.mock.calls[0][0]({ type: "pairing-changed" });
      await flushPromises();
      const confirm = vi.fn().mockReturnValue(false);
      vi.stubGlobal("confirm", confirm);
      await clickButton(wrapper, "Revoca");
      expect(desktop.revokePairing).not.toHaveBeenCalled();
      confirm.mockReturnValue(true);
      desktop.revokePairing.mockResolvedValue(state());
      await clickButton(wrapper, "Revoca");
      expect(desktop.revokePairing).toHaveBeenCalledWith("browser_123");
    } finally {
      wrapper.unmount();
    }
  });

  it("continues first-run onboarding and flags a postponed browser pairing as incomplete", async () => {
    desktop.getOnboardingState.mockResolvedValue(onboarding({ active: true, completedAt: null, browserPairing: "pending" }));
    const first = mountPage();
    await flushPromises();
    expect(router.replace).toHaveBeenCalledWith("/onboarding");
    first.unmount();

    router.replace.mockReset();
    desktop.getOnboardingState.mockResolvedValue(onboarding({ browserPairing: "postponed" }));
    const wrapper = mountPage();
    try {
      await flushPromises();
      expect(router.replace).not.toHaveBeenCalled();
      expect(wrapper.find('[data-testid="release-incomplete"]').exists()).toBe(true);
      // Pairing later from Settings clears it (main persists the transition).
      desktop.getOnboardingState.mockResolvedValue(onboarding({ browserPairing: "paired" }));
      desktop.getPairingState.mockResolvedValueOnce(state({ paired: [paired] }));
      desktop.onPairingChanged.mock.calls.at(-1)![0]({ type: "pairing-changed" });
      await flushPromises();
      expect(wrapper.find('[data-testid="release-incomplete"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});
