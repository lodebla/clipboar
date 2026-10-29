import { afterEach, describe, expect, it, vi } from "vitest";
import DesktopSettingsPage from "../../../src/pages/DesktopSettingsPage";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";
import { click, input, listboxFor, query, queryAll, renderComponent, settle, text } from "../preact-dom";

vi.mock("../../../src/components/CategoryRuleEditor", () => ({ default: () => null }));
vi.mock("../../../src/components/DesktopBrowserPairing", () => ({ default: () => null }));

function fixture() {
  return {
    getCryptoStatus: vi.fn().mockResolvedValue({ mode: "plain", locked: false, keyVersion: 0 }),
    getSyncStatus: vi.fn().mockResolvedValue("offline"),
    getDiagnostics: vi.fn().mockResolvedValue({}),
    getSharedSettings: vi.fn().mockResolvedValue({
      historyLimit: 200, retentionDays: 30, tooltipDensity: "compact", themeName: "midnight", categoryRules: [],
      armoryMode: "chronological", armoryHistoryLimit: 9, armorySize: "standard", dateFormat: "relative",
      showAbsoluteDateInDetail: true, linkPreviews: false,
    }),
    getDesktopSettings: vi.fn().mockResolvedValue(createDefaultDesktopSettings()),
    getQuickSlots: vi.fn().mockResolvedValue([]),
    getThumbnail: vi.fn().mockResolvedValue(null),
    queryHistory: vi.fn().mockResolvedValue({ items: [] }),
    getOnboardingState: vi.fn().mockResolvedValue({ active: false, completedAt: 1, browserPairing: "paired" }),
    onSettingsInvalidated: vi.fn().mockReturnValue(vi.fn()),
    onLockStateChanged: vi.fn().mockReturnValue(vi.fn()),
    onSyncStatusChanged: vi.fn().mockReturnValue(vi.fn()),
    onQuickArmoryInvalidated: vi.fn().mockReturnValue(vi.fn()),
  };
}

function renderSettings(desktop: object) {
  Object.defineProperty(window, "clipboardDesktop", { configurable: true, value: desktop });
  return renderComponent(DesktopSettingsPage);
}

function slotPicker(container: HTMLElement) {
  const picker = queryAll(container, ".settings-select").find(control =>
    text(query(control, ".settings-control__label")) === "Assegna allo slot 1",
  );
  if (!picker) throw new Error("Slot picker not found");
  return picker;
}

afterEach(() => vi.clearAllMocks());

