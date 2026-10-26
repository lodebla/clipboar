import { flushPromises, shallowMount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage.vue";
import {
  createDefaultDesktopSettings,
  type DesktopSurfaceSettings,
  type SharedSettings,
} from "../../../src/shared/desktop-settings";

vi.mock("vue-router", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

const shared: SharedSettings = {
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
  ocrEnabled: true,
  colorCategory: false,
  multiPasteSeparator: "newline",
};

function createDesktopPort() {
  let settings = createDefaultDesktopSettings();
  const desktop = {
    getCryptoStatus: vi
      .fn()
      .mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 }),
    getSyncStatus: vi.fn().mockResolvedValue("offline"),
    getDiagnostics: vi.fn().mockResolvedValue({ shortcuts: { conflicts: [] } }),
    getSharedSettings: vi.fn().mockResolvedValue(shared),
    updateSharedSettings: vi
      .fn()
      .mockImplementation(async (patch: Partial<SharedSettings>) => ({
        ...shared,
        ...patch,
      })),
    getDesktopSettings: vi
      .fn()
      .mockImplementation(async () => structuredClone(settings)),
    updateDesktopSettings: vi
      .fn()
      .mockImplementation(async (patch: Partial<DesktopSurfaceSettings>) => {
        settings = {
          ...settings,
          ...patch,
          shortcuts: { ...settings.shortcuts, ...patch.shortcuts },
        };
        return structuredClone(settings);
      }),
    getQuickSlots: vi.fn().mockResolvedValue([]),
    queryHistory: vi.fn().mockResolvedValue({ items: [] }),
    getPairingState: vi
      .fn()
      .mockResolvedValue({ available: false, pending: [], paired: [] }),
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
    onPairingChanged: vi.fn().mockReturnValue(vi.fn()),
  };
  return desktop;
}

function mountPage(desktop: ReturnType<typeof createDesktopPort>): VueWrapper {
  Object.defineProperty(window, "clipboardDesktop", {
    configurable: true,
    value: desktop,
  });
  return shallowMount(DesktopSettingsPage, {
    global: {
      stubs: {
        DesktopShortcutControls: false,
        ShortcutRecorder: false,
        "q-btn": true,
        "q-icon": true,
        "q-input": true,
        "q-toggle": true,
        "q-space": true,
      },
    },
  });
}

function editButton(name: string): string {
  const labels: Record<string, string> = {
    toggleTooltip: "Apri/chiudi Tooltip",
    toggleArmory: "Apri/chiudi Quick Armory",
    pauseWatcher: "Pausa/riprendi cattura appunti",
  };
  return `[data-shortcut-name="${name}"] button[aria-label="Modifica scorciatoia: ${labels[name]}"]`;
}

function accelerator(wrapper: VueWrapper, name: string): string {
  return wrapper.get(`[data-shortcut-name="${name}"] .shortcut-key`).text();
}

async function recordTooltip(wrapper: VueWrapper): Promise<void> {
  await wrapper.get(editButton("toggleTooltip")).trigger("click");
  await flushPromises();
  await wrapper
    .get('input[aria-label="Scorciatoia: Apri/chiudi Tooltip"]')
    .trigger("keydown", {
      key: "t",
      ctrlKey: true,
      shiftKey: true,
    });
}

let wrappers: VueWrapper[] = [];

afterEach(() => {
  wrappers.forEach((wrapper) => wrapper.unmount());
  wrappers = [];
  vi.clearAllMocks();
});

