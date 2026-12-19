import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { DesktopTooltipShell } from "../../../src/desktop/DesktopTooltipShell";
import { DEFAULT_DESKTOP_SETTINGS, type DesktopSurfaceSettings, type SharedSettings } from "../../../src/shared/desktop-settings";
import type { ClipboardDesktopApi, CryptoStatusSnapshot } from "../../../src/types/desktop-bridge";
import type { OverlayState } from "../../../src/shared/desktop-overlay";



const container = document.createElement("div");
document.body.appendChild(container);
const flush = async () => act(async () => { await Promise.resolve(); });

async function drawerOpener() {
  const button = container.querySelector<HTMLButtonElement>("button[aria-label='Impostazioni rapide']")!;
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  return button;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => (resolve = resolvePromise));
  return { promise, resolve };
}


function desktop() {
  const overlayListeners = new Set<(event: { state: OverlayState }) => void>();
  const lockListeners = new Set<(event: { locked: boolean }) => void>();
  const api = {
    getSharedSettings: vi.fn<ClipboardDesktopApi["getSharedSettings"]>(async () => ({
      historyLimit: 100, retentionDays: 30, tooltipDensity: "compact",
      themeName: "midnight", categoryRules: [], armoryMode: "chronological",
      armoryHistoryLimit: 5, armorySize: "standard", dateFormat: "relative",
      showAbsoluteDateInDetail: true, linkPreviews: false,
      ocrEnabled: true, colorCategory: false, multiPasteSeparator: "newline",
    })),
    queryHistory: vi.fn(async () => ({
      success: true,
      items: [
        {
          id: "clip-1",
          timestamp: 1,
          type: "text" as const,
          preview: "first",
          isPinned: false,
          source: "desktop" as const,
          hasPayload: true,
          thumbnailState: "missing" as const,
        },
        {
          id: "clip-2",
          timestamp: 2,
          type: "text" as const,
          preview: "second",
          isPinned: false,
          source: "desktop" as const,
          hasPayload: true,
          thumbnailState: "missing" as const,
        },
      ],
      revision: 1,
      token: 1,
      hasMore: false,
      reset: false,
      facets: { tabCounts: { all: 2, text: 2 }, languages: [], apps: [], formats: [] },
    })),
    getPayload: vi.fn(async (id: string) => ({
      success: true,
      payload: { id, type: "text" as const, content: `${id} full payload` },
    })),
    getQuickSlots: vi.fn(async () => []),
    getDesktopSettings: vi.fn(async () => ({ ...DEFAULT_DESKTOP_SETTINGS })),
    paste: vi.fn(async () => ({
      status: "copied-only" as const,
      copied: true,
      injected: false,
      adapter: "window-keystroke" as const,
      diagnosticCode: "target.missing",
    })),
    copyItem: vi.fn(async () => ({ copied: true, diagnosticCode: "copy.success" })),
    copyItems: vi.fn(async () => ({ copied: true, diagnosticCode: "copy.success" })),

    updateDesktopSettings: vi.fn(async (_patch: Partial<DesktopSurfaceSettings>): Promise<DesktopSurfaceSettings> => { throw new Error("offline"); }),
    updateSharedSettings: vi.fn(async (_patch: Partial<SharedSettings>): Promise<SharedSettings> => { throw new Error("offline"); }),
    getCryptoStatus: vi.fn<ClipboardDesktopApi["getCryptoStatus"]>(async () => ({ mode: "encrypted", locked: false, keyVersion: 1 })),
    getSyncStatus: vi.fn(async () => "offline"),
    getOverlayState: vi.fn(async (): Promise<OverlayState> => ({ surface: "tooltip", visible: true, target: null, pasteWarmup: null })),
    onSettingsInvalidated: (_listener: () => void) => () => {},
    onLockStateChanged: (listener: (event: { locked: boolean }) => void) => {
      lockListeners.add(listener);
      return () => lockListeners.delete(listener);
    },
    setLocked(locked: boolean) {
      for (const listener of lockListeners) listener({ locked });
    },
    onSyncStatusChanged: () => () => {},
    onOverlayStateChanged: (listener: (event: { state: OverlayState }) => void) => {
      overlayListeners.add(listener);
      return () => overlayListeners.delete(listener);
    },
    setOverlayState(state: OverlayState) {
      for (const listener of overlayListeners) listener({ state });
    },
    onHistoryInvalidated: () => () => {},
    onQuickArmoryInvalidated: () => () => {},
    hideTooltip: vi.fn(async () => undefined),
  };
  return api;
}

