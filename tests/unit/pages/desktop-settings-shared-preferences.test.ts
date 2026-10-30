import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage";
import { createDefaultDesktopSettings, splitUserSettings, type SharedSettings } from "../../../src/shared/desktop-settings";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";
import { click, fire, input, query, queryAll, renderComponent, settle, text } from "../preact-dom";

vi.mock("../../../src/components/CategoryRuleEditor", () => ({ default: () => null }));
vi.mock("../../../src/components/DesktopBrowserPairing", () => ({ default: () => null }));

function settingsPort(diagnostics: unknown = {}) {
  let shared = splitUserSettings(createDefaultUserSettings()).shared;
  const invalidationListeners: Array<() => void> = [];
  return {
    getCryptoStatus: vi.fn().mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 }),
    getSyncStatus: vi.fn().mockResolvedValue("offline"),
    getDiagnostics: vi.fn().mockResolvedValue(diagnostics),
    getSharedSettings: vi.fn(async () => ({ ...shared })),
    updateSharedSettings: vi.fn(async (patch: Partial<SharedSettings>) => { shared = { ...shared, ...patch }; return { ...shared }; }),
    getDesktopSettings: vi.fn().mockResolvedValue(createDefaultDesktopSettings()),
    updateDesktopSettings: vi.fn().mockResolvedValue(createDefaultDesktopSettings()),
    getQuickSlots: vi.fn().mockResolvedValue([]),
    getThumbnail: vi.fn().mockResolvedValue(null),
    queryHistory: vi.fn().mockResolvedValue({ items: [] }),
    getOnboardingState: vi.fn().mockResolvedValue({ active: false, completedAt: 1, browserPairing: "paired" }),
    onSettingsInvalidated: vi.fn((listener: () => void) => { invalidationListeners.push(listener); return vi.fn(); }),
    onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
    onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
    onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
    invalidateSettings: () => invalidationListeners.forEach(listener => listener()),
  };
}

function renderSettings(diagnostics: unknown = {}) {
  const desktop = settingsPort(diagnostics);
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
  return { desktop, ...renderComponent(DesktopSettingsPage) };
}

function segmented(container: HTMLElement, label: string) {
  const control = queryAll(container, ".settings-segmented").find(candidate => text(query(candidate, ".settings-control__label")) === label);
  if (!control) throw new Error(`Missing segmented control: ${label}`);
  return control;
}

afterEach(() => vi.clearAllMocks());

