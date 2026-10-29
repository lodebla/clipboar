import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage";
import { createDefaultDesktopSettings, type DesktopSurfaceSettings, type SharedSettings } from "../../../src/shared/desktop-settings";
import { click, key, query, queryAll, renderComponent, settle, text } from "../preact-dom";

vi.mock("../../../src/components/CategoryRuleEditor", () => ({ default: () => null }));
vi.mock("../../../src/components/DesktopBrowserPairing", () => ({ default: () => null }));
vi.mock("../../../src/components/DesktopSecurity", () => ({ default: () => null }));

const shared: SharedSettings = {
  historyLimit: 200, retentionDays: 30, tooltipDensity: "compact", themeName: "midnight", categoryRules: [],
  armoryMode: "chronological", armoryHistoryLimit: 9, armorySize: "standard", dateFormat: "relative",
  showAbsoluteDateInDetail: true, linkPreviews: false, ocrEnabled: true, colorCategory: false, multiPasteSeparator: "newline",
};

function createDesktopPort() {
  let settings = createDefaultDesktopSettings();
  return {
    getCryptoStatus: vi.fn().mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 }),
    getSyncStatus: vi.fn().mockResolvedValue("offline"),
    getDiagnostics: vi.fn().mockResolvedValue({ shortcuts: { conflicts: [] } }),
    getSharedSettings: vi.fn().mockResolvedValue(shared),
    updateSharedSettings: vi.fn(async (patch: Partial<SharedSettings>) => ({ ...shared, ...patch })),
    getDesktopSettings: vi.fn(async () => structuredClone(settings)),
    updateDesktopSettings: vi.fn(async (patch: Partial<DesktopSurfaceSettings>) => {
      settings = { ...settings, ...patch, shortcuts: { ...settings.shortcuts, ...patch.shortcuts } };
      return structuredClone(settings);
    }),
    getQuickSlots: vi.fn().mockResolvedValue([]),
    queryHistory: vi.fn().mockResolvedValue({ items: [] }),
    getPairingState: vi.fn().mockResolvedValue({ available: false, pending: [], paired: [] }),
    getOnboardingState: vi.fn().mockResolvedValue({ active: false, completedAt: 1, browserPairing: "paired" }),
    onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
    onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
    onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
    onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
    onPairingChanged: vi.fn().mockReturnValue(vi.fn()),
  };
}

function renderSettings(desktop: object) {
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
  return renderComponent(DesktopSettingsPage);
}

function editButton(name: string) {
  const labels: Record<string, string> = {
    toggleTooltip: "Apri/chiudi Tooltip", toggleArmory: "Apri/chiudi Quick Armory", pauseWatcher: "Pausa/riprendi cattura appunti",
  };
  return `[data-shortcut-name="${name}"] button[aria-label="Modifica scorciatoia: ${labels[name]}"]`;
}

function accelerator(container: HTMLElement, name: string) {
  return text(query(container, `[data-shortcut-name="${name}"] .shortcut-key`));
}

async function recordTooltip(container: HTMLElement) {
  await click(query(container, editButton("toggleTooltip")));
  await settle();
  await key(query(container, 'input[aria-label="Scorciatoia: Apri/chiudi Tooltip"]'), { key: "t", ctrlKey: true, shiftKey: true });
}

afterEach(() => vi.clearAllMocks());

