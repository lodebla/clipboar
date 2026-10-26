import type { Mock } from "vitest";
import { createDefaultDesktopSettings } from "../../../src/shared/desktop-settings";
import { QUICK_PASTE_SHORTCUT_ACTIONS } from "../../../src/shared/quick-paste";
const quickHandlers = Object.fromEntries(QUICK_PASTE_SHORTCUT_ACTIONS.map((name) => [name, vi.fn()])) as Record<typeof QUICK_PASTE_SHORTCUT_ACTIONS[number], Mock>;
import { describe, expect, it, vi } from "vitest";
import {
  createGlobalShortcutManager,
  type ShortcutBindings,
} from "../../../src-electron/global-shortcuts";

function fakePort(taken: string[] = []) {
  const registered = new Map<string, () => void>();
  return {
    registered,
    port: {
      register: vi.fn((accelerator: string, handler: () => void) => {
        if (taken.includes(accelerator) || registered.has(accelerator))
          return false;
        registered.set(accelerator, handler);
        return true;
      }),
      unregister: vi.fn((accelerator: string) => {
        registered.delete(accelerator);
      }),
    },
  };
}

const DEFAULTS: ShortcutBindings = createDefaultDesktopSettings().shortcuts;

function manager(taken: string[] = []) {
  const fake = fakePort(taken);
  const handlers = {
    ...quickHandlers,
    toggleTooltip: vi.fn(),
    toggleArmory: vi.fn(),
    pauseWatcher: vi.fn(),
  };
  return {
    ...fake,
    handlers,
    shortcuts: createGlobalShortcutManager({ port: fake.port, handlers }),
  };
}

