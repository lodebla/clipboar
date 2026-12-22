import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";
import { click, query, queryAll, renderComponent, settle, text } from "../preact-dom";

const navigation = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("../../../src/router", () => ({ navigate: navigation.navigate }));
vi.mock("../../../src/components/CategoryRuleEditor", () => ({ default: () => null }));

const fingerprint = "ABCD-EFGH-JKLM-NPQR";
const pending = { pairingId: "browser_123", label: "Firefox", fingerprint, expiresAt: Date.now() + 300000 };
const paired = { pairingId: "browser_123", label: "Firefox", fingerprint, pairedAt: Date.now() };
const state = (overrides = {}) => ({
  available: true, desktopFingerprint: fingerprint, code: null, pending: [], paired: [], ...overrides,
});
const desktop = {
  getCryptoStatus: vi.fn(), getSyncStatus: vi.fn(), getDiagnostics: vi.fn(),
  getSharedSettings: vi.fn(), getDesktopSettings: vi.fn(), getQuickSlots: vi.fn(),
  queryHistory: vi.fn(), getPairingState: vi.fn(), startPairing: vi.fn(),
  cancelPairing: vi.fn(), approvePairing: vi.fn(), rejectPairing: vi.fn(), revokePairing: vi.fn(),
  onSettingsInvalidated: vi.fn(), onLockStateChanged: vi.fn(), onSyncStatusChanged: vi.fn(),
  onQuickArmoryInvalidated: vi.fn(), onPairingChanged: vi.fn(), getOnboardingState: vi.fn(),
  clearHistory: vi.fn(), restoreDelete: vi.fn(), resetSettings: vi.fn(),
};
const onboarding = (overrides = {}) => ({
  active: false, completedAt: 1, browserPairing: "paired", profileMode: "plain", launchAtLogin: true,
  shortcuts: { toggleTooltip: "Alt+V", toggleArmory: "Alt+K", pauseWatcher: "Alt+P" },
  shortcutConflicts: [], directPaste: false, ...overrides,
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  for (const method of Object.values(desktop)) method.mockReset();
  desktop.getCryptoStatus.mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 });
  desktop.getSyncStatus.mockResolvedValue("offline");
  desktop.getDiagnostics.mockResolvedValue({});
  desktop.getSharedSettings.mockResolvedValue({
    historyLimit: 200, retentionDays: 30, tooltipDensity: "compact", themeName: "midnight", categoryRules: [],
    armoryMode: "chronological", armoryHistoryLimit: 9, armorySize: "standard", dateFormat: "relative",
    showAbsoluteDateInDetail: true, linkPreviews: false,
  });
  desktop.getDesktopSettings.mockResolvedValue(createDefaultDesktopSettings());
  desktop.getQuickSlots.mockResolvedValue([]);
  desktop.queryHistory.mockResolvedValue({ items: [] });
  desktop.getPairingState.mockResolvedValue(state());
  desktop.getOnboardingState.mockResolvedValue(onboarding());
  navigation.navigate.mockReset();
  for (const name of ["onSettingsInvalidated", "onLockStateChanged", "onSyncStatusChanged", "onQuickArmoryInvalidated", "onPairingChanged"] as const) {
    desktop[name].mockReturnValue(vi.fn());
  }
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function clickButton(container: HTMLElement, label: string) {
  const button = queryAll(container, "button").find(candidate => text(candidate) === label);
  if (!button) throw new Error(`Missing button: ${label}`);
  await click(button);
  await settle();
}

