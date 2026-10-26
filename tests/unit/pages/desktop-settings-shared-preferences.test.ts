import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage.vue";
import {
  createDefaultDesktopSettings,
  splitUserSettings,
  type SharedSettings,
} from "../../../src/shared/desktop-settings";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";

vi.mock("vue-router", () => ({ useRouter: () => ({ replace: vi.fn() }) }));


const QToggleStub = {
  props: ["modelValue", "label", "disable"],
  emits: ["update:modelValue"],
  template: `
    <label v-bind="$attrs">
      <input type="checkbox" :checked="modelValue" :disabled="disable"
        :aria-label="label"
        @change="$emit('update:modelValue', $event.target.checked)" />
      <span>{{ label }}</span>
    </label>
  `,
};

function settingsPort(diagnostics: unknown = {}) {
  let shared = splitUserSettings(createDefaultUserSettings()).shared;
  const invalidationListeners: Array<() => void> = [];
  return {
    getCryptoStatus: vi.fn().mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 }),
    getSyncStatus: vi.fn().mockResolvedValue("offline"),
    getDiagnostics: vi.fn().mockResolvedValue(diagnostics),
    getSharedSettings: vi.fn(async () => ({ ...shared })),
    updateSharedSettings: vi.fn(async (patch: Partial<SharedSettings>) => {
      shared = { ...shared, ...patch };
      return { ...shared };
    }),
    getDesktopSettings: vi.fn().mockResolvedValue(createDefaultDesktopSettings()),
    updateDesktopSettings: vi.fn().mockResolvedValue(createDefaultDesktopSettings()),
    getQuickSlots: vi.fn().mockResolvedValue([]),
    getThumbnail: vi.fn().mockResolvedValue(null),
    queryHistory: vi.fn().mockResolvedValue({ items: [] }),
    getOnboardingState: vi.fn().mockResolvedValue({
      active: false,
      completedAt: 1,
      browserPairing: "paired",
    }),
    onSettingsInvalidated: vi.fn((listener: () => void) => {
      invalidationListeners.push(listener);
      return vi.fn();
    }),
    onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
    onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
    onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
    invalidateSettings: () => invalidationListeners.forEach((listener) => listener()),
  };
}

