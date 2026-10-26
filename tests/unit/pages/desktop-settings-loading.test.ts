import { flushPromises, shallowMount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage.vue";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";

vi.mock("vue-router", () => ({ useRouter: () => ({ replace: vi.fn() }) }));


function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  return {
    getCryptoStatus: vi
      .fn()
      .mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 }),
    getSyncStatus: vi.fn().mockResolvedValue("offline"),
    getDiagnostics: vi.fn().mockResolvedValue({}),
    getSharedSettings: vi
      .fn()
      .mockResolvedValue({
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
    getDesktopSettings: vi
      .fn()
      .mockResolvedValue(createDefaultDesktopSettings()),
    getQuickSlots: vi.fn().mockResolvedValue([]),
    getThumbnail: vi.fn().mockResolvedValue(null),
    queryHistory: vi.fn().mockResolvedValue({ items: [] }),
    getOnboardingState: vi
      .fn()
      .mockResolvedValue({
        active: false,
        completedAt: 1,
        browserPairing: "paired",
      }),
    onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
    onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
    onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
    onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
  };
}

function mount(desktop: ReturnType<typeof fixture>) {
  Object.defineProperty(window, "clipboardDesktop", {
    configurable: true,
    value: desktop,
  });
  return shallowMount(DesktopSettingsPage, {
    global: {
      stubs: {
        CategoryRuleEditor: true,
        DesktopSecurity: false,
        DesktopBrowserPairing: true,
        "q-input": true,
        "q-toggle": true,
        "q-btn": true,
        "q-icon": true,
        "q-menu": {
          props: ["modelValue"],
          template: '<div v-if="modelValue"><slot /></div>',
        },
        SettingsSelect: false,
      },
    },
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("desktop Settings opening", () => {
  it("renders primary settings without waiting for crypto, sync or diagnostics", async () => {
    const desktop = fixture();
    const pending = deferred<never>();
    desktop.getCryptoStatus.mockReturnValue(pending.promise);
    desktop.getSyncStatus.mockReturnValue(pending.promise);
    desktop.getDiagnostics.mockReturnValue(pending.promise);
    const wrapper = mount(desktop);
    try {
      await flushPromises();
      expect(wrapper.find("#settings-history").exists()).toBe(true);
      expect(desktop.getSharedSettings).toHaveBeenCalledOnce();
      expect(desktop.getSyncStatus).toHaveBeenCalledOnce();
      expect(desktop.getDiagnostics).toHaveBeenCalledOnce();
      expect(wrapper.get('[data-testid="crypto-status"]').text()).toContain(
        "Caricamento",
      );
      expect(wrapper.get('[data-testid="crypto-status"]').text()).not.toContain(
        "Profilo non cifrato",
      );
    } finally {
      wrapper.unmount();
    }
  });

  it("loads slot choices concurrently with thumbnail requests", async () => {
    const desktop = fixture();
    desktop.getQuickSlots.mockResolvedValue([
      {
        slot: 1,
        item: {
          id: "image",
          timestamp: 1,
          type: "image",
          preview: "",
          isPinned: false,
        },
      },
    ]);
    desktop.getThumbnail.mockReturnValue(deferred<never>().promise);
    const wrapper = mount(desktop);
    try {
      await flushPromises();
      expect(wrapper.find("#settings-armory").exists()).toBe(true);
      expect(desktop.queryHistory).toHaveBeenCalledOnce();
    } finally {
      wrapper.unmount();
    }
  });

  it("updates the locked-profile message when crypto status arrives after the settings failure", async () => {
    const desktop = fixture();
    const status = deferred<{
      mode: string;
      locked: boolean;
      keyVersion: number;
    }>();
    desktop.getCryptoStatus.mockReturnValue(status.promise);
    desktop.getSharedSettings.mockRejectedValue(new Error("PROFILE_LOCKED"));
    const wrapper = mount(desktop);
    try {
      await flushPromises();
      expect(wrapper.get('[data-testid="settings-error"]').text()).toContain(
        "Impossibile",
      );
      status.resolve({ mode: "encrypted", locked: true, keyVersion: 1 });
      await flushPromises();
      expect(wrapper.get('[data-testid="settings-error"]').text()).toContain(
        "Il profilo è bloccato",
      );
      expect(wrapper.get('[data-testid="crypto-status"]').text()).toContain(
        "Profilo cifrato",
      );
    } finally {
      wrapper.unmount();
    }
  });

  it("ignores a stale crypto response after a newer settings reload", async () => {
    const desktop = fixture();
    const oldStatus = deferred<{
      mode: string;
      locked: boolean;
      keyVersion: number;
    }>();
    desktop.getCryptoStatus.mockReturnValueOnce(oldStatus.promise);
    const wrapper = mount(desktop);
    try {
      await flushPromises();
      const invalidated = desktop.onSettingsInvalidated.mock
        .calls[0]?.[0] as () => void;
      invalidated();
      await flushPromises();
      oldStatus.resolve({ mode: "encrypted", locked: true, keyVersion: 1 });
      await flushPromises();
      expect(wrapper.get('[data-testid="crypto-status"]').text()).toContain(
        "Profilo non cifrato",
      );
      expect(wrapper.find('[data-testid="settings-error"]').exists()).toBe(
        false,
      );
    } finally {
      wrapper.unmount();
    }
  });

  it("reports unavailable crypto status without blocking primary controls", async () => {
    const desktop = fixture();
    desktop.getCryptoStatus.mockRejectedValue(new Error("UNAVAILABLE"));
    const wrapper = mount(desktop);
    try {
      await flushPromises();
      expect(wrapper.find("#settings-history").exists()).toBe(true);
      expect(wrapper.get('[data-testid="crypto-status"]').text()).toContain(
        "non disponibile",
      );
    } finally {
      wrapper.unmount();
    }
  });

  it("does not let the initial slot query overwrite a newer user search", async () => {
    vi.useFakeTimers();
    const desktop = fixture();
    const initial = deferred<{ items: unknown[] }>();
    desktop.queryHistory.mockReturnValueOnce(initial.promise);
    desktop.queryHistory.mockResolvedValue({
      items: [{ id: "new", type: "text", preview: "new result" }],
    });
    const wrapper = mount(desktop);
    try {
      await flushPromises();
      const picker = wrapper
        .findAll(".settings-select")
        .find(
          (control) =>
            control.find(".settings-control__label").text() ===
            "Assegna allo slot 1",
        );
      if (!picker) throw new Error("Slot picker not found");
      await picker.get('[role="combobox"]').trigger("click");
      await picker.get('[type="search"]').setValue("new");
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      initial.resolve({
        items: [{ id: "old", type: "text", preview: "old result" }],
      });
      await flushPromises();
      expect(
        picker.find('[role="option"][aria-label="Testo: new result"]').exists(),
      ).toBe(true);
      expect(
        picker.find('[role="option"][aria-label="Testo: old result"]').exists(),
      ).toBe(false);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

  it("discards a slot search when a profile lock reload starts", async () => {
    vi.useFakeTimers();
    const desktop = fixture();
    const search = deferred<{ items: unknown[] }>();
    const wrapper = mount(desktop);
    try {
      await flushPromises();
      desktop.queryHistory
        .mockResolvedValueOnce({ items: [] })
        .mockReturnValueOnce(search.promise);
      const picker = wrapper
        .findAll(".settings-select")
        .find(
          (control) =>
            control.find(".settings-control__label").text() ===
            "Assegna allo slot 1",
        );
      if (!picker) throw new Error("Slot picker not found");
      await picker.get('[role="combobox"]').trigger("click");
      await picker.get('[type="search"]').setValue("private");
      await vi.advanceTimersByTimeAsync(180);
      await flushPromises();
      desktop.getSharedSettings.mockRejectedValue(new Error("PROFILE_LOCKED"));
      desktop.getCryptoStatus.mockResolvedValue({
        mode: "encrypted",
        locked: true,
        keyVersion: 1,
      });
      const locked = desktop.onLockStateChanged.mock
        .calls[0]?.[0] as () => void;
      locked();
      await flushPromises();
      search.resolve({
        items: [{ id: "old", type: "text", preview: "private result" }],
      });
      await flushPromises();
      expect(wrapper.find("#settings-armory").exists()).toBe(false);
    } finally {
      wrapper.unmount();
      vi.useRealTimers();
    }
  });

});