describe("desktop browser pairing", () => {
  it("exposes desktop history density without a popup density control", async () => {
    const { container } = renderComponent(DesktopSettingsPage);
    await settle();
    const labels = queryAll(container, ".settings-segmented .settings-control__label").map(text);
    expect(labels).toContain("Densità elenco");
    expect(labels).not.toContain("Densità Popup");
  });

  it("displays an expiring code, handles pending approval, and refreshes on pairing change", async () => {
    const { container, unmount } = renderComponent(DesktopSettingsPage);
    try {
      await settle();
      desktop.startPairing.mockResolvedValue({ code: "ABCDEFGH", expiresAt: Date.now() + 300000 });
      desktop.getPairingState.mockResolvedValueOnce(state({ code: { code: "ABCDEFGH", expiresAt: Date.now() + 300000 } }));
      await clickButton(container, "Associa un browser");
      expect(text(query(container, '[data-testid="pairing-code"]'))).toBe("ABCDEFGH");

      desktop.getPairingState.mockResolvedValueOnce(state({ pending: [pending] }));
      desktop.onPairingChanged.mock.calls[0][0]({ type: "pairing-changed" });
      await settle();
      expect(text(query(container, '[data-testid="pairing-pending-fingerprint"]'))).toContain(fingerprint);
      expect(text(container)).toContain("Approva solo se nel browser è mostrata la stessa impronta digitale.");
      desktop.approvePairing.mockResolvedValue(state({ paired: [paired] }));
      await clickButton(container, "Approva");
      expect(desktop.approvePairing).toHaveBeenCalledWith("browser_123");
      expect(text(container)).toContain("Associato il");
    } finally {
      unmount();
    }
    expect(desktop.onPairingChanged.mock.results[0].value).toHaveBeenCalledOnce();
  });

  it("moves keyboard focus to the generated code and back to the pairing action on cancel", async () => {
    const { container, unmount } = renderComponent(DesktopSettingsPage);
    try {
      await settle();
      const action = () => query<HTMLButtonElement>(container, ".desktop-browser-pairing button");
      action().focus();
      desktop.getPairingState.mockResolvedValueOnce(state({ code: { code: "ABCDEFGH", expiresAt: Date.now() + 300000 } }));
      await clickButton(container, "Associa un browser");
      expect(document.activeElement).toBe(query(container, '[data-testid="pairing-code"]'));
      action().focus();
      desktop.cancelPairing.mockResolvedValue(state());
      await clickButton(container, "Annulla");
      expect(document.activeElement).toBe(action());
      expect(text(action())).toBe("Associa un browser");
    } finally {
      unmount();
    }
  });

  it("does not revoke without confirmation or offer pairing without the Windows key store", async () => {
    desktop.getPairingState.mockResolvedValue(state({ available: false, paired: [paired] }));
    const { container } = renderComponent(DesktopSettingsPage);
    await settle();
    expect(text(container)).toContain("archivio chiavi di Windows");
    expect(queryAll(container, "button").some(button => text(button) === "Associa un browser")).toBe(false);
    desktop.getPairingState.mockResolvedValueOnce(state({ paired: [paired] }));
    desktop.onPairingChanged.mock.calls[0][0]({ type: "pairing-changed" });
    await settle();
    // The desktop dialog plugin's window.confirm resolves the answer asynchronously.
    const confirm = vi.fn().mockResolvedValue(false);
    vi.stubGlobal("confirm", confirm);
    await clickButton(container, "Revoca");
    expect(confirm).toHaveBeenCalledOnce();
    expect(desktop.revokePairing).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    desktop.revokePairing.mockResolvedValue(state());
    await clickButton(container, "Revoca");
    expect(desktop.revokePairing).toHaveBeenCalledWith("browser_123");
  });

  it("clears history and resets settings only after the asynchronous confirmation accepts", async () => {
    const { container } = renderComponent(DesktopSettingsPage);
    await settle();
    const confirm = vi.fn().mockResolvedValue(false);
    vi.stubGlobal("confirm", confirm);
    await clickButton(container, "Svuota cronologia");
    await clickButton(container, "Ripristina impostazioni");
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(desktop.clearHistory).not.toHaveBeenCalled();
    expect(desktop.resetSettings).not.toHaveBeenCalled();

    confirm.mockResolvedValue(true);
    desktop.clearHistory.mockResolvedValue({ undoToken: "undo_1", expiresAt: Date.now() + 6000 });
    desktop.resetSettings.mockResolvedValue(undefined);
    await clickButton(container, "Svuota cronologia");
    await clickButton(container, "Ripristina impostazioni");
    expect(desktop.clearHistory).toHaveBeenCalledOnce();
    expect(desktop.resetSettings).toHaveBeenCalledOnce();
  });

  it("removes clear-history Undo at the store deadline and leaves focus on Dati", async () => {
    vi.stubGlobal("confirm", vi.fn().mockResolvedValue(true));
    const { container } = renderComponent(DesktopSettingsPage);
    await settle();
    desktop.clearHistory.mockImplementation(async () => ({ undoToken: "short", expiresAt: Date.now() + 700 }));
    await clickButton(container, "Svuota cronologia");
    const undo = '[data-testid="settings-undo-clear"]';
    query(container, undo).focus();
    await vi.advanceTimersByTimeAsync(701);
    await settle();
    expect(container.querySelector(undo)).toBeNull();
    expect(document.activeElement).toBe(query(container, "#settings-data"));
    expect(text(query(container, '[role="status"][data-testid="settings-notice"]'))).toContain("Cronologia svuotata");
    expect(desktop.restoreDelete).not.toHaveBeenCalled();
  });

  it("restores only the latest clear and does not lose keyboard focus", async () => {
    vi.stubGlobal("confirm", vi.fn().mockResolvedValue(true));
    const { container } = renderComponent(DesktopSettingsPage);
    await settle();
    desktop.clearHistory.mockResolvedValueOnce({ undoToken: "first", expiresAt: Date.now() + 700 });
    await clickButton(container, "Svuota cronologia");
    desktop.clearHistory.mockResolvedValueOnce({ undoToken: "second", expiresAt: Date.now() + 6000 });
    await clickButton(container, "Svuota cronologia");
    await vi.advanceTimersByTimeAsync(701);
    const undo = query(container, '[data-testid="settings-undo-clear"]');
    undo.focus();
    await click(undo);
    await settle();
    expect(desktop.restoreDelete).toHaveBeenCalledExactlyOnceWith("second");
    expect(document.activeElement).toBe(query(container, "#settings-data"));
    expect(text(query(container, '[data-testid="settings-notice"]'))).toContain("Cronologia ripristinata");
  });

  it("continues first-run onboarding and flags a postponed browser pairing as incomplete", async () => {
    desktop.getOnboardingState.mockResolvedValue(onboarding({ active: true, completedAt: null, browserPairing: "pending" }));
    const first = renderComponent(DesktopSettingsPage);
    await settle();
    expect(navigation.navigate).toHaveBeenCalledWith("/onboarding", { replace: true });
    first.unmount();

    navigation.navigate.mockReset();
    desktop.getOnboardingState.mockResolvedValue(onboarding({ browserPairing: "postponed" }));
    const { container } = renderComponent(DesktopSettingsPage);
    await settle();
    expect(navigation.navigate).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="release-incomplete"]')).not.toBeNull();
    // Pairing later from Settings clears it (main persists the transition).
    desktop.getOnboardingState.mockResolvedValue(onboarding({ browserPairing: "paired" }));
    desktop.getPairingState.mockResolvedValueOnce(state({ paired: [paired] }));
    desktop.onPairingChanged.mock.calls.at(-1)![0]({ type: "pairing-changed" });
    await settle();
    expect(container.querySelector('[data-testid="release-incomplete"]')).toBeNull();
  });
});