afterEach(() => render(null, container));

describe("desktop tooltip feedback", () => {
  it("handles Escape as soon as the Tooltip shell is mounted, before passive effects", () => {
    const api = desktop();
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    expect(container.querySelector("#clipboard-manager-tooltip")).not.toBeNull();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(api.hideTooltip).toHaveBeenCalledTimes(1);
    render(null, container);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect(api.hideTooltip).toHaveBeenCalledTimes(1);
  });
  it("uses the current window's suggestions despite a late initial read, then forgets them on lock", async () => {
    const api = desktop();
    const initial = Promise.withResolvers<OverlayState>();
    api.getOverlayState.mockReturnValue(initial.promise);
    api.getDesktopSettings.mockResolvedValue({ ...DEFAULT_DESKTOP_SETTINGS, contextualRanking: true });
    await act(async () => render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container));
    const first = () => container.querySelector<HTMLElement>(".clipboard-item")?.dataset.itemId;
    await vi.waitFor(() => expect(first()).toBe("clip-1"));
    await act(async () => api.setOverlayState({
      surface: "tooltip", visible: true, pasteWarmup: null,
      target: { label: "editor", adapter: "window-keystroke", capturedAt: 1, suggestedIds: ["clip-2"] },
    }));
    await act(async () => initial.resolve({ surface: "tooltip", visible: false, target: null, pasteWarmup: null }));
    expect(first()).toBe("clip-2");
    await act(async () => api.setLocked(true));
    expect(first()).toBeUndefined();
    await act(async () => api.setLocked(false));
    await vi.waitFor(() => expect(first()).toBe("clip-1"));
  });

  it("announces the captured target, copy-only mode and live helper warm-up", async () => {
    const api = desktop();
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>(".pin-btn")?.disabled).toBe(false));
    await flush();
    const target = { label: "notepad.exe", adapter: "window-keystroke", capturedAt: 1 } as const;
    const cases = [
      { target, warmup: null, state: "connected", label: "notepad.exe", explanation: "Incolla in notepad.exe" },
      { target: null, warmup: null, state: "copy-only", label: "Solo copia", explanation: "Nessuna destinazione catturata" },
      { target: null, warmup: "starting", state: "starting", label: "Avvio incolla diretto…", explanation: "Incolla diretto in avvio: per ora Invio copia la clip negli appunti, poi incolla tu con Ctrl+V." },
      { target: null, warmup: "ready-next-open", state: "ready-next-open", label: "Incolla diretto pronto", explanation: "Pronto dalla prossima apertura: questa volta Invio copia negli appunti." },
    ] as const;
    for (const item of cases) {
      await act(async () => api.setOverlayState({ surface: "tooltip", visible: true, target: item.target, pasteWarmup: item.warmup }));
      const status = container.querySelector("[data-testid='tooltip-target-status']");
      expect(status?.getAttribute("data-state")).toBe(item.state);
      expect(status?.getAttribute("title")).toBe(item.explanation);
      const notice = container.querySelector("[data-testid='tooltip-paste-warmup-notice']");
      const liveStatus = item.warmup ? notice : status;
      expect(liveStatus?.getAttribute("role")).toBe("status");
      expect(liveStatus?.getAttribute("aria-live")).toBe("polite");
      if (item.warmup) {
        expect(status?.hasAttribute("aria-live")).toBe(false);
        expect(notice?.textContent).toBe(item.warmup === "starting"
          ? "Incolla diretto in avvio: per ora Invio copia la clip, poi incolli tu con Ctrl+V."
          : "Incolla diretto pronto dalla prossima apertura. Per questa volta Invio copia.");
      } else {
        expect(notice).toBeNull();
      }
      expect(status?.querySelector(".desktop-target-label")?.textContent).toBe(item.label);
      expect(status?.querySelector(".desktop-sr-only")?.textContent).toBe(item.explanation);
      expect(status?.querySelector("svg")).not.toBeNull();
    }
    expect(api.paste).not.toHaveBeenCalled();
  });

  it("reports a failed pin and keeps the persisted pin state", async () => {
    const api = desktop();
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>(".pin-btn")?.disabled).toBe(false));
    await act(async () => { container.querySelector<HTMLButtonElement>(".pin-btn")!.click(); });
    await flush();
    expect(container.querySelector("[data-testid='tooltip-feedback']")?.textContent).toContain("riprova");
    expect(container.querySelector("[data-testid='tooltip-feedback']")?.getAttribute("role")).toBe("alert");
    expect(container.querySelector(".pin-btn")?.getAttribute("aria-pressed")).toBe("false");
    expect(api.updateDesktopSettings).toHaveBeenCalledTimes(1);
  });

  it("confirms a successful pin only after persistence", async () => {
    const api = desktop();
    api.updateDesktopSettings.mockImplementation(async (patch) => ({ ...DEFAULT_DESKTOP_SETTINGS, ...patch }));
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    await flush();
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>(".pin-btn")?.disabled).toBe(false));
    await act(async () => { container.querySelector<HTMLButtonElement>(".pin-btn")!.click(); });
    await flush();
    expect(api.updateDesktopSettings).toHaveBeenCalledWith({ tooltipPinned: true });
    expect(container.querySelector(".pin-btn")?.getAttribute("data-saved")).toBe("true");
    expect(container.querySelector(".pin-btn")?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("[data-testid='tooltip-feedback']")).toBeNull();
  });

  it("persists the last pin click even when the first save and its refresh are slow", async () => {
    const api = desktop();
    const first = deferred<DesktopSurfaceSettings>();
    const stale = deferred<DesktopSurfaceSettings>();
    let invalidate!: (event: { namespace: "desktop" }) => void;
    api.onSettingsInvalidated = (listener: () => void) => {
      invalidate = listener;
      return () => {};
    };
    api.updateDesktopSettings.mockImplementationOnce(() => first.promise)
      .mockImplementation(async (patch) => ({ ...DEFAULT_DESKTOP_SETTINGS, ...patch }));
    await act(async () => render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container));
    const pin = container.querySelector<HTMLButtonElement>(".pin-btn")!;
    await vi.waitFor(() => expect(pin.disabled).toBe(false));
    await act(async () => { pin.click(); pin.click(); });
    expect(api.updateDesktopSettings).toHaveBeenCalledTimes(1);
    api.getDesktopSettings.mockImplementationOnce(() => stale.promise);
    await act(async () => invalidate({ namespace: "desktop" }));
    await act(async () => first.resolve({ ...DEFAULT_DESKTOP_SETTINGS, tooltipPinned: true }));
    await flush();
    expect(api.updateDesktopSettings.mock.calls.map(([patch]) => patch.tooltipPinned)).toEqual([true, false]);
    await act(async () => stale.resolve({ ...DEFAULT_DESKTOP_SETTINGS, tooltipPinned: true }));
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(pin.getAttribute("data-saved")).toBe("true");
  });

  it("keeps keyboard focus in quick settings and returns it on Escape or close", async () => {
    const api = desktop();
    await act(async () => render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container));

    const opener = await drawerOpener();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Filtri"]')!.click());
    expect(container.querySelector('[role="dialog"][aria-label="Filtri"]')).not.toBeNull();
    const press = async (target: Element, key: string, shiftKey = false) => {
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
      });
    };
    opener.focus();
    await act(async () => opener.click());
    const close = container.querySelector<HTMLButtonElement>("button[aria-label='Chiudi impostazioni rapide']")!;
    const fullSettings = container.querySelector<HTMLButtonElement>(".desktop-drawer__link")!;
    expect(document.activeElement).toBe(close);
    expect(container.querySelector(".clipboard-tooltip-content")?.hasAttribute("inert")).toBe(true);
    await press(close, "Tab", true);
    expect(document.activeElement).toBe(fullSettings);
    await press(fullSettings, "Tab");
    expect(document.activeElement).toBe(close);
    await press(close, "Escape");
    expect(document.activeElement).toBe(opener);
    expect(container.querySelector('[role="dialog"][aria-label="Filtri"]')).not.toBeNull();
    expect(api.hideTooltip).not.toHaveBeenCalled();

    await act(async () => opener.click());
    expect(document.activeElement).toBe(close);
    await act(async () => close.click());
    expect(document.activeElement).toBe(opener);
  });

  it("dismisses quick settings on lock and keeps it closed after unlocking", async () => {
    const api = desktop();
    await act(async () => render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container));

    const opener = await drawerOpener();
    await act(async () => opener.click());
    expect(container.querySelector(".desktop-drawer")).not.toBeNull();
    await act(async () => api.setLocked(true));
    expect(container.querySelector(".desktop-drawer")).toBeNull();
    expect(opener.disabled).toBe(true);
    expect(container.querySelector(".desktop-unlock")).not.toBeNull();

    await act(async () => api.setLocked(false));
    expect(opener.disabled).toBe(false);
    expect(container.querySelector(".desktop-drawer")).toBeNull();
  });

  it("does not reveal history if an old unlocked read arrives after a locked reopening", async () => {
    const api = desktop();
    const initial = deferred<CryptoStatusSnapshot>();
    api.getCryptoStatus.mockReturnValueOnce(initial.promise)
      .mockResolvedValue({ mode: "encrypted", keyVersion: 1, locked: true });
    await act(async () => render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container));
    const state = { surface: "tooltip" as const, target: null, pasteWarmup: null };
    await act(async () => api.setOverlayState({ ...state, visible: false }));
    await act(async () => api.setOverlayState({ ...state, visible: true }));
    await act(async () => initial.resolve({ mode: "encrypted", keyVersion: 1, locked: false }));
    expect(container.querySelector(".desktop-unlock")).not.toBeNull();
    expect(container.querySelector(".clipboard-item")).toBeNull();
  });

  it("reports a failed drawer save and restores the control", async () => {
    const api = desktop();
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    const opener = await drawerOpener();
    await act(async () => opener.click());
    await flush();
    const checkbox = container.querySelector<HTMLInputElement>(".desktop-drawer input[type='checkbox']")!;
    await act(async () => { checkbox.click(); });
    await flush();
    expect(checkbox.checked).toBe(true);
    expect(container.querySelector("[data-testid='tooltip-feedback']")?.textContent).toContain("riprova");
    expect(container.querySelector("[data-testid='tooltip-feedback']")?.getAttribute("role")).toBe("alert");
  });
  it("confirms a persisted drawer change beside its control", async () => {
    const api = desktop();
    api.updateDesktopSettings.mockImplementation(async (patch) => ({ ...DEFAULT_DESKTOP_SETTINGS, ...patch }));
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    const opener = await drawerOpener();
    await act(async () => opener.click());
    await flush();
    const checkbox = container.querySelector<HTMLInputElement>(".desktop-drawer input[type='checkbox']")!;
    await act(async () => { checkbox.click(); });
    await flush();
    expect(checkbox.checked).toBe(false);
    expect(checkbox.closest("label")?.getAttribute("data-saved")).toBe("true");
    expect(container.querySelector("[data-testid='tooltip-feedback']")).toBeNull();
  });

  it("persists Armory size and date format through the quick settings drawer", async () => {
    const api = desktop();
    let persisted: SharedSettings = {
      historyLimit: 100,
      retentionDays: 30,
      tooltipDensity: "compact",
      themeName: "midnight",
      categoryRules: [],
      armoryMode: "chronological",
      armoryHistoryLimit: 5,
      armorySize: "standard",
      dateFormat: "relative",
      showAbsoluteDateInDetail: true,
      linkPreviews: false,
      ocrEnabled: true,
      colorCategory: false,
      multiPasteSeparator: "newline",
    };
    let invalidateSettings: Parameters<
      ClipboardDesktopApi["onSettingsInvalidated"]
    >[0] = () => {};
    api.getSharedSettings.mockImplementation(async () => ({ ...persisted }));
    api.updateSharedSettings.mockImplementation(async (patch) => {
      persisted = { ...persisted, ...patch };
      return { ...persisted };
    });
    api.onSettingsInvalidated = (listener: () => void) => {
      invalidateSettings = listener;
      return () => {};
    };
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    const opener = await drawerOpener();
    await act(async () => opener.click());
    await flush();

    const dateFormatRadios = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[role="radiogroup"][aria-label="Formato data"] [role="radio"]',
      ),
    );
    const armorySizeRadios = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[role="radiogroup"][aria-label="Dimensione Quick Armory"] [role="radio"]',
      ),
    );
    await act(async () => dateFormatRadios[1]!.click());
    await flush();
    await act(async () => armorySizeRadios[1]!.click());
    await flush();

    expect(api.updateSharedSettings).toHaveBeenCalledWith({
      dateFormat: "absolute",
    });
    expect(api.updateSharedSettings).toHaveBeenCalledWith({
      armorySize: "large",
    });
    expect(persisted).toMatchObject({
      dateFormat: "absolute",
      armorySize: "large",
    });

    await act(async () =>
      invalidateSettings({
        type: "settings-invalidated",
        namespace: "shared",
      }),
    );
    await flush();
    expect(
      container.querySelector('[role="radiogroup"][aria-label="Formato data"] [aria-checked="true"]')?.textContent,
    ).toContain("Assoluta");
    expect(
      container.querySelector('[role="radiogroup"][aria-label="Dimensione Quick Armory"] [aria-checked="true"]')?.textContent,
    ).toContain("Grande");
  });

  it("deduplicates an item copy while the desktop IPC request is pending", async () => {
    const api = desktop();
    const pending = deferred<{ copied: boolean; diagnosticCode: string }>();
    api.copyItem.mockReturnValue(pending.promise);
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-item-id="clip-1"]')).not.toBeNull(),
    );
    const copy = container.querySelector<HTMLButtonElement>(
      '[data-item-id="clip-1"] [aria-label="Copia negli appunti"]',
    )!;

    await act(async () => {
      copy.click();
      copy.click();
      expect(api.copyItem).toHaveBeenCalledTimes(1);
      pending.resolve({ copied: true, diagnosticCode: "copy.success" });
      await flush();
    });
    expect(api.copyItem).toHaveBeenCalledWith({
      itemId: "clip-1",
      source: "tooltip",
    });
  });

  it("deduplicates a bulk copy while the desktop IPC request is pending", async () => {
    const api = desktop();
    const pending = deferred<{ copied: boolean; diagnosticCode: string }>();
    api.copyItems.mockReturnValue(pending.promise);
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-item-id="clip-1"]')).not.toBeNull(),
    );
    const select = container.querySelector<HTMLButtonElement>(
      '[aria-label="Selezione multipla"]',
    )!;
    await act(async () => {
      select.click();
    });
    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      ".item-select-checkbox",
    );
    await act(async () => {
      checkboxes[0]!.click();
      checkboxes[1]!.click();
    });
    const copyAll = container.querySelector<HTMLButtonElement>('.tooltip-bulk-actions button[aria-label="Copia tutto"]')!;

    await act(async () => {
      copyAll.click();
      copyAll.click();
      await vi.waitFor(() => expect(api.copyItems).toHaveBeenCalledTimes(1));
      pending.resolve({ copied: true, diagnosticCode: "copy.success" });
      await flush();
    });
    expect(api.copyItems).toHaveBeenCalledWith({
      itemIds: ["clip-1", "clip-2"],
      source: "tooltip",
      separator: "newline",
    });
  });
  it("shows no-target paste feedback in the visible Tooltip", async () => {
    const api = desktop();
    render(h(DesktopTooltipShell, { desktop: api as unknown as ClipboardDesktopApi }), container);
    await flush();
    await vi.waitFor(() =>
      expect(container.querySelector('[data-item-id="clip-1"]')).not.toBeNull(),
    );
    const paste = container.querySelector<HTMLButtonElement>(
      '[data-item-id="clip-1"] [aria-label="Incolla"]',
    )!;

    await act(async () => {
      paste.click();
      await flush();
    });
    expect(container.querySelector("[data-testid='tooltip-feedback']")?.textContent)
      .toBe("Copiato negli appunti: premi Ctrl+V nella destinazione.");
    expect(container.querySelector("[data-testid='tooltip-feedback']")?.getAttribute("role"))
      .toBe("status");
    expect(api.hideTooltip).not.toHaveBeenCalled();
  });


});