describe("Desktop Settings shortcut editor", () => {
  it("persists a quick paste recorder through the same settings transaction", async () => {
    const desktop = createDesktopPort();
    const { container } = renderSettings(desktop);
    await settle();
    await click(query(container, '[data-shortcut-name="pasteItem9"] .edit-btn'));
    await settle();
    await key(query(container, 'input[aria-label="Scorciatoia: Incolla elemento 9"]'), { key: "9", ctrlKey: true, shiftKey: true });
    await settle();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({ shortcuts: { pasteItem9: "CommandOrControl+Shift+9" } });
    expect(accelerator(container, "pasteItem9")).toBe("CommandOrControl+Shift+9");
  });

  it("sends the recorded accelerator as a plain patch and renders it after reload", async () => {
    const desktop = createDesktopPort();
    const first = renderSettings(desktop);
    await settle();
    await recordTooltip(first.container);
    await settle();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledWith({ shortcuts: { toggleTooltip: "CommandOrControl+Shift+T" } });
    expect(accelerator(first.container, "toggleTooltip")).toBe("CommandOrControl+Shift+T");

    const reloaded = renderSettings(desktop);
    await settle();
    expect(accelerator(reloaded.container, "toggleTooltip")).toBe("CommandOrControl+Shift+T");
  });

  it("keeps the saved accelerator visible and explains a refused registration", async () => {
    const desktop = createDesktopPort();
    desktop.updateDesktopSettings.mockRejectedValueOnce(new Error("SHORTCUT_CONFLICT"));
    const { container } = renderSettings(desktop);
    await settle();
    await recordTooltip(container);
    await settle();

    expect(accelerator(container, "toggleTooltip")).toBe("CommandOrControl+Shift+V");
    expect(text(query(container, '[data-testid="settings-error"]'))).toContain("Scorciatoia non disponibile");
  });

  it("rejects a desktop alias that already belongs to another shortcut before IPC", async () => {
    const desktop = createDesktopPort();
    const { container } = renderSettings(desktop);
    await settle();
    await click(query(container, editButton("toggleTooltip")));
    await settle();
    await key(query(container, 'input[aria-label="Scorciatoia: Apri/chiudi Tooltip"]'), { key: "k", ctrlKey: true, shiftKey: true });

    expect(desktop.updateDesktopSettings).not.toHaveBeenCalled();
    expect(text(query(container, ".shortcut-recorder [role=alert]"))).toContain("CommandOrControl+Shift+K");
  });

  it("keeps a committed change successful if optional diagnostics cannot reload", async () => {
    const desktop = createDesktopPort();
    const { container } = renderSettings(desktop);
    await settle();
    desktop.getDiagnostics.mockRejectedValueOnce(new Error("DIAGNOSTICS_OFFLINE"));
    await recordTooltip(container);
    await settle();

    expect(accelerator(container, "toggleTooltip")).toBe("CommandOrControl+Shift+T");
    expect(text(query(container, '[data-testid="settings-notice"]'))).toContain("Scorciatoia aggiornata");
    expect(container.querySelector('[data-testid="settings-error"]')).toBeNull();
  });

  it("blocks another shortcut submission while the first save is unresolved", async () => {
    const desktop = createDesktopPort();
    const update = Promise.withResolvers<DesktopSurfaceSettings>();
    desktop.updateDesktopSettings.mockReturnValueOnce(update.promise);
    const { container } = renderSettings(desktop);
    await settle();
    await recordTooltip(container);
    await settle();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledTimes(1);
    expect(query<HTMLButtonElement>(container, editButton("toggleArmory")).disabled).toBe(true);

    await click(query(container, editButton("toggleArmory")));
    expect(container.querySelector('input[aria-label^="Scorciatoia:"]')).toBeNull();
    expect(desktop.updateDesktopSettings).toHaveBeenCalledTimes(1);

    update.resolve({
      ...createDefaultDesktopSettings(),
      shortcuts: { ...createDefaultDesktopSettings().shortcuts, toggleTooltip: "CommandOrControl+Shift+T" },
    });
    await settle();
  });
});

describe("Desktop Settings theme saves", () => {
  it("disables the picker and ignores another selection until the save settles", async () => {
    const desktop = createDesktopPort();
    const update = Promise.withResolvers<SharedSettings>();
    desktop.updateSharedSettings.mockReturnValueOnce(update.promise);
    const { container } = renderSettings(desktop);
    await settle();
    const picker = query(container, ".theme-picker");
    await click(query(picker, '[role="radio"][data-theme-name="nord"]'));
    await settle();
    const radios = queryAll<HTMLButtonElement>(picker, '[role="radio"]');
    expect(radios.length).toBeGreaterThan(0);
    expect(radios.every(radio => radio.disabled)).toBe(true);
    await click(query(picker, '[role="radio"][data-theme-name="light"]'));
    await settle();
    expect(desktop.updateSharedSettings).toHaveBeenCalledTimes(1);
    update.resolve({ ...shared, themeName: "nord" });
    await settle();
    expect(query(picker, '[role="radio"][data-theme-name="nord"]').getAttribute("aria-checked")).toBe("true");
    expect(radios.every(radio => !radio.disabled)).toBe(true);
  });

  it("re-enables the picker and retains the stored theme after refusal", async () => {
    const desktop = createDesktopPort();
    desktop.updateSharedSettings.mockRejectedValueOnce(new Error("SAVE_REFUSED"));
    const { container } = renderSettings(desktop);
    await settle();
    const picker = query(container, ".theme-picker");
    await click(query(picker, '[role="radio"][data-theme-name="nord"]'));
    await settle();
    const radios = queryAll<HTMLButtonElement>(picker, '[role="radio"]');
    expect(radios.length).toBeGreaterThan(0);
    expect(radios.every(radio => !radio.disabled)).toBe(true);
    expect(query(picker, '[role="radio"][data-theme-name="midnight"]').getAttribute("aria-checked")).toBe("true");
    expect(text(query(container, '[data-testid="settings-error"]'))).toContain("Operazione non riuscita");
  });
});