describe("desktop shared display preferences", () => {
  it("persists Schede and the separator as shared preferences", async () => {
    const { desktop, container } = renderSettings();
    await settle();
    const density = segmented(container, "Densità elenco");
    await click(query(density, '[role="radio"][aria-label="Schede"]'));
    await settle();
    expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ tooltipDensity: "cards" });
    const separator = segmented(container, "Separatore incolla multiplo");
    for (const [label, value] of [["Spazio", "space"], ["Nessuno", "none"], ["A capo", "newline"]]) {
      await click(query(separator, `[role="radio"][aria-label="${label}"]`));
      await settle();
      expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ multiPasteSeparator: value });
      expect((await desktop.getSharedSettings()).multiPasteSeparator).toBe(value);
    }
  });

  it("saves and reloads date, Armory size and link preview settings", async () => {
    const { desktop, container } = renderSettings();
    await settle();
    const dateFormat = query(container, '[data-testid="date-format"]');
    const armorySize = query(container, '[data-testid="armory-size"]');
    const showAbsolute = query<HTMLInputElement>(container, '[data-testid="show-absolute-date-in-detail"] input');
    const linkPreviews = query<HTMLInputElement>(container, '[data-testid="link-previews"] input');

    expect(text(dateFormat)).toContain("Relativa");
    expect(text(dateFormat)).toContain("Esempio:");
    expect(text(armorySize)).toContain("Standard");
    expect(text(armorySize)).toContain("Grande");
    expect(showAbsolute.checked).toBe(true);
    expect(linkPreviews.checked).toBe(false);
    expect(text(container)).toContain("contatta il sito collegato");

    await click(query(dateFormat, '[role="radio"][aria-label="Assoluta"]'));
    await settle();
    expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ dateFormat: "absolute" });
    expect(showAbsolute.disabled).toBe(true);
    expect(text(dateFormat)).toContain("Esempio: 6 ott 2026, 17:38.");

    await click(query(dateFormat, '[role="radio"][aria-label="Relativa"]'));
    await input(showAbsolute, false);
    await click(query(armorySize, '[role="radio"][aria-label="Grande"]'));
    await input(linkPreviews, true);
    await settle();
    expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ showAbsoluteDateInDetail: false });
    expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ armorySize: "large" });
    expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ linkPreviews: true });

    desktop.invalidateSettings();
    await settle();
    expect(query(dateFormat, '[role="radio"][aria-label="Relativa"]').getAttribute("aria-checked")).toBe("true");
    expect(query(armorySize, '[role="radio"][aria-label="Grande"]').getAttribute("aria-checked")).toBe("true");
    expect(showAbsolute.checked).toBe(false);
    expect(linkPreviews.checked).toBe(true);
  });

  it("keeps a newer edit when an earlier save or its reload answers late", async () => {
    const { desktop, container } = renderSettings();
    await settle();
    const defaults = await desktop.getSharedSettings();
    const pending: Array<{ resolve: (value: SharedSettings) => void }> = [];
    desktop.updateSharedSettings.mockImplementation(() => {
      const save = Promise.withResolvers<SharedSettings>();
      pending.push(save);
      return save.promise;
    });
    const dateFormat = query(container, '[data-testid="date-format"]');
    const relative = () => query(dateFormat, '[role="radio"][aria-label="Relativa"]').getAttribute("aria-checked");
    const showAbsolute = query<HTMLInputElement>(container, '[data-testid="show-absolute-date-in-detail"] input');

    await click(query(dateFormat, '[role="radio"][aria-label="Assoluta"]'));
    await click(query(dateFormat, '[role="radio"][aria-label="Relativa"]'));
    // Main has applied only the first save and announces it.
    desktop.getSharedSettings.mockResolvedValueOnce({ ...defaults, dateFormat: "absolute" });
    desktop.invalidateSettings();
    await settle();
    expect(relative()).toBe("true");
    expect(showAbsolute.disabled).toBe(false);

    pending[0]!.resolve({ ...defaults, dateFormat: "absolute" });
    await settle();
    expect(relative()).toBe("true");

    pending[1]!.resolve({ ...defaults, dateFormat: "relative" });
    await settle();
    expect(relative()).toBe("true");
    expect(showAbsolute.disabled).toBe(false);
  });

  it("localizes desktop sync and paste status labels", async () => {
    const { container } = renderSettings({ events: [{ code: "paste", status: "copied-only" }] });
    await settle();
    expect(text(query(container, '[data-testid="sync-status"]'))).toContain("non in linea");
    expect(text(query(container, '[data-testid="last-paste-status"]'))).toContain("solo copiato");
    expect(text(container)).not.toContain("offline");
    expect(text(container)).not.toContain("copied-only");
  });

  it("saves OCR in shared settings and reloads the durable toggle", async () => {
    const { desktop, container } = renderSettings();
    await settle();
    const toggle = query<HTMLInputElement>(container, '[data-testid="ocr-enabled"] input');
    expect(toggle.checked).toBe(true);
    expect(text(query(container, '[data-testid="ocr-help"]'))).toContain("Il testo resta sul dispositivo");
    await input(toggle, false);
    await settle();
    expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ ocrEnabled: false });
    desktop.invalidateSettings();
    await settle();
    expect(toggle.checked).toBe(false);
  });

  it("saves Colors in shared settings and reloads its durable toggle", async () => {
    const { desktop, container } = renderSettings();
    await settle();
    const toggle = query<HTMLInputElement>(container, '[data-testid="color-category"] input');
    expect(toggle.checked).toBe(false);
    expect(text(container)).toContain("Le clip restano anche in Testo.");
    await input(toggle, true);
    await settle();
    expect(desktop.updateSharedSettings).toHaveBeenCalledWith({ colorCategory: true });
    desktop.invalidateSettings();
    await settle();
    expect(toggle.checked).toBe(true);
  });

  it.each([
    ["Numero massimo di clip", "historyLimit", 80, "shared"],
    ["Conservazione (giorni, 0 = illimitata)", "retentionDays", 7, "shared"],
    ["Clip cronologiche (1–20)", "armoryHistoryLimit", 12, "shared"],
    ["Ritardo incolla (ms)", "pasteDelayMs", 250, "surface"],
  ] as const)("keeps %s as a text draft until native change, without saving again on blur", async (label, key, value, scope) => {
    const { desktop, container } = renderSettings();
    await settle();
    const control = queryAll(container, ".cb-text-field").find(candidate =>
      text(query(candidate, ".cb-text-field__label")) === label,
    )!;
    const field = query<HTMLInputElement>(control, 'input[type="number"]');
    const update = scope === "shared" ? desktop.updateSharedSettings : desktop.updateDesktopSettings;

    await act(async () => {
      field.focus();
      field.value = "";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(update).not.toHaveBeenCalled();
    expect(field.value).toBe("");

    await act(async () => {
      field.value = String(value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(update).not.toHaveBeenCalled();
    expect(field.value).toBe(String(value));

    await fire(field, "change");
    await act(async () => field.blur());
    await settle();
    expect(update).toHaveBeenCalledExactlyOnceWith({ [key]: value });
  });

  it("commits a numeric draft once on blur even without a change event", async () => {
    const { desktop, container } = renderSettings();
    await settle();
    const field = queryAll<HTMLInputElement>(container, 'input[type="number"]')[2]!;
    await act(async () => {
      field.focus();
      field.value = "14";
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(desktop.updateSharedSettings).not.toHaveBeenCalled();
    await act(async () => field.blur());
    await settle();
    expect(desktop.updateSharedSettings).toHaveBeenCalledExactlyOnceWith({ armoryHistoryLimit: 14 });
  });
});