describe("global shortcut manager", () => {
  it("keeps core and eight quick bindings when one quick default is taken at startup", () => {
    const { shortcuts, registered } = manager([DEFAULTS.pasteItem3]);
    expect(shortcuts.apply(DEFAULTS)).toEqual({
      applied: true, conflicts: [{ action: "pasteItem3", accelerator: DEFAULTS.pasteItem3 }],
    });
    expect(registered.size).toBe(11);
    expect(registered.has(DEFAULTS.toggleTooltip)).toBe(true);
    expect(registered.has(DEFAULTS.toggleArmory)).toBe(true);
    expect(registered.has(DEFAULTS.pauseWatcher)).toBe(true);
    for (const action of QUICK_PASTE_SHORTCUT_ACTIONS) {
      expect(registered.has(DEFAULTS[action])).toBe(action !== "pasteItem3");
    }
  });
  it("does not release core registrations while editing quick bindings", () => {
    const { shortcuts, port, registered } = manager();
    shortcuts.apply(DEFAULTS);
    port.unregister.mockClear();
    shortcuts.apply({ ...DEFAULTS, pasteItem3: "Alt+F3" });
    for (const action of ["toggleTooltip", "toggleArmory", "pauseWatcher"] as const) {
      expect(port.unregister).not.toHaveBeenCalledWith(DEFAULTS[action]);
      expect(registered.has(DEFAULTS[action])).toBe(true);
    }
  });
  it("commits a core edit despite a conflicting quick-paste edit", () => {
    const { shortcuts, registered } = manager(["Alt+F3"]);
    shortcuts.apply(DEFAULTS);
    const next = { ...DEFAULTS, toggleTooltip: "Alt+Shift+T", pasteItem3: "Alt+F3" };
    expect(shortcuts.apply(next)).toEqual({
      applied: true,
      conflicts: [{ action: "pasteItem3", accelerator: "Alt+F3" }],
    });
    expect(registered.has(next.toggleTooltip)).toBe(true);
    expect(registered.has(DEFAULTS.toggleTooltip)).toBe(false);
    expect(registered.has(next.toggleArmory)).toBe(true);
    expect(registered.has(next.pauseWatcher)).toBe(true);
    for (const action of QUICK_PASTE_SHORTCUT_ACTIONS) {
      expect(registered.has(next[action])).toBe(action !== "pasteItem3");
    }
    expect(shortcuts.conflicts()).toEqual([
      { action: "pasteItem3", accelerator: "Alt+F3" },
    ]);
  });
  it("routes all nine quick paste bindings and isolates a duplicate quick binding", () => {
    const { shortcuts, registered, handlers } = manager();
    shortcuts.apply(DEFAULTS);
    for (const action of QUICK_PASTE_SHORTCUT_ACTIONS) {
      handlers[action].mockClear();
      registered.get(DEFAULTS[action])!();
      expect(handlers[action]).toHaveBeenCalledOnce();
    }
    expect(shortcuts.apply({ ...DEFAULTS, pasteItem9: DEFAULTS.pasteItem1 })).toEqual({
      applied: true, conflicts: [{ action: "pasteItem9", accelerator: DEFAULTS.pasteItem1 }],
    });
    expect(registered.has(DEFAULTS.toggleTooltip)).toBe(true);
    expect(registered.size).toBe(11);
  });
  it("registers every binding and routes each to its action", () => {
    const { shortcuts, registered, handlers } = manager();
    expect(shortcuts.apply(DEFAULTS)).toEqual({ applied: true, conflicts: [] });
    registered.get(DEFAULTS.toggleArmory)!();
    expect(handlers.toggleArmory).toHaveBeenCalledTimes(1);
    expect([...registered.keys()].sort()).toEqual(
      Object.values(DEFAULTS).sort(),
    );
  });

  it("returns asynchronous overlay completion through the registered shortcut", () => {
    const fake = fakePort();
    const completion = Promise.resolve("shown");
    const shortcuts = createGlobalShortcutManager({
      port: fake.port,
      handlers: {
        ...quickHandlers,
        toggleTooltip: () => completion,
        toggleArmory: vi.fn(),
        pauseWatcher: vi.fn(),
      },
    });
    shortcuts.apply(DEFAULTS);

    const invoke = fake.registered.get(DEFAULTS.toggleTooltip)!;
    expect(invoke()).toBe(completion);
  });

  it("rolls back to the previous set when a new accelerator is taken", () => {
    const { shortcuts, registered } = manager(["Alt+Space"]);
    shortcuts.apply(DEFAULTS);
    const result = shortcuts.apply({ ...DEFAULTS, toggleTooltip: "Alt+Space" });
    expect(result).toEqual({
      applied: false,
      conflicts: [{ action: "toggleTooltip", accelerator: "Alt+Space" }],
    });
    expect([...registered.keys()].sort()).toEqual(
      Object.values(DEFAULTS).sort(),
    );
    expect(shortcuts.conflicts()).toHaveLength(1);
  });

  it("reports the previous bindings lost when rollback cannot re-register them", () => {
    const taken: string[] = ["Alt+Space"];
    const { shortcuts, registered } = manager(taken);
    shortcuts.apply(DEFAULTS);
    // Another application grabs the Armory shortcut while it is released.
    taken.push(DEFAULTS.toggleArmory);
    const result = shortcuts.apply({ ...DEFAULTS, toggleTooltip: "Alt+Space" });
    expect(result.applied).toBe(false);
    expect(result.conflicts).toEqual([
      { action: "toggleTooltip", accelerator: "Alt+Space" },
      { action: "toggleArmory", accelerator: DEFAULTS.toggleArmory },
    ]);
    expect(shortcuts.conflicts()).toEqual(result.conflicts);
    // Nothing half-registered remains.
    expect(registered.size).toBe(0);
  });

  it("reports a duplicate accelerator inside one configuration as a conflict", () => {
    const { shortcuts, registered } = manager();
    const result = shortcuts.apply({
      ...DEFAULTS,
      toggleArmory: DEFAULTS.toggleTooltip,
    });
    expect(result.applied).toBe(false);
    expect(result.conflicts).toEqual([
      { action: "toggleArmory", accelerator: DEFAULTS.toggleTooltip },
    ]);
    // No previous set: nothing half-registered remains.
    expect(registered.size).toBe(0);
  });

  it("treats a malformed accelerator as a conflict instead of throwing", () => {
    const fake = fakePort();
    fake.port.register.mockImplementationOnce(() => {
      throw new Error("Invalid accelerator");
    });
    const shortcuts = createGlobalShortcutManager({
      port: fake.port,
      handlers: {
        ...quickHandlers,
        toggleTooltip: vi.fn(),
        toggleArmory: vi.fn(),
        pauseWatcher: vi.fn(),
      },
    });
    expect(
      shortcuts.apply({ ...DEFAULTS, toggleTooltip: "Nope+" }).conflicts,
    ).toEqual([{ action: "toggleTooltip", accelerator: "Nope+" }]);
  });

  it("retries persisted bindings after an initial refusal when the key remains taken", () => {
    const taken = [DEFAULTS.toggleArmory];
    const { shortcuts, registered } = manager(taken);
    const initial = shortcuts.apply(DEFAULTS);
    expect(initial).toEqual({
      applied: false,
      conflicts: [
        { action: "toggleArmory", accelerator: DEFAULTS.toggleArmory },
      ],
    });
    expect(registered.size).toBe(0);

    shortcuts.setSuspended(true);
    expect(shortcuts.setSuspended(false)).toEqual([
      { action: "toggleArmory", accelerator: DEFAULTS.toggleArmory },
    ]);
    expect(registered.size).toBe(0);
    expect(shortcuts.conflicts()).toEqual([
      { action: "toggleArmory", accelerator: DEFAULTS.toggleArmory },
    ]);
  });

  it("restores initially refused persisted bindings when the key is released", () => {
    const taken = [DEFAULTS.toggleArmory];
    const { shortcuts, registered } = manager(taken);
    shortcuts.apply(DEFAULTS);
    shortcuts.setSuspended(true);
    taken.length = 0;

    expect(shortcuts.setSuspended(false)).toEqual([]);
    expect([...registered.keys()].sort()).toEqual(
      Object.values(DEFAULTS).sort(),
    );
  });

  it("lets a valid suspended edit replace a refused initial binding set", () => {
    const taken = [DEFAULTS.toggleArmory];
    const { shortcuts, registered } = manager(taken);
    shortcuts.apply(DEFAULTS);
    shortcuts.setSuspended(true);
    const edited = { ...DEFAULTS, toggleArmory: "Alt+Shift+K" };

    expect(shortcuts.apply(edited)).toEqual({ applied: true, conflicts: [] });
    expect(registered.size).toBe(0);
    expect(shortcuts.setSuspended(false)).toEqual([]);
    expect([...registered.keys()].sort()).toEqual(Object.values(edited).sort());
  });

  it("suspends registrations and ignores a handler captured before suspension", () => {
    const { shortcuts, registered, handlers } = manager();
    shortcuts.apply(DEFAULTS);
    const staleHandler = registered.get(DEFAULTS.toggleTooltip)!;

    expect(shortcuts.setSuspended(true)).toEqual([]);
    expect(registered.size).toBe(0);
    staleHandler();
    expect(handlers.toggleTooltip).not.toHaveBeenCalled();
  });

  it("probes updates while suspended, releases them, and resumes the latest bindings", () => {
    const { shortcuts, registered, port } = manager();
    shortcuts.apply(DEFAULTS);
    shortcuts.setSuspended(true);
    const next = { ...DEFAULTS, toggleTooltip: "Alt+Shift+V" };

    expect(shortcuts.apply(next)).toEqual({ applied: true, conflicts: [] });
    expect(registered.size).toBe(0);
    expect(
      port.register.mock.calls.map(([accelerator]) => accelerator),
    ).toContain("Alt+Shift+V");
    expect(shortcuts.setSuspended(false)).toEqual([]);
    expect([...registered.keys()].sort()).toEqual(Object.values(next).sort());
  });

  it("keeps the previous desired bindings after a rejected suspended update", () => {
    const taken = ["Alt+Space"];
    const { shortcuts, registered } = manager(taken);
    shortcuts.apply(DEFAULTS);
    shortcuts.setSuspended(true);

    expect(
      shortcuts.apply({ ...DEFAULTS, toggleTooltip: "Alt+Space" }),
    ).toEqual({
      applied: false,
      conflicts: [{ action: "toggleTooltip", accelerator: "Alt+Space" }],
    });
    expect(registered.size).toBe(0);
    expect(shortcuts.setSuspended(false)).toEqual([]);
    expect([...registered.keys()].sort()).toEqual(
      Object.values(DEFAULTS).sort(),
    );
  });

  it("reports externally stolen bindings on resume without leaving a partial set", () => {
    const taken: string[] = [];
    const { shortcuts, registered } = manager(taken);
    shortcuts.apply(DEFAULTS);
    shortcuts.setSuspended(true);
    taken.push(DEFAULTS.toggleArmory);

    expect(shortcuts.setSuspended(false)).toEqual([
      { action: "toggleArmory", accelerator: DEFAULTS.toggleArmory },
    ]);
    expect(registered.size).toBe(0);
    expect(shortcuts.conflicts()).toEqual([
      { action: "toggleArmory", accelerator: DEFAULTS.toggleArmory },
    ]);
  });

  it("does not resurrect cleared bindings after terminal unregisterAll", () => {
    const { shortcuts, registered, port } = manager();
    shortcuts.apply(DEFAULTS);
    shortcuts.setSuspended(true);
    port.register.mockClear();
    shortcuts.unregisterAll();

    expect(shortcuts.setSuspended(false)).toEqual([]);
    expect(shortcuts.apply(DEFAULTS)).toEqual({
      applied: false,
      conflicts: [],
    });
    expect(registered.size).toBe(0);
    expect(port.register).not.toHaveBeenCalled();
  });

  it("releases everything on unregisterAll", () => {
    const { shortcuts, registered } = manager();
    shortcuts.apply(DEFAULTS);
    shortcuts.unregisterAll();
    expect(registered.size).toBe(0);
  });
});
