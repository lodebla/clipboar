import { describe, expect, it, vi } from "vitest";
import {
  buildTrayMenuTemplate,
  createTrayController,
  type TrayActions,
  type TrayMenuItem,
  type TrayState,
} from "../../../src-electron/tray/tray-controller";

const plain: TrayState = {
  watcherPaused: false,
  sync: "offline",
  crypto: { mode: "plain", locked: false },
};

function actions(): TrayActions {
  return {
    openTooltip: vi.fn(),
    openArmory: vi.fn(),
    toggleWatcher: vi.fn(),
    lock: vi.fn(),
    openSettings: vi.fn(),
    quit: vi.fn(),
  };
}

const byId = (items: TrayMenuItem[], id: string) => items.find((item) => item.id === id);

describe("tray menu", () => {
  it("offers Tooltip, Armory, pause, sync status, Settings and Quit", () => {
    const menu = buildTrayMenuTemplate(plain, actions());
    expect(menu.filter((item) => item.id).map((item) => item.id)).toEqual([
      "tooltip",
      "armory",
      "watcher",
      "sync",
      "settings",
      "quit",
    ]);
    expect(byId(menu, "watcher")?.label).toBe("Metti in pausa la cattura");
    expect(byId(menu, "sync")).toMatchObject({ label: "Sync: offline", enabled: false });
  });

  it("switches the watcher item to resume while paused and routes the click", () => {
    const acts = actions();
    const menu = buildTrayMenuTemplate({ ...plain, watcherPaused: true }, acts);
    expect(byId(menu, "watcher")?.label).toBe("Riprendi cattura");
    byId(menu, "watcher")!.click!();
    expect(acts.toggleWatcher).toHaveBeenCalledTimes(1);
  });

  it("shows Lock only for an encrypted profile and disables it while locked", () => {
    expect(byId(buildTrayMenuTemplate(plain, actions()), "lock")).toBeUndefined();
    const unlocked = buildTrayMenuTemplate(
      { ...plain, crypto: { mode: "encrypted", locked: false } },
      actions(),
    );
    expect(byId(unlocked, "lock")).toMatchObject({ label: "Blocca profilo", enabled: true });
    const locked = buildTrayMenuTemplate(
      { ...plain, crypto: { mode: "encrypted", locked: true } },
      actions(),
    );
    expect(byId(locked, "lock")).toMatchObject({ enabled: false });
  });
});

describe("tray controller", () => {
  it("rebuilds menu and tooltip from the latest state on refresh", async () => {
    let state = plain;
    const tray = { setContextMenu: vi.fn(), setToolTip: vi.fn(), destroy: vi.fn() };
    const controller = createTrayController({
      createTray: () => tray,
      getState: async () => state,
      actions: actions(),
    });
    await controller.start();
    state = { ...plain, watcherPaused: true, sync: "live" };
    await controller.refresh();

    const lastMenu = tray.setContextMenu.mock.calls.at(-1)![0] as TrayMenuItem[];
    expect(byId(lastMenu, "watcher")?.label).toBe("Riprendi cattura");
    expect(byId(lastMenu, "sync")?.label).toBe("Sync: attivo");
    expect(tray.setToolTip).toHaveBeenLastCalledWith(
      expect.stringContaining("cattura in pausa"),
    );
  });

  it("ignores a refresh that resolves after stop", async () => {
    let release!: (state: TrayState) => void;
    const tray = { setContextMenu: vi.fn(), setToolTip: vi.fn(), destroy: vi.fn() };
    const controller = createTrayController({
      createTray: () => tray,
      getState: () => new Promise<TrayState>((resolve) => (release = resolve)),
      actions: actions(),
    });
    const starting = controller.start();
    controller.stop();
    release(plain);
    await starting;
    expect(tray.setContextMenu).not.toHaveBeenCalled();
    expect(tray.destroy).toHaveBeenCalledTimes(1);
  });
});
