import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import { createAppRuntime } from "../../../src-electron/runtime/app-runtime";
import { ISOLATED_NATIVE_HOST_CONFIG_DIR } from "../../setup/isolate-native-host";
import type { DesktopSurfaceSettings } from "../../../src/shared/desktop-settings";
import type { HistoryPage } from "../../../src/shared/history-query";

/**
 * Task 5 acceptance coverage for runtime composition of the clipboard
 * watcher (AC7) and legacy removal (AC8):
 *
 * - startup composes the new main-process watcher exactly once after
 *   repository/settings initialization, so clipboard changes flow through
 *   the real transactional repository;
 * - a persisted DesktopSurfaceSettings.watcherPaused=true is honored at
 *   startup (settings are initialized before the watcher captures), and
 *   resuming through the typed settings:update-desktop IPC restarts
 *   capture;
 * - shutdown stops the watcher before the repository close — no capture
 *   attempt happens after the repository closed and polling ceases;
 * - the legacy renderer-store-based src-electron/clipboard-watcher.ts entry point is
 *   deleted after migration.
 *
 * The watcher itself is covered in clipboard-watcher.test.ts; this file runs
 * the real composition root with the electron clipboard mocked.
 */

const APP_URL = "file:///opt/clipboard-manager/index.html";
const QUERY = {
  clientId: "watcher-runtime-test",
  token: 1,
  query: "",
  category: "all",
  filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
  offset: 0,
  limit: 30,
};

type FixtureIpcHandler<Result = unknown> = (
  event: unknown,
  payload: unknown,
) => Promise<Result>;

const electron = vi.hoisted(() => {
  const state = {
    userDataRoot: "",
    ipcMainHandle: vi.fn<
      (channel: string, handler: FixtureIpcHandler) => void
    >(),
    getPath: vi.fn(),
    clipboard: {
      readText: vi.fn((): string => ""),
      writeText: vi.fn(),
      readImage: vi.fn(() => ({ isEmpty: () => true, toDataURL: () => "" })),
      writeImage: vi.fn(),
    },
  };

  function autoStub(): any {
    const cache = new Map<PropertyKey, unknown>();
    const fn: any = vi.fn(function () {
      return autoStub();
    });
    return new Proxy(fn, {
      get(_target, prop) {
        if (prop === "then") return undefined;
        if (!cache.has(prop)) cache.set(prop, autoStub());
        return cache.get(prop);
      },
    });
  }

  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = [];
    options: Record<string, unknown>;
    loadURL = vi.fn();
    focus = vi.fn();
    on = vi.fn();
    once = vi.fn();
    show = vi.fn();
    hide = vi.fn();
    close = vi.fn();
    destroy = vi.fn();
    minimize = vi.fn();
    restore = vi.fn();
    isDestroyed = vi.fn(() => false);
    isMinimized = vi.fn(() => false);
    setMenu = vi.fn();
    private cache = new Map<PropertyKey, unknown>();

    constructor(options: Record<string, unknown>) {
      this.options = options;
      FakeBrowserWindow.instances.push(this);
    }

    get webContents(): Record<string, unknown> {
      if (!this.cache.has("webContents")) {
        this.cache.set(
          "webContents",
          new Proxy(
            { openDevTools: vi.fn(), closeDevTools: vi.fn(), getURL: () => String(this.loadURL.mock.calls[0]?.[0] ?? "") },
            {
              get(target, prop) {
                if (prop === "then") return undefined;
                if (!(prop in target)) (target as any)[prop] = vi.fn();
                return (target as any)[prop];
              },
            },
          ),
        );
      }
      return this.cache.get("webContents") as Record<string, unknown>;
    }
  }

  const browserWindowProxy = new Proxy(FakeBrowserWindow, {
    get(target, prop) {
      if (prop in target) return (target as any)[prop];
      return autoStub();
    },
  });

  const explicit: Record<string, unknown> = {
    app: new Proxy(
      {
        isPackaged: false,
        getPath: state.getPath,
      },
      {
        get(target, prop) {
          if (prop === "then") return undefined;
          if (!(prop in target)) (target as any)[prop] = vi.fn();
          return (target as any)[prop];
        },
      },
    ),
    BrowserWindow: browserWindowProxy,
    ipcMain: {
      handle: state.ipcMainHandle,
      on: vi.fn(),
      removeHandler: vi.fn(),
    },
    globalShortcut: {
      register: vi.fn(() => true),
      unregister: vi.fn(),
      unregisterAll: vi.fn(),
    },
    Tray: vi.fn(function () {
      return {
        setToolTip: vi.fn(),
        setContextMenu: vi.fn(),
        setImage: vi.fn(),
        on: vi.fn(),
        destroy: vi.fn(),
      };
    }),
    Menu: { buildFromTemplate: vi.fn(() => ({})), setApplicationMenu: vi.fn() },
    nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
    clipboard: state.clipboard,
    nativeImage: {
      createFromPath: vi.fn(() => autoStub()),
      createEmpty: vi.fn(() => autoStub()),
    },
    screen: {
      getAllDisplays: vi.fn(() => []),
      getPrimaryDisplay: vi.fn(() => ({
        id: 1,
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      })),
      getDisplayMatching: vi.fn(() => ({
        id: 1,
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      })),
      getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
      on: vi.fn(),
    },
  };

  return {
    state,
    FakeBrowserWindow,
    module: new Proxy(explicit, {
      get(target, prop) {
        if (prop === "__esModule" || prop === "then") return undefined;
        if (!(prop in target)) (target as any)[prop] = autoStub();
        return (target as any)[prop];
      },
    }),
  };
});