describe("desktop Settings opening", () => {
  it("renders primary settings without waiting for crypto, sync or diagnostics", async () => {
    const desktop = fixture();
    const pending = Promise.withResolvers<never>();
    desktop.getCryptoStatus.mockReturnValue(pending.promise);
    desktop.getSyncStatus.mockReturnValue(pending.promise);
    desktop.getDiagnostics.mockReturnValue(pending.promise);
    const { container } = renderSettings(desktop);
    await settle();
    expect(container.querySelector("#settings-history")).not.toBeNull();
    expect(desktop.getSharedSettings).toHaveBeenCalledOnce();
    expect(desktop.getSyncStatus).toHaveBeenCalledOnce();
    expect(desktop.getDiagnostics).toHaveBeenCalledOnce();
    expect(text(query(container, '[data-testid="crypto-status"]'))).toContain("Caricamento");
    expect(text(query(container, '[data-testid="crypto-status"]'))).not.toContain("Profilo non cifrato");
  });

  it("loads slot choices concurrently with thumbnail requests", async () => {
    const desktop = fixture();
    desktop.getQuickSlots.mockResolvedValue([
      { slot: 1, item: { id: "image", timestamp: 1, type: "image", preview: "", isPinned: false } },
    ]);
    desktop.getThumbnail.mockReturnValue(Promise.withResolvers<never>().promise);
    const { container } = renderSettings(desktop);
    await settle();
    expect(container.querySelector("#settings-armory")).not.toBeNull();
    expect(desktop.queryHistory).toHaveBeenCalledOnce();
  });

  it("updates the locked-profile message when crypto status arrives after the settings failure", async () => {
    const desktop = fixture();
    const status = Promise.withResolvers<{ mode: string; locked: boolean; keyVersion: number }>();
    desktop.getCryptoStatus.mockReturnValue(status.promise);
    desktop.getSharedSettings.mockRejectedValue(new Error("PROFILE_LOCKED"));
    const { container } = renderSettings(desktop);
    await settle();
    expect(text(query(container, '[data-testid="settings-error"]'))).toContain("Impossibile");
    status.resolve({ mode: "encrypted", locked: true, keyVersion: 1 });
    await settle();
    expect(text(query(container, '[data-testid="settings-error"]'))).toContain("Il profilo è bloccato");
    expect(text(query(container, '[data-testid="crypto-status"]'))).toContain("Profilo cifrato");
  });

  it("ignores a stale crypto response after a newer settings reload", async () => {
    const desktop = fixture();
    const oldStatus = Promise.withResolvers<{ mode: string; locked: boolean; keyVersion: number }>();
    desktop.getCryptoStatus.mockReturnValueOnce(oldStatus.promise);
    const { container } = renderSettings(desktop);
    await settle();
    const invalidated = desktop.onSettingsInvalidated.mock.calls[0]?.[0] as () => void;
    invalidated();
    await settle();
    oldStatus.resolve({ mode: "encrypted", locked: true, keyVersion: 1 });
    await settle();
    expect(text(query(container, '[data-testid="crypto-status"]'))).toContain("Profilo non cifrato");
    expect(container.querySelector('[data-testid="settings-error"]')).toBeNull();
  });

  it("reports unavailable crypto status without blocking primary controls", async () => {
    const desktop = fixture();
    desktop.getCryptoStatus.mockRejectedValue(new Error("UNAVAILABLE"));
    const { container } = renderSettings(desktop);
    await settle();
    expect(container.querySelector("#settings-history")).not.toBeNull();
    expect(text(query(container, '[data-testid="crypto-status"]'))).toContain("non disponibile");
  });

  it("does not let the initial slot query overwrite a newer user search", async () => {
    vi.useFakeTimers();
    const desktop = fixture();
    const initial = Promise.withResolvers<{ items: unknown[] }>();
    desktop.queryHistory.mockReturnValueOnce(initial.promise);
    desktop.queryHistory.mockResolvedValue({ items: [{ id: "new", type: "text", preview: "new result" }] });
    const { container, unmount } = renderSettings(desktop);
    try {
      await settle();
      const picker = slotPicker(container);
      const trigger = query(picker, '[role="combobox"]');
      await click(trigger);
      await input(query<HTMLInputElement>(document, '[type="search"]'), "new");
      await vi.advanceTimersByTimeAsync(180);
      await settle();
      initial.resolve({ items: [{ id: "old", type: "text", preview: "old result" }] });
      await settle();
      const listbox = listboxFor(trigger);
      expect(listbox.querySelector('[role="option"][aria-label="Testo: new result"]')).not.toBeNull();
      expect(listbox.querySelector('[role="option"][aria-label="Testo: old result"]')).toBeNull();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  it("discards a slot search when a profile lock reload starts", async () => {
    vi.useFakeTimers();
    const desktop = fixture();
    const search = Promise.withResolvers<{ items: unknown[] }>();
    const { container, unmount } = renderSettings(desktop);
    try {
      await settle();
      desktop.queryHistory.mockResolvedValueOnce({ items: [] }).mockReturnValueOnce(search.promise);
      const picker = slotPicker(container);
      await click(query(picker, '[role="combobox"]'));
      await input(query<HTMLInputElement>(document, '[type="search"]'), "private");
      await vi.advanceTimersByTimeAsync(180);
      await settle();
      desktop.getSharedSettings.mockRejectedValue(new Error("PROFILE_LOCKED"));
      desktop.getCryptoStatus.mockResolvedValue({ mode: "encrypted", locked: true, keyVersion: 1 });
      const locked = desktop.onLockStateChanged.mock.calls[0]?.[0] as () => void;
      locked();
      await settle();
      search.resolve({ items: [{ id: "old", type: "text", preview: "private result" }] });
      await settle();
      expect(container.querySelector("#settings-armory")).toBeNull();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });
});
