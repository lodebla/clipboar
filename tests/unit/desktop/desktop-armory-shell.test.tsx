import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import {
  DesktopArmoryShell,
  describeArmoryResult,
} from "../../../src/desktop/armory-entry";
import type { DesktopArmoryClient } from "../../../src/desktop/desktop-armory-client";
import type {
  QuickArmoryEntry,
  QuickArmorySession,
} from "../../../src/shared/quick-armory";
import type { OverlayState } from "../../../src/shared/desktop-overlay";
import { THEME_NAMES, themes } from "../../../src/themes";
import type { SharedSettings } from "../../../src/shared/desktop-settings";

const desktopSettings = (
  overrides: Partial<SharedSettings> = {},
): SharedSettings => ({
  historyLimit: 100,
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
  ...overrides,
});

const entry = (id: string, slot?: 1 | 2): QuickArmoryEntry => ({
  id,
  timestamp: 1,
  type: "text",
  preview: `${id} preview`,
  isPinned: false,
  ...(slot ? { slot } : {}),
});

function session(entries: QuickArmoryEntry[], selectedId: string | null): QuickArmorySession {
  return { mode: "chronological", entries, lanes: [], slots: [], selectedId };
}

function fakeClient(initial: QuickArmorySession) {
  let current = initial;
  let currentSettings = desktopSettings();
  const sessionListeners = new Set<() => void>();
  const stateListeners = new Set<(state: OverlayState) => void>();
  const lockListeners = new Set<(locked: boolean) => void>();
  let failing = false;
  const target = { label: "notepad.exe", adapter: "window-keystroke" as const, capturedAt: 1 };
  const client: DesktopArmoryClient & {
    setSession(next: QuickArmorySession): void;
    setSettings(next: SharedSettings): void;
    setVisible(visible: boolean, withTarget?: boolean, pasteWarmup?: OverlayState["pasteWarmup"]): void;
    suggest(...ids: string[]): void;
    lock(): void;
  } = {
    getSession: vi.fn(async () => {
      if (failing) throw new Error("PROFILE_LOCKED");
      return current;
    }),
    getSharedSettings: vi.fn(async () => currentSettings),
    getLinkPreview: vi.fn(async () => null),
    getThumbnail: vi.fn(async () => null),
    confirm: vi.fn(async () => ({
      status: "confirmed" as const,
      copied: true,
      injected: true,
      adapter: "window-keystroke" as const,
    })),
    close: vi.fn(async () => undefined),
    onSessionChanged(listener) {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    onLockChanged(listener) {
      lockListeners.add(listener);
      return () => lockListeners.delete(listener);
    },
    getOverlayState: async () => ({ surface: "quick-armory", visible: false, target: null, pasteWarmup: null }),
    onOverlayState(listener) {
      stateListeners.add(listener);
      return () => stateListeners.delete(listener);
    },
    setSettings(next) {
      currentSettings = next;
      for (const listener of sessionListeners) listener();
    },
    setSession(next) {
      current = next;
      for (const listener of sessionListeners) listener();
    },
    setVisible(visible, withTarget = true, pasteWarmup = null) {
      for (const listener of stateListeners)
        listener({ surface: "quick-armory", visible, target: withTarget ? target : null, pasteWarmup });
    },
    suggest(...ids) {
      for (const listener of stateListeners)
        listener({ surface: "quick-armory", visible: true, target: { ...target, suggestedIds: ids }, pasteWarmup: null });
    },
    lock() {
      failing = true;
      for (const listener of lockListeners) listener(true);
    },
  };
  return client;
}

const container = document.createElement("div");
document.body.appendChild(container);

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function press(key: string) {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  await flush();
}

async function mount(client: ReturnType<typeof fakeClient>) {
  render(
    h(DesktopArmoryShell, { client, getSettings: () => client.getSharedSettings() }),
    container,
  );
  await flush();
  await flush();
}

afterEach(() => {
  render(null, container);
});

describe("desktop Quick Armory shell", () => {
  it("applies the selected palette as the theme changes", async () => {
    const client = fakeClient(session([entry("a")], "a"));
    render(h(DesktopArmoryShell, { client, getSettings: () => client.getSharedSettings() }), container);
    await flush();
    await flush();
    await act(async () => client.setVisible(true));
    expect(container.querySelector("[data-testid='armory-target-status']")).not.toBeNull();

    for (const name of THEME_NAMES) {
      await act(async () => client.setSettings(desktopSettings({ themeName: name })));
      await flush();
      const root = container.querySelector(".desktop-armory");
      expect(root?.getAttribute("data-theme")).toBe(name);
    }
  });

  it("moves the centred card with arrows and numbers without pasting or copying", async () => {
    const client = fakeClient(session([entry("a"), entry("b", 1), entry("c")], "a"));
    await mount(client);

    await press("ArrowRight");
    await press("1");
    await press("ArrowLeft");
    expect(client.confirm).not.toHaveBeenCalled();

    await press("Enter");
    expect(client.confirm).toHaveBeenCalledTimes(1);
    expect(client.confirm).toHaveBeenCalledWith("a");
  });

  it("acknowledges a confirmed paste in the visible HUD", async () => {
    const client = fakeClient(session([entry("a")], "a"));
    await mount(client);
    await press("Enter");
    expect(container.querySelector(".quick-armory-feedback")?.textContent).toBe("Inserito");
  });

  it("confirms the card selected by its slot number", async () => {
    const client = fakeClient(session([entry("a"), entry("b", 2)], "a"));
    await mount(client);
    await press("2");
    await press("Enter");
    expect(client.confirm).toHaveBeenCalledWith("b");
  });

  it("uses the current destination at opening and keeps the selected clip on refresh", async () => {
    const client = fakeClient(session([entry("a"), entry("b"), entry("c")], "a"));
    const { promise, resolve } = Promise.withResolvers<OverlayState>();
    client.getOverlayState = () => promise;
    await mount(client);
    await act(async () => client.suggest("absent", "c"));
    await act(async () => resolve({ surface: "quick-armory", visible: false, target: null, pasteWarmup: null }));
    expect(container.querySelector('[data-position="center"]')?.getAttribute("data-entry-id")).toBe("c");
    await press("ArrowRight");
    await act(async () => client.setSession(session([entry("new"), entry("a"), entry("c")], "new")));
    await flush();
    await press("Enter");
    expect(client.confirm).toHaveBeenCalledWith("a");
    await act(async () => client.setVisible(false));
    await flush();
    await act(async () => client.setVisible(true, false));
    expect(container.querySelector('[data-position="center"]')?.getAttribute("data-entry-id")).toBe("new");
  });

  it("labels the current suggestion only while browsing Recenti", async () => {
    const client = fakeClient({
      ...session([entry("a"), entry("b")], "a"),
      lanes: [{ key: "image", label: "Immagini", entries: [{ ...entry("photo"), type: "image" }] }],
    });
    await mount(client);
    await act(async () => client.suggest("b"));
    expect(container.textContent).toContain("Suggerita");
    await press("ArrowDown");
    expect(container.textContent).not.toContain("Suggerita");
    await press("ArrowUp");
    expect(container.textContent).toContain("Suggerita");
    await press("ArrowRight");
    expect(container.textContent).not.toContain("Suggerita");
  });

  it.each(["mixed", "assigned"] as const)("ignores suggestions in %s mode", async (mode) => {
    const client = fakeClient({ ...session([entry("a", 1), entry("b", 2)], "a"), mode });
    await mount(client);
    await act(async () => client.suggest("b"));
    await press("Enter");
    expect(client.confirm).toHaveBeenCalledWith("a");
    await press("2");
    await press("Enter");
    expect(client.confirm).toHaveBeenLastCalledWith("b");
  });

  it("keeps the selected clip across a live refresh while visible", async () => {
    const client = fakeClient(session([entry("a"), entry("b"), entry("c")], "a"));
    await mount(client);
    await act(async () => client.setVisible(true));
    await press("ArrowRight"); // b
    await act(async () => {
      client.setSession(session([entry("new"), entry("a"), entry("b"), entry("c")], "new"));
    });
    await flush();
    await press("Enter");
    expect(client.confirm).toHaveBeenCalledWith("b");
  });

  it("reopens on the session default after refreshes while hidden", async () => {
    const client = fakeClient(session([entry("a"), entry("b")], "a"));
    await mount(client);
    await act(async () => client.setVisible(true));
    await press("ArrowRight"); // b
    await act(async () => client.setVisible(false));
    await act(async () => {
      client.setSession(session([entry("new"), entry("a"), entry("b")], "new"));
    });
    await flush();
    await act(async () => client.setVisible(true));
    await press("Enter");
    expect(client.confirm).toHaveBeenCalledWith("new");
  });

  it("announces the captured target, copy-only mode and live helper warm-up", async () => {
    const client = fakeClient(session([entry("a")], "a"));
    await mount(client);
    const cases = [
      { target: true, warmup: null, state: "connected", label: "notepad.exe", explanation: "Incolla in notepad.exe" },
      { target: false, warmup: null, state: "copy-only", label: "Solo copia: nessuna destinazione catturata", explanation: "Nessuna destinazione catturata" },
      { target: false, warmup: "starting", state: "starting", label: "Avvio incolla diretto…", explanation: "Incolla diretto in avvio: per ora Invio copia la clip negli appunti, poi incolla tu con Ctrl+V." },
      { target: false, warmup: "ready-next-open", state: "ready-next-open", label: "Incolla diretto pronto", explanation: "Pronto dalla prossima apertura: questa volta Invio copia negli appunti." },
    ] as const;
    for (const item of cases) {
      await act(async () => client.setVisible(true, item.target, item.warmup));
      const status = container.querySelector("[data-testid='armory-target-status']");
      expect(status?.getAttribute("data-target")).toBe(item.state);
      expect(status?.getAttribute("title")).toBe(item.explanation);
      expect(status?.getAttribute("role")).toBe("status");
      expect(status?.getAttribute("aria-live")).toBe("polite");
      expect(status?.querySelector(".desktop-target-label")?.textContent).toBe(item.label);
      expect(status?.querySelector(".desktop-sr-only")?.textContent).toBe(item.explanation);
      expect(status?.querySelector("svg")).not.toBeNull();
      expect(container.querySelector(".quick-armory-footer__hints [data-testid='armory-confirm-hint']")?.textContent)
        .toBe(item.target ? "Invio Incolla" : "Invio Copia");
    }
    expect(client.confirm).not.toHaveBeenCalled();
  });

  it("applies shared display settings and closes only when a pointer lands outside", async () => {
    const client = fakeClient(session([entry("a")], "a"));
    await mount(client);
    const beforeTime = container.querySelector(".quick-armory-card__date")?.textContent;
    expect(container.querySelector(".quick-armory-app")?.getAttribute("data-size")).toBe("standard");

    const pointerDown = () => new Event("pointerdown", { bubbles: true, composed: true });
    await act(async () => { container.querySelector(".desktop-armory")?.dispatchEvent(pointerDown()); });
    expect(client.close).not.toHaveBeenCalled();

    await act(async () =>
      client.setSettings(
        desktopSettings({
          armorySize: "large",
          dateFormat: "absolute",
          showAbsoluteDateInDetail: false,
          linkPreviews: true,
        }),
      ),
    );
    await flush();
    expect(container.querySelector(".quick-armory-app")?.getAttribute("data-size")).toBe("large");
    expect(container.querySelector(".quick-armory-card__date")?.textContent).not.toBe(beforeTime);

    await act(async () => { document.body.dispatchEvent(pointerDown()); });
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("shows no-target paste feedback while the Armory stays visible", async () => {
    const client = fakeClient(session([entry("a")], "a"));
    vi.mocked(client.confirm).mockResolvedValue({
      status: "copied-only",
      copied: true,
      injected: false,
      adapter: "window-keystroke",
      diagnosticCode: "target.missing",
    });
    await mount(client);
    await act(async () => client.setVisible(true, false));
    await press("Enter");

    expect(container.querySelector(".quick-armory-feedback")?.textContent)
      .toBe("Copiato negli appunti: premi Ctrl+V nella destinazione.");
    expect(client.close).not.toHaveBeenCalled();
  });


  it("drops the cached session when the profile locks", async () => {
    const client = fakeClient(session([entry("secret")], "secret"));
    await mount(client);
    await act(async () => client.setVisible(true));
    expect(container.textContent).toContain("secret preview");
    await act(async () => client.lock());
    await flush();
    expect(container.textContent).not.toContain("secret preview");
    expect(container.textContent).toContain("profilo è bloccato");
    await press("Enter");
    expect(client.confirm).not.toHaveBeenCalled();
  });

  it("closes on Escape", async () => {
    const client = fakeClient(session([entry("a")], "a"));
    await mount(client);
    await press("Escape");
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it("explains confirmations that did not paste", () => {
    expect(
      describeArmoryResult({
        status: "copied-only",
        copied: true,
        injected: false,
        adapter: "window-keystroke",
      }),
    ).toContain("Ctrl+V");
    expect(
      describeArmoryResult({
        status: "confirmed",
        copied: true,
        injected: true,
        adapter: "window-keystroke",
      }),
    ).toBe("Inserito");
  });
  it("describes unavailable paste outcomes according to whether copying succeeded", () => {
    expect(
      describeArmoryResult({
        status: "copied-only",
        copied: true,
        injected: false,
        adapter: "window-keystroke",
        diagnosticCode: "target.missing",
      }),
    ).toBe("Copiato negli appunti: premi Ctrl+V nella destinazione.");
    expect(
      describeArmoryResult({
        status: "copied-only",
        copied: false,
        injected: false,
        adapter: "window-keystroke",
        diagnosticCode: "target.missing",
      }),
    ).toBe("Nessuna destinazione per incollare.");
    expect(
      describeArmoryResult({
        status: "permission-denied",
        copied: true,
        injected: false,
        adapter: "window-keystroke",
      }),
    ).toBe("Incolla non consentito: la clip è negli appunti.");
  });
});