vi.mock("electron", () => electron.module);

// Watcher composition tests exercise the real repository and mocked Electron
// clipboard. Native target capture/injection has separate adapter coverage;
// warming PowerShell here would add OS processes to these unit fixtures.
vi.mock("../../../src-electron/paste/adapters/windows-keystroke-adapter", () => ({
  createWindowsKeystrokeAdapter: () => ({
    warm: vi.fn(),
    dispose: vi.fn().mockResolvedValue(undefined),
    capture: vi.fn().mockResolvedValue(null),
    isValid: vi.fn().mockResolvedValue(false),
    reactivate: vi.fn().mockResolvedValue(false),
    injectPaste: vi.fn().mockResolvedValue("failed"),
  }),
}));

const roots: string[] = [];
const tempRoot = async (prefix: string): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  return root;
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Wraps transact/close so capture attempts after close are observable. */
function instrumentRepository(repository: any) {
  let closed = false;
  const transactLog: Array<{ afterClose: boolean }> = [];
  const realClose = repository.close.bind(repository);
  const realTransact = repository.transact.bind(repository);
  repository.close = async () => {
    closed = true;
    await realClose();
  };
  repository.transact = async (commands: unknown) => {
    transactLog.push({ afterClose: closed });
    return realTransact(commands);
  };
  return {
    transactLog,
    isClosed: () => closed,
    capturedAfterClose: () =>
      transactLog.filter((entry) => entry.afterClose).length,
  };
}

beforeEach(async () => {
  const { state } = electron;
  state.ipcMainHandle.mockReset();
  state.getPath.mockReset();
  state.clipboard.readText.mockReset();
  state.clipboard.readText.mockReturnValue("");
  state.clipboard.readImage.mockClear();
  // The sync component publishes its endpoint here, never in the real home.
  process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR = await tempRoot("native-host-config-");
});