function mountSettings(diagnostics: unknown = {}) {
  const desktop = settingsPort(diagnostics);
  Object.defineProperty(window, "clipboardDesktop", {
    configurable: true,
    value: desktop,
  });
  return {
    desktop,
    wrapper: mount(DesktopSettingsPage, {
      global: {
        stubs: {
          CategoryRuleEditor: true,
          DesktopBrowserPairing: true,
          "q-input": true,
          "q-menu": {
            props: ["modelValue"],
            template: '<div v-if="modelValue"><slot /></div>',
          },
          "q-toggle": QToggleStub,
          "q-btn": true,
          "q-icon": true,
          "q-space": true,
        },
      },
    }),
  };
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("desktop shared display preferences", () => {
  it("persists Schede and the separator as shared preferences", async () => {
    const { desktop, wrapper } = mountSettings();
    try {
      await flushPromises();
      const density = wrapper.findAll(".settings-segmented").find(control => control.get(".settings-control__label").text() === "Densità elenco")!;
      await density.get('[role="radio"][aria-label="Schede"]').trigger("click");
      await flushPromises();
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ tooltipDensity: "cards" });
      const separator = wrapper.findAll(".settings-segmented").find(control => control.get(".settings-control__label").text() === "Separatore incolla multiplo")!;
      for (const [label, value] of [["Spazio", "space"], ["Nessuno", "none"], ["A capo", "newline"]]) {
        await separator.get(`[role="radio"][aria-label="${label}"]`).trigger("click");
        await flushPromises();
        expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ multiPasteSeparator: value });
        expect((await desktop.getSharedSettings()).multiPasteSeparator).toBe(value);
      }
    } finally {
      wrapper.unmount();
    }
  });
  it("saves and reloads date, Armory size and link preview settings", async () => {
    const { desktop, wrapper } = mountSettings();
    try {
      await flushPromises();
      const dateFormat = wrapper.get('[data-testid="date-format"]');
      const armorySize = wrapper.get('[data-testid="armory-size"]');
      const showAbsolute = wrapper.get<HTMLInputElement>(
        '[data-testid="show-absolute-date-in-detail"] input',
      );
      const linkPreviews = wrapper.get<HTMLInputElement>(
        '[data-testid="link-previews"] input',
      );

      expect(dateFormat.text()).toContain("Relativa");
      expect(dateFormat.text()).toContain("Esempio:");
      expect(armorySize.text()).toContain("Standard");
      expect(armorySize.text()).toContain("Grande");
      expect(showAbsolute.element.checked).toBe(true);
      expect(linkPreviews.element.checked).toBe(false);
      expect(wrapper.text()).toContain("contatta il sito collegato");

      await dateFormat
        .get('[role="radio"][aria-label="Assoluta"]')
        .trigger("click");
      await flushPromises();
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({
        dateFormat: "absolute",
      });
      expect(showAbsolute.element.disabled).toBe(true);
      expect(dateFormat.text()).toContain("Esempio: 6 ott 2026, 17:38.");

      await dateFormat
        .get('[role="radio"][aria-label="Relativa"]')
        .trigger("click");
      await showAbsolute.setValue(false);
      await armorySize
        .get('[role="radio"][aria-label="Grande"]')
        .trigger("click");
      await linkPreviews.setValue(true);
      await flushPromises();
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({
        showAbsoluteDateInDetail: false,
      });
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({
        armorySize: "large",
      });
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({
        linkPreviews: true,
      });

      desktop.invalidateSettings();
      await flushPromises();
      expect(
        dateFormat.get('[role="radio"][aria-label="Relativa"]').attributes("aria-checked"),
      ).toBe("true");
      expect(
        armorySize.get('[role="radio"][aria-label="Grande"]').attributes("aria-checked"),
      ).toBe("true");
      expect(showAbsolute.element.checked).toBe(false);
      expect(linkPreviews.element.checked).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it("keeps a newer edit when an earlier save or its reload answers late", async () => {
    const { desktop, wrapper } = mountSettings();
    try {
      await flushPromises();
      const defaults = await desktop.getSharedSettings();
      const pending: Array<{ resolve: (value: SharedSettings) => void }> = [];
      desktop.updateSharedSettings.mockImplementation(() => {
        const save = Promise.withResolvers<SharedSettings>();
        pending.push(save);
        return save.promise;
      });
      const dateFormat = wrapper.get('[data-testid="date-format"]');
      const relative = () =>
        dateFormat.get('[role="radio"][aria-label="Relativa"]').attributes("aria-checked");
      const showAbsolute = wrapper.get<HTMLInputElement>(
        '[data-testid="show-absolute-date-in-detail"] input',
      );

      await dateFormat.get('[role="radio"][aria-label="Assoluta"]').trigger("click");
      await dateFormat.get('[role="radio"][aria-label="Relativa"]').trigger("click");
      // Main has applied only the first save and announces it.
      desktop.getSharedSettings.mockResolvedValueOnce({ ...defaults, dateFormat: "absolute" });
      desktop.invalidateSettings();
      await flushPromises();
      expect(relative()).toBe("true");
      expect(showAbsolute.element.disabled).toBe(false);

      pending[0]!.resolve({ ...defaults, dateFormat: "absolute" });
      await flushPromises();
      expect(relative()).toBe("true");

      pending[1]!.resolve({ ...defaults, dateFormat: "relative" });
      await flushPromises();
      expect(relative()).toBe("true");
      expect(showAbsolute.element.disabled).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
  it("localizes desktop sync and paste status labels", async () => {
    const { wrapper } = mountSettings({
      events: [{ code: "paste", status: "copied-only" }],
    });
    try {
      await flushPromises();
      expect(wrapper.get('[data-testid="sync-status"]').text()).toContain(
        "non in linea",
      );
      expect(wrapper.get('[data-testid="last-paste-status"]').text()).toContain(
        "solo copiato",
      );
      expect(wrapper.text()).not.toContain("offline");
      expect(wrapper.text()).not.toContain("copied-only");
    } finally {
      wrapper.unmount();
    }
  });
  it("saves OCR in shared settings and reloads the durable toggle", async () => {
    const { desktop, wrapper } = mountSettings();
    try {
      await flushPromises();
      const toggle = wrapper.get<HTMLInputElement>('[data-testid="ocr-enabled"] input');
      expect(toggle.element.checked).toBe(true);
      expect(wrapper.get('[data-testid="ocr-help"]').text()).toContain("Il testo resta sul dispositivo");
      await toggle.setValue(false);
      await flushPromises();
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ ocrEnabled: false });
      desktop.invalidateSettings();
      await flushPromises();
      expect(toggle.element.checked).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
  it("saves Colors in shared settings and reloads its durable toggle", async () => {
    const { desktop, wrapper } = mountSettings();
    try {
      await flushPromises();
      const toggle = wrapper.get<HTMLInputElement>('[data-testid="color-category"] input');
      expect(toggle.element.checked).toBe(false);
      expect(wrapper.text()).toContain("Le clip restano anche in Testo.");
      await toggle.setValue(true);
      await flushPromises();
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ colorCategory: true });
      desktop.invalidateSettings();
      await flushPromises();
      expect(toggle.element.checked).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });
});