describe("Desktop Settings shortcut editor", () => {
  it("persists a quick paste recorder through the same settings transaction", async () => {
    const desktop = createDesktopPort();
    const wrapper = mountPage(desktop);
    wrappers.push(wrapper);
    await flushPromises();
    await wrapper.get('[data-shortcut-name="pasteItem9"] .edit-btn').trigger("click");
    await flushPromises();
    await wrapper.get('input[aria-label="Scorciatoia: Incolla elemento 9"]').trigger("keydown", {
      key: "9", ctrlKey: true, shiftKey: true,
    });
    await flushPromises();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({
      shortcuts: { pasteItem9: "CommandOrControl+Shift+9" },
    });
    expect(accelerator(wrapper, "pasteItem9")).toBe("CommandOrControl+Shift+9");
  });
  it("sends the recorded accelerator as a plain patch and renders it after reload", async () => {
    const desktop = createDesktopPort();
    const first = mountPage(desktop);
    wrappers.push(first);
    await flushPromises();

    await recordTooltip(first);
    await flushPromises();

    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({
      shortcuts: { toggleTooltip: "CommandOrControl+Shift+T" },
    });
    expect(accelerator(first, "toggleTooltip")).toBe(
      "CommandOrControl+Shift+T",
    );

    const reloaded = mountPage(desktop);
    wrappers.push(reloaded);
    await flushPromises();
    expect(accelerator(reloaded, "toggleTooltip")).toBe(
      "CommandOrControl+Shift+T",
    );
  });

  it("keeps the saved accelerator visible and explains a refused registration", async () => {
    const desktop = createDesktopPort();
    desktop.updateDesktopSettings.mockRejectedValueOnce(
      new Error("SHORTCUT_CONFLICT"),
    );
    const page = mountPage(desktop);
    wrappers.push(page);
    await flushPromises();

    await recordTooltip(page);
    await flushPromises();

    expect(accelerator(page, "toggleTooltip")).toBe("CommandOrControl+Shift+V");
    expect(page.get('[data-testid="settings-error"]').text()).toContain(
      "Scorciatoia non disponibile",
    );
  });

  it("rejects a desktop alias that already belongs to another shortcut before IPC", async () => {
    const desktop = createDesktopPort();
    const page = mountPage(desktop);
    wrappers.push(page);
    await flushPromises();

    await page.get(editButton("toggleTooltip")).trigger("click");
    await flushPromises();
    await page
      .get('input[aria-label="Scorciatoia: Apri/chiudi Tooltip"]')
      .trigger("keydown", {
        key: "k",
        ctrlKey: true,
        shiftKey: true,
      });

    expect(desktop.updateDesktopSettings).not.toHaveBeenCalled();
    expect(page.get(".shortcut-recorder [role=alert]").text()).toContain(
      "CommandOrControl+Shift+K",
    );
  });

  it("keeps a committed change successful if optional diagnostics cannot reload", async () => {
    const desktop = createDesktopPort();
    const page = mountPage(desktop);
    wrappers.push(page);
    await flushPromises();
    desktop.getDiagnostics.mockRejectedValueOnce(
      new Error("DIAGNOSTICS_OFFLINE"),
    );

    await recordTooltip(page);
    await flushPromises();

    expect(accelerator(page, "toggleTooltip")).toBe("CommandOrControl+Shift+T");
    expect(page.get('[data-testid="settings-notice"]').text()).toContain(
      "Scorciatoia aggiornata",
    );
    expect(page.find('[data-testid="settings-error"]').exists()).toBe(false);
  });

  it("blocks another shortcut submission while the first save is unresolved", async () => {
    const desktop = createDesktopPort();
    let resolveUpdate!: (value: DesktopSurfaceSettings) => void;
    desktop.updateDesktopSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const page = mountPage(desktop);
    wrappers.push(page);
    await flushPromises();

    await recordTooltip(page);
    await flushPromises();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledTimes(1);
    expect(
      page.get(editButton("toggleArmory")).attributes("disabled"),
    ).toBeDefined();

    await page.get(editButton("toggleArmory")).trigger("click");
    expect(page.find('input[aria-label^="Scorciatoia:"]').exists()).toBe(false);
    expect(desktop.updateDesktopSettings).toHaveBeenCalledTimes(1);

    resolveUpdate({
      ...createDefaultDesktopSettings(),
      shortcuts: {
        ...createDefaultDesktopSettings().shortcuts,
        toggleTooltip: "CommandOrControl+Shift+T",
      },
    });
    await flushPromises();
  });
});

describe("Desktop Settings theme saves", () => {
  it("disables the picker and ignores another selection until the save settles", async () => {
    const desktop = createDesktopPort();
    let resolveUpdate!: (value: SharedSettings) => void;
    desktop.updateSharedSettings.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveUpdate = resolve;
        }),
    );
    const page = mountPage(desktop);
    wrappers.push(page);
    await flushPromises();
    const picker = page.getComponent({ name: "ThemePicker" });
    picker.vm.$emit("update:modelValue", "nord");
    await flushPromises();
    expect(picker.props("disabled")).toBe(true);
    picker.vm.$emit("update:modelValue", "light");
    await flushPromises();
    expect(desktop.updateSharedSettings).toHaveBeenCalledTimes(1);
    resolveUpdate({ ...shared, themeName: "nord" });
    await flushPromises();
    expect(picker.props("modelValue")).toBe("nord");
    expect(picker.props("disabled")).toBe(false);
  });

  it("re-enables the picker and retains the stored theme after refusal", async () => {
    const desktop = createDesktopPort();
    desktop.updateSharedSettings.mockRejectedValueOnce(
      new Error("SAVE_REFUSED"),
    );
    const page = mountPage(desktop);
    wrappers.push(page);
    await flushPromises();
    const picker = page.getComponent({ name: "ThemePicker" });
    picker.vm.$emit("update:modelValue", "nord");
    await flushPromises();
    expect(picker.props("disabled")).toBe(false);
    expect(picker.props("modelValue")).toBe("midnight");
    expect(page.get('[data-testid="settings-error"]').text()).toContain(
      "Operazione non riuscita",
    );
  });
});