afterEach(async () => {
  process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR = ISOLATED_NATIVE_HOST_CONFIG_DIR;
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

/** IPC handlers invoked as the runtime's Tooltip window (the main process authorizes senders). */
function tooltipHandlers(): Map<string, FixtureIpcHandler> {
  // Instances accumulate across tests: the current runtime's Tooltip is the latest one.
  const tooltip = electron.FakeBrowserWindow.instances.findLast((window) =>
    window.loadURL.mock.calls.some(([url]) => String(url).endsWith("#/tooltip")),
  );
  if (!tooltip) throw new Error("Tooltip window was not created");
  return new Map<string, FixtureIpcHandler>(
    electron.state.ipcMainHandle.mock.calls.map(([channel, handler]) => [
      channel,
      (_event: unknown, payload: unknown) =>
        handler({ sender: tooltip.webContents }, payload),
    ] as const),
  );
}

describe("runtime composition of the clipboard watcher (AC7)", () => {
  beforeEach(() => {
    process.env.APP_URL = APP_URL;
    process.env.DESKTOP_PRELOAD_FOLDER = "preload";
    process.env.DESKTOP_PRELOAD_EXTENSION = ".cjs";
    delete process.env.DEBUGGING;
  });

  it("AC7: captures clipboard changes through the real repository exactly once and stops before the repository closes", async () => {
    const repoRoot = await tempRoot("watcher-runtime-repo-");
    electron.state.userDataRoot = await tempRoot("watcher-runtime-userdata-");
    electron.state.getPath.mockImplementation(
      () => electron.state.userDataRoot,
    );

    const repository: any = new FileDesktopHistoryRepository({
      root: repoRoot,
      actorId: "runtime-actor",
    });
    const instrument = instrumentRepository(repository);

    const runtime = createAppRuntime({ repository: () => repository });
    try {
      await runtime.start();

      electron.state.clipboard.readText.mockReturnValue("runtime-captured");
      // Bounded wait for the watcher cadence; the assertion below (not a
      // timeout) is the failure signal when capture never lands.
      let page: any = { items: [] as unknown[] };
      for (
        let waited = 0;
        waited < 4_000 && page.items.length === 0;
        waited += 100
      ) {
        await sleep(100);
        page = await repository.query(QUERY);
      }
      expect(
        page.items,
        "the composed watcher must capture the clipboard change into the repository",
      ).toHaveLength(1);

      expect(page.items[0]).toMatchObject({ type: "text", source: "desktop" });
      const payload = await repository.getPayload(page.items[0].id);
      expect(payload?.content).toBe("runtime-captured");
      expect(instrument.transactLog).toHaveLength(1);
      expect(instrument.capturedAfterClose()).toBe(0);

      await runtime.stop();

      const pollsAtStop = electron.state.clipboard.readText.mock.calls.length;
      electron.state.clipboard.readText.mockReturnValue("post-stop-change");
      await sleep(1_200);
      expect(electron.state.clipboard.readText.mock.calls.length).toBe(
        pollsAtStop,
      );
      expect(instrument.isClosed()).toBe(true);
      expect(instrument.capturedAfterClose()).toBe(0);
      expect(instrument.transactLog).toHaveLength(1);
    } finally {
      if (runtime.isRunning()) {
        await runtime.stop().catch(() => undefined);
      }
    }
  }, 15_000);

  it("AC7: honors a persisted watcherPaused=true at startup, resumes through the typed settings IPC, and stays clean through shutdown", async () => {
    const repoRoot = await tempRoot("watcher-paused-repo-");
    electron.state.userDataRoot = await tempRoot("watcher-paused-userdata-");
    electron.state.getPath.mockImplementation(
      () => electron.state.userDataRoot,
    );

    await mkdir(join(electron.state.userDataRoot, "settings"), {
      recursive: true,
    });
    await writeFile(
      join(electron.state.userDataRoot, "settings", "desktop.json"),
      JSON.stringify({ watcherPaused: true }),
      "utf8",
    );

    const repository: any = new FileDesktopHistoryRepository({
      root: repoRoot,
      actorId: "runtime-actor",
    });
    const instrument = instrumentRepository(repository);

    const runtime = createAppRuntime({ repository: () => repository });
    try {
      await runtime.start();
      const handlers = tooltipHandlers();
      const updateDesktopSettings = handlers.get("settings:update-desktop");
      expect(
        updateDesktopSettings,
        "the typed settings:update-desktop channel must be registered",
      ).toBeDefined();

      electron.state.clipboard.readText.mockReturnValue(
        "paused-capture-attempt",
      );
      await sleep(1_200);

      const pausedPage = await repository.query(QUERY);
      expect(
        pausedPage.items,
        "a persisted pause must prevent capture at startup",
      ).toHaveLength(0);
      expect(instrument.transactLog).toHaveLength(0);

      // The user-facing pause toggle runs through the typed settings channel;
      // resuming there must reach the composed watcher, not only the file.
      await updateDesktopSettings!({}, { watcherPaused: false });

      electron.state.clipboard.readText.mockReturnValue("post-resume-capture");
      let resumed: any = { items: [] as unknown[] };
      for (
        let waited = 0;
        waited < 4_000 && resumed.items.length === 0;
        waited += 100
      ) {
        await sleep(100);
        resumed = await repository.query(QUERY);
      }
      expect(
        resumed.items,
        "resuming through settings:update-desktop must restart capture",
      ).toHaveLength(1);
      const payload = await repository.getPayload(resumed.items[0].id);
      expect(payload?.content).toBe("post-resume-capture");

      await runtime.stop();
      expect(instrument.isClosed()).toBe(true);
      expect(instrument.capturedAfterClose()).toBe(0);
      expect(instrument.transactLog).toHaveLength(1);
    } finally {
      if (runtime.isRunning()) {
        await runtime.stop().catch(() => undefined);
      }
    }
  }, 15_000);

  it("AC7: deduplicates the same clipboard payload across runtime sessions", async () => {
    electron.state.userDataRoot = await tempRoot("watcher-dedup-userdata-");
    electron.state.getPath.mockImplementation(
      () => electron.state.userDataRoot,
    );

    const captureInNewSession = async (): Promise<HistoryPage> => {
      electron.state.clipboard.readText.mockReturnValue("");
      const runtime = createAppRuntime();
      try {
        await runtime.start();
        const handlers = tooltipHandlers();
        // Registration validates this channel's response before returning it.
        const queryHistory = handlers.get("history:query") as
          | FixtureIpcHandler<HistoryPage>
          | undefined;
        expect(queryHistory).toBeDefined();
        const before = await queryHistory!({}, QUERY);

        electron.state.clipboard.readText.mockReturnValue(
          "same payload across sessions",
        );
        let page = before;
        for (
          let waited = 0;
          waited < 4_000 && page.revision === before.revision;
          waited += 100
        ) {
          await sleep(100);
          page = await queryHistory!({}, QUERY);
        }
        expect(page.revision).not.toBe(before.revision);
        return page;
      } finally {
        await runtime.stop();
      }
    };

    await captureInNewSession();
    const secondSession = await captureInNewSession();

    expect(secondSession.items).toHaveLength(1);
  }, 15_000);

  it("AC7: preserves concurrent desktop settings patches", async () => {
    electron.state.userDataRoot = await tempRoot(
      "watcher-concurrent-settings-userdata-",
    );
    electron.state.getPath.mockImplementation(
      () => electron.state.userDataRoot,
    );
    const runtime = createAppRuntime();
    try {
      await runtime.start();
      const handlers = tooltipHandlers();
      const updateDesktopSettings = handlers.get("settings:update-desktop");
      const getDesktopSettings = handlers.get("settings:get-desktop");
      expect(updateDesktopSettings).toBeDefined();
      expect(getDesktopSettings).toBeDefined();

      await Promise.all([
        updateDesktopSettings!({}, { watcherPaused: true }),
        updateDesktopSettings!({}, { tooltipPinned: true }),
      ]);

      await expect(getDesktopSettings!({}, {})).resolves.toMatchObject({
        watcherPaused: true,
        tooltipPinned: true,
      });
    } finally {
      await runtime.stop();
    }
  });

  it("restores the saved shortcuts when persisting a shortcut change fails", async () => {
    electron.state.userDataRoot = await tempRoot("shortcut-persist-failure-userdata-");
    electron.state.getPath.mockImplementation(() => electron.state.userDataRoot);
    // A non-empty directory where the settings file belongs: the atomic
    // rename fails, reading falls back to defaults.
    await mkdir(join(electron.state.userDataRoot, "settings", "desktop.json"), {
      recursive: true,
    });
    await writeFile(join(electron.state.userDataRoot, "settings", "desktop.json", "x"), "");
    const live = new Set<string>();
    const shortcuts = electron.module.globalShortcut as {
      register: ReturnType<typeof vi.fn>;
      unregister: ReturnType<typeof vi.fn>;
    };
    shortcuts.register.mockImplementation((accelerator: string) => {
      live.add(accelerator);
      return true;
    });
    shortcuts.unregister.mockImplementation((accelerator: string) => {
      live.delete(accelerator);
    });
    const runtime = createAppRuntime();
    try {
      await runtime.start();
      const handlers = tooltipHandlers();
      // Registration validates this channel against DesktopSurfaceSettings.
      const saved = (await handlers.get("settings:get-desktop")!({}, {})) as DesktopSurfaceSettings;
      const before = new Set(live);
      expect(before).toEqual(new Set(Object.values(saved.shortcuts)));

      await expect(
        handlers.get("settings:update-desktop")!({}, { shortcuts: { toggleArmory: "Alt+F9" } }),
      ).rejects.toThrow();

      expect(live).toEqual(before);
    } finally {
      await runtime.stop();
      shortcuts.register.mockImplementation(() => true);
      shortcuts.unregister.mockReset();
    }
  });
});

describe("legacy watcher removal (AC8)", () => {
  it("AC8: removes the legacy renderer-store-based watcher entry point", async () => {
    await expect(
      access(
        new URL("../../../src-electron/clipboard-watcher.ts", import.meta.url),
      ),
    ).rejects.toThrow();
  });
});
