import { mkdtempSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileDesktopHistoryRepository,
  loadCryptoProfileMetadataFromManifest,
} from "../../../src-electron/repository/desktop-history-repository";
import {
  MemoryWindowsKeyStore,
  ProfileCryptoService,
  ProfileCryptoError,
} from "../../../src-electron/crypto/profile-crypto";
import { createAppRuntime, type RuntimeComponentFactory } from "../../../src-electron/runtime/app-runtime";
import type { PasteTargetAdapter } from "../../../src-electron/paste/adapters/paste-target-adapter";
import type { PasteTargetLease } from "../../../src/shared/paste-contracts";
import { ISOLATED_NATIVE_HOST_CONFIG_DIR } from "../../setup/isolate-native-host";
import { writeAtomicJson } from "../../../src-electron/repository/atomic-file";
import { MailboxBusyError } from "../../../src-electron/sync/mailbox";

type FixtureIpcHandler = (
  event: unknown,
  payload: unknown,
) => Promise<unknown>;

/**
 * Task 4 acceptance coverage for the secure composition root.
 *
 * AC3: single-instance lock is requested before app.whenReady; a denied
 * second instance quits while the accepted instance activates its main
 * window; the runtime starts repository, crypto/settings, query/mutation,
 * paste, IPC, overlays, tray, watcher, shortcuts, and sync in order and
 * shuts down in reverse order while awaiting the repository close/flush.
 *
 * AC4: the composition root owns desktop repository access (renderer
 * requests flow through the runtime adapters into the real repository) and
 * the main process import graph stays free of renderer state. The
 * existing plain and encrypted repository contracts remain usable.
 *
 * AC5: windows load their surface-specific HTML entries beside APP_URL,
 * keeping the existing route fragments for surface identification, and every window
 * keeps contextIsolation true and nodeIntegration false.
 */

const APP_URL = "file:///opt/clipboard-manager/index.html";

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

const electron = vi.hoisted(() => {
  const state = {
    order: [] as string[],
    userDataRoot: "",
    resolveReady: null as null | (() => void),
    ipcMainHandle: vi.fn<
      (channel: string, handler: FixtureIpcHandler) => void
    >(),
    appOn: vi.fn(),
    appQuit: vi.fn(),
    appExit: vi.fn(),
    requestSingleInstanceLock: vi.fn(),
    whenReady: vi.fn(),
    getPath: vi.fn(),
  };

  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = [];
    static getAllWindows(): FakeBrowserWindow[] { return FakeBrowserWindow.instances; }
    options: Record<string, unknown>;
    loadURL = vi.fn();
    focus = vi.fn();
    on = vi.fn();
    once = vi.fn((event: string, listener: () => void) => {
      if (event === "ready-to-show") queueMicrotask(listener);
    });
    show = vi.fn();
    hide = vi.fn();
    close = vi.fn();
    isDestroyed = vi.fn(() => false);
    isVisible = vi.fn(() => false);
    isFocused = vi.fn(() => false);
    destroy = vi.fn();
    minimize = vi.fn();
    restore = vi.fn();
    isMinimized = vi.fn(() => false);
    setMenu = vi.fn();
    getBounds = vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 }));
    setBounds = vi.fn();
    setOpacity = vi.fn();
    setPosition = vi.fn();
    setSize = vi.fn();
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
            {
              openDevTools: vi.fn(),
              closeDevTools: vi.fn(),
              getURL: () => String(this.loadURL.mock.calls[0]?.[0] ?? ""),
            },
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

  // Any BrowserWindow static the runtime touches that the tests do not assert
  // on resolves to a permissive stub.
  const browserWindowProxy = new Proxy(FakeBrowserWindow, {
    get(target, prop) {
      if (prop in target) return (target as any)[prop];
      return autoStub();
    },
  });

  const globalShortcut = {
    registered: new Map<string, () => void>(),
    taken: new Set<string>(),
    register: vi.fn((accelerator: string, handler: () => void) => {
      if (
        globalShortcut.taken.has(accelerator) ||
        globalShortcut.registered.has(accelerator)
      )
        return false;
      globalShortcut.registered.set(accelerator, handler);
      return true;
    }),
    unregister: vi.fn((accelerator: string) => {
      globalShortcut.registered.delete(accelerator);
    }),
  };

  return { state, FakeBrowserWindow, browserWindowProxy, globalShortcut };
});

const nativeKeystrokeAdapters = vi.hoisted(() => {
  const instances: Array<{
    warm: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    capture: ReturnType<typeof vi.fn>;
    isValid: ReturnType<typeof vi.fn>;
    reactivate: ReturnType<typeof vi.fn>;
    injectPaste: ReturnType<typeof vi.fn>;
  }> = [];
  const create = vi.fn(() => {
    const adapter = {
      warm: vi.fn(),
      dispose: vi.fn(async () => undefined),
      capture: vi.fn(async () => null),
      isValid: vi.fn(async () => false),
      reactivate: vi.fn(async () => false),
      injectPaste: vi.fn(async () => "failed" as const),
    };
    instances.push(adapter);
    return adapter;
  });
  return { instances, create };
});

vi.mock(
  "../../../src-electron/paste/adapters/windows-keystroke-adapter",
  () => ({
    createWindowsKeystrokeAdapter: nativeKeystrokeAdapters.create,
  }),
);

vi.mock("electron", () => {
  const { state, browserWindowProxy, globalShortcut } = electron;

  const app = new Proxy(
    {
      requestSingleInstanceLock: state.requestSingleInstanceLock,
      whenReady: state.whenReady,
      on: state.appOn,
      quit: state.appQuit,
      exit: state.appExit,
      getPath: state.getPath,
      isPackaged: false,
    },
    {
      get(target, prop) {
        if (prop === "then") return undefined;
        if (!(prop in target)) (target as any)[prop] = vi.fn();
        return (target as any)[prop];
      },
    },
  );

  const explicit: Record<string, unknown> = {
    app,
    BrowserWindow: browserWindowProxy,
    ipcMain: {
      handle: state.ipcMainHandle,
      on: vi.fn(),
      removeHandler: vi.fn(),
    },
    globalShortcut,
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
    clipboard: {
      readText: vi.fn(() => ""),
      writeText: vi.fn(),
      readImage: vi.fn(() => ({ isEmpty: () => true, toDataURL: () => "" })),
      writeImage: vi.fn(),
    },
    nativeImage: {
      createFromPath: vi.fn(() => ({
        resize: vi.fn(() => ({})),
        isEmpty: () => false,
      })),
    },
    screen: {
      getAllDisplays: vi.fn(() => [{
        id: 1,
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      }]),
      getDisplayNearestPoint: vi.fn(() => ({
        id: 1,
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      })),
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

  return new Proxy(explicit, {
    get(target, prop) {
      if (prop === "__esModule" || prop === "then") return undefined;
      if (!(prop in target)) (target as any)[prop] = autoStub();
      return (target as any)[prop];
    },
  });
});

function flexibleComponent(
  name: string,
  order?: string[],
): RuntimeComponentFactory {
  return () =>
    new Proxy(
      {
        start: vi.fn(() => {
          order?.push(`${name}:start`);
        }),
        stop: vi.fn(() => {
          order?.push(`${name}:stop`);
        }),
      },
      {
        get(target, prop) {
          if (prop === "then") return undefined;
          if (!(prop in target)) (target as any)[prop] = vi.fn();
          return (target as any)[prop];
        },
      },
    );
}

function recordingRepository(
  order: string[],
  closeGate?: { promise: Promise<void> },
) {
  return {
    open: vi.fn(async () => {
      order.push("repository:open");
      return { generation: "gen-1", revision: 0, revisionVector: {} };
    }),
    close: vi.fn(async () => {
      order.push("repository:close");
      await closeGate?.promise;
    }),
    query: vi.fn(),
    getPayload: vi.fn(),
    getThumbnail: vi.fn(),
    transact: vi.fn(),
    exportOperations: vi.fn(),
    applyOperations: vi.fn(),
    rotatePassphrase: vi.fn(),
    enableEncryption: vi.fn(),
    resetPassphrase: vi.fn(),
    persistMailboxOperation: vi.fn(),
    persistMailboxAcknowledgement: vi.fn(),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

const roots: string[] = [];
async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "electron-runtime-"));
  roots.push(root);
  return root;
}

function windowListener(
  window: InstanceType<typeof electron.FakeBrowserWindow>,
  event: string,
): (() => void) | undefined {
  return window.on.mock.calls.find(([name]) => name === event)?.[1];
}

async function stopMainRuntime(): Promise<void> {
  const willQuit = electron.state.appOn.mock.calls.find(
    ([event]) => event === "will-quit",
  )?.[1];
  if (!willQuit) return;
  const { app } = (await import("electron")) as unknown as {
    app: { exit: ReturnType<typeof vi.fn> };
  };
  if (!app.exit.mock.calls.length) willQuit({ preventDefault: vi.fn() });
  await waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
}

/** Dedicated fresh userData directory, isolated from repository roots. */
function createUserDataRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "electron-userdata-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR =
    ISOLATED_NATIVE_HOST_CONFIG_DIR;
  await Promise.all(
    roots
      .splice(0)
      .map((root) =>
        rm(root, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        }),
      ),
  );
});

/** Real I/O under load (fsync, sockets) can outlast vi.waitFor's 1 s default. */
const waitFor = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 10_000, interval: 50 });

const MAIN_MODULE = "../../../src-electron/electron-main";

async function importMain(): Promise<void> {
  vi.resetModules();
  await import(MAIN_MODULE);
}

/**
 * Waits until the runtime's IPC component has registered its first handler.
 * Handler registration happens after `repository.open()` in the startup
 * order, so once this resolves the repository's initial writes have settled
 * and the asynchronous app-ready chain can no longer race cleanup.
 */
async function waitRuntimeStarted(minWindows = 1): Promise<void> {
  await waitFor(() => {
    expect(electron.state.ipcMainHandle.mock.calls.length).toBeGreaterThan(0);
    expect(electron.FakeBrowserWindow.instances.length).toBeGreaterThanOrEqual(
      minWindows,
    );
  });
}

beforeEach(() => {
  const { state } = electron;
  nativeKeystrokeAdapters.instances.length = 0;
  nativeKeystrokeAdapters.create.mockClear();
  state.order.length = 0;
  electron.FakeBrowserWindow.instances.length = 0;
  electron.globalShortcut.registered.clear();
  electron.globalShortcut.taken.clear();
  electron.globalShortcut.register.mockClear();
  electron.globalShortcut.unregister.mockClear();
  state.ipcMainHandle.mockReset();
  state.appOn.mockReset();
  state.appQuit.mockReset();
  state.appExit.mockReset();
  state.requestSingleInstanceLock.mockReset();
  state.whenReady.mockReset();
  state.getPath.mockReset();
  state.requestSingleInstanceLock.mockImplementation(() => {
    state.order.push("requestSingleInstanceLock");
    return true;
  });
  state.whenReady.mockImplementation(() => {
    state.order.push("whenReady");
    return new Promise<void>((resolve) => {
      state.resolveReady = resolve;
    });
  });
  state.userDataRoot = createUserDataRoot();
  state.getPath.mockImplementation(() => state.userDataRoot);
  // electron-main starts the real sync component: keep its endpoint here.
  process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR = join(
    state.userDataRoot,
    "native-host",
  );
  process.env.APP_URL = APP_URL;
  process.env.DESKTOP_PRELOAD_FOLDER = "preload";
  process.env.DESKTOP_PRELOAD_EXTENSION = ".cjs";
  delete process.env.DEBUGGING;
});

describe("single-instance ownership (AC3)", () => {
  it("requests the single-instance lock before awaiting app readiness", async () => {
    await importMain();

    expect(electron.state.requestSingleInstanceLock).toHaveBeenCalledTimes(1);
    expect(electron.state.order).toEqual([
      "requestSingleInstanceLock",
      "whenReady",
    ]);
  });

  it("quits immediately without starting the runtime when the lock is denied", async () => {
    electron.state.requestSingleInstanceLock.mockImplementation(() => false);

    await importMain();
    await flush();

    expect(electron.state.appQuit).toHaveBeenCalledTimes(1);
    expect(electron.FakeBrowserWindow.instances).toHaveLength(0);
    expect(electron.state.ipcMainHandle).not.toHaveBeenCalled();
    expect(electron.state.appOn).not.toHaveBeenCalledWith(
      "second-instance",
      expect.any(Function),
    );
  });

  it("opens and focuses the Settings window when a second instance arrives", async () => {
    await importMain();
    electron.state.resolveReady?.();
    await waitRuntimeStarted(2);

    const secondInstanceListeners = electron.state.appOn.mock.calls
      .filter(([event]) => event === "second-instance")
      .map(([, listener]) => listener);
    expect(secondInstanceListeners).toHaveLength(1);

    secondInstanceListeners[0]();
    const settingsWindow = electron.FakeBrowserWindow.instances.find((win) => {
      const url = win.loadURL.mock.calls[0]?.[0] as string;
      return typeof url === "string" && url === "file:///opt/clipboard-manager/settings.html#/desktop-settings";
    });
    expect(settingsWindow).toBeDefined();
    await waitFor(() => expect(settingsWindow!.focus).toHaveBeenCalledOnce());

    // A second launch focuses the same window instead of opening another.
    secondInstanceListeners[0]();
    expect(
      electron.FakeBrowserWindow.instances.filter((win) =>
        String(win.loadURL.mock.calls[0]?.[0]).endsWith("#/desktop-settings"),
      ),
    ).toHaveLength(1);
    await stopMainRuntime();
  });

  it("releases registered shortcuts only while Settings owns focus", async () => {
    await importMain();
    electron.state.resolveReady?.();
    await waitRuntimeStarted(3);
    expect(electron.globalShortcut.registered.size).toBe(12);

    const settingsWindow = electron.FakeBrowserWindow.instances.find((window) =>
      String(window.loadURL.mock.calls[0]?.[0]).endsWith("#/desktop-settings"),
    )!;
    expect(settingsWindow.show).not.toHaveBeenCalled();
    expect(electron.globalShortcut.registered.size).toBe(12);

    const onFocus = windowListener(settingsWindow, "focus");
    const onBlur = windowListener(settingsWindow, "blur");
    expect(onFocus).toBeTypeOf("function");
    expect(onBlur).toBeTypeOf("function");
    settingsWindow.isFocused.mockReturnValue(true);
    onFocus!();
    expect(electron.globalShortcut.registered.size).toBe(0);

    settingsWindow.isFocused.mockReturnValue(false);
    onBlur!();
    expect(electron.globalShortcut.registered.size).toBe(12);
    await stopMainRuntime();
  });

  it("does not resume global shortcuts when Settings closes during shutdown", async () => {
    await importMain();
    electron.state.resolveReady?.();
    await waitRuntimeStarted(3);
    const settingsWindow = electron.FakeBrowserWindow.instances.find((window) =>
      String(window.loadURL.mock.calls[0]?.[0]).endsWith("#/desktop-settings"),
    )!;
    const onFocus = windowListener(settingsWindow, "focus");
    const onClosed = windowListener(settingsWindow, "closed");
    expect(onFocus).toBeTypeOf("function");
    expect(onClosed).toBeTypeOf("function");
    settingsWindow.isFocused.mockReturnValue(true);
    onFocus!();
    expect(electron.globalShortcut.registered.size).toBe(0);
    const registrationsBeforeShutdown =
      electron.globalShortcut.register.mock.calls.length;
    settingsWindow.destroy.mockImplementation(() => onClosed!());

    const willQuit = electron.state.appOn.mock.calls.find(
      ([event]) => event === "will-quit",
    )?.[1];
    willQuit({ preventDefault: vi.fn() });
    const { app } = (await import("electron")) as unknown as {
      app: { exit: ReturnType<typeof vi.fn> };
    };
    await waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));

    expect(electron.globalShortcut.register.mock.calls.length).toBe(
      registrationsBeforeShutdown,
    );
    expect(electron.globalShortcut.registered.size).toBe(0);
  });

  it("keeps running as a tray app when every window is closed", async () => {
    await importMain();
    const windowAllClosed = electron.state.appOn.mock.calls.find(
      ([event]) => event === "window-all-closed",
    )?.[1];
    windowAllClosed();
    expect(electron.state.appQuit).not.toHaveBeenCalled();
  });

  it("holds will-quit until the runtime has shut down, then exits the process", async () => {
    await importMain();
    electron.state.resolveReady?.();
    await waitRuntimeStarted(2);
    const nativeAdapter = nativeKeystrokeAdapters.instances[0];
    const isWindows = process.platform === "win32";
    expect(nativeAdapter !== undefined).toBe(isWindows);

    const willQuit = electron.state.appOn.mock.calls.find(
      ([event]) => event === "will-quit",
    )?.[1];
    const event = { preventDefault: vi.fn() };
    willQuit(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    // Electron ignores app.quit() after a prevented will-quit; the process
    // must exit explicitly once every component (windows included) stopped.
    const { app } = (await import("electron")) as unknown as {
      app: { exit: ReturnType<typeof vi.fn> };
    };
    await waitFor(() => expect(app.exit).toHaveBeenCalledWith(0));
    if (nativeAdapter !== undefined) {
      expect(nativeAdapter.dispose).toHaveBeenCalledOnce();
    }
    for (const win of electron.FakeBrowserWindow.instances) {
      expect(win.destroy).toHaveBeenCalled();
    }
  });
});

describe("runtime lifecycle (AC3)", () => {
  function overridesWithRecorder(order: string[]) {
    return {
      repository: () => recordingRepository(order) as never,
      cryptoSettings: flexibleComponent("cryptoSettings", order),
      queryMutation: flexibleComponent("queryMutation", order),
      paste: flexibleComponent("paste", order),
      ipc: flexibleComponent("ipc", order),
      overlays: flexibleComponent("overlays", order),
      tray: flexibleComponent("tray", order),
      watcher: flexibleComponent("watcher", order),
      shortcuts: flexibleComponent("shortcuts", order),
      sync: flexibleComponent("sync", order),
    };
  }

  it("starts every component in the fixed composition order", async () => {
    const order: string[] = [];
    const runtime = createAppRuntime(overridesWithRecorder(order));

    await runtime.start();

    expect(order).toEqual([
      "repository:open",
      "cryptoSettings:start",
      "queryMutation:start",
      "paste:start",
      "shortcuts:start",
      "ipc:start",
      "overlays:start",
      "tray:start",
      "watcher:start",
      "sync:start",
    ]);
  });

  it("shuts every component down in reverse order", async () => {
    const order: string[] = [];
    const runtime = createAppRuntime(overridesWithRecorder(order));
    await runtime.start();
    order.length = 0;

    await runtime.stop();

    expect(order).toEqual([
      "sync:stop",
      "watcher:stop",
      "tray:stop",
      "overlays:stop",
      "ipc:stop",
      "shortcuts:stop",
      "paste:stop",
      "queryMutation:stop",
      "cryptoSettings:stop",
      "repository:close",
    ]);
  });

  it("does not resolve shutdown before the repository close/flush settles", async () => {
    const order: string[] = [];
    const gate = deferred();
    const runtime = createAppRuntime({
      ...overridesWithRecorder(order),
      repository: () => recordingRepository(order, gate) as never,
    });
    await runtime.start();
    order.length = 0;

    let settled = false;
    const stopping = runtime.stop().then(() => {
      settled = true;
    });
    await flush();
    await flush();
    expect(order).toContain("repository:close");
    expect(settled).toBe(false);

    gate.resolve();
    await stopping;
    expect(settled).toBe(true);
  });
});

describe.each([
  {
    surface: "tooltip" as const,
    route: "tooltip",
    hideChannel: "overlay:hide-tooltip",
  },
  {
    surface: "quick-armory" as const,
    route: "armory",
    hideChannel: "overlay:hide-armory",
  },
])("$surface dismissal focus hand-back", ({ surface, route, hideChannel }) => {
  async function startOverlay(hasLease: boolean) {
    const repository = new FileDesktopHistoryRepository({
      root: await createRoot(),
      actorId: "desktop-actor",
    });
    const lease: PasteTargetLease | null = hasLease
      ? {
          id: "dismissal-target",
          generation: 1,
          capturedAt: 1,
          platform: "win32",
          windowId: "0x0000000000001234",
          processId: process.pid + 1,
          executableName: "notepad.exe",
          displayId: "1",
          adapter: "window-keystroke",
        }
      : null;
    const order: string[] = [];
    const adapter = {
      capture: vi.fn(async () => lease),
      isValid: vi.fn(async () => true),
      reactivate: vi.fn(async () => {
        order.push("reactivate");
        return true;
      }),
      injectPaste: vi.fn(async () => "failed" as const),
    } satisfies PasteTargetAdapter;
    const runtime = createAppRuntime({
      repository: () => repository,
      targetAdapter: adapter,
      tray: flexibleComponent("tray") as RuntimeComponentFactory,
      watcher: flexibleComponent("watcher") as RuntimeComponentFactory,
      shortcuts: flexibleComponent("shortcuts") as RuntimeComponentFactory,
      sync: flexibleComponent("sync") as RuntimeComponentFactory,
    });
    await runtime.start();
    const window = electron.FakeBrowserWindow.instances.find((candidate) =>
      candidate.loadURL.mock.calls.some(([url]) =>
        String(url).endsWith(`#/${route}`),
      ),
    );
    if (!window) throw new Error(`The ${surface} window was not created`);
    let visible = false;
    let focused = false;
    let minimized = false;
    window.isVisible.mockImplementation(() => visible);
    window.isFocused.mockImplementation(() => focused);
    window.isMinimized.mockImplementation(() => minimized);
    window.show.mockImplementation(() => {
      order.push(minimized ? "show-minimized" : "show-normal");
      visible = true;
    });
    window.focus.mockImplementation(() => {
      focused = true;
    });
    window.minimize.mockImplementation(() => {
      order.push("minimize");
      minimized = true;
      focused = false;
    });
    window.hide.mockImplementation(() => {
      order.push("hide");
      visible = false;
      focused = false;
    });
    window.restore.mockImplementation(() => {
      order.push(visible ? "restore-visible" : "restore-hidden");
      minimized = false;
      visible = true;
      focused = true;
    });
    window.setBounds.mockImplementation(() => {
      order.push("position");
    });
    const open = () =>
      surface === "tooltip" ? runtime.openTooltip() : runtime.openArmory();
    await open();
    expect(window.isVisible()).toBe(true);
    expect(window.isFocused()).toBe(true);
    order.length = 0;
    const handler = electron.state.ipcMainHandle.mock.calls.find(([channel]) => channel === hideChannel)?.[1];
    if (!handler) throw new Error(`The ${hideChannel} handler was not registered`);
    return {
      runtime,
      adapter,
      lease,
      order,
      window,
      open,
      dismiss: () => handler({ sender: window.webContents }, {}),
      setFocused(value: boolean) {
        focused = value;
      },
      blur() {
        focused = false;
        const listener = windowListener(window, "blur");
        if (!listener) throw new Error(`The ${surface} blur handler was not registered`);
        listener();
      },
    };
  }

  it.each(["renderer", "shortcut"] as const)(
    "returns focus without a lease on %s dismissal and restores only on explicit reopen",
    async (entry) => {
      const overlay = await startOverlay(false);
      try {
        if (entry === "renderer") await overlay.dismiss();
        else await overlay.runtime.toggleOverlay(surface);

        expect(overlay.order).toEqual(["minimize", "hide"]);
        expect(overlay.window.isVisible()).toBe(false);
        expect(overlay.window.isMinimized()).toBe(true);
        expect(overlay.adapter.reactivate).not.toHaveBeenCalled();
        expect(overlay.window.restore).not.toHaveBeenCalled();

        await overlay.open();
        expect(overlay.order).toEqual(["minimize", "hide", "restore-hidden", "position", "show-normal"]);
        expect(overlay.window.isVisible()).toBe(true);
        expect(overlay.window.isMinimized()).toBe(false);
      } finally {
        await overlay.runtime.stop();
      }
    },
  );

  it("keeps the captured-target hand-back without minimizing or restoring the overlay", async () => {
    const overlay = await startOverlay(true);
    try {
      await overlay.dismiss();

      expect(overlay.order).toEqual(["hide", "reactivate"]);
      expect(overlay.adapter.reactivate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        windowId: overlay.lease!.windowId,
        processId: overlay.lease!.processId,
      }));
      expect(overlay.window.minimize).not.toHaveBeenCalled();
      expect(overlay.window.restore).not.toHaveBeenCalled();
    } finally {
      await overlay.runtime.stop();
    }
  });

  it.each([false, true])("only hides a non-focused overlay (captured lease: %s)", async (hasLease) => {
    const overlay = await startOverlay(hasLease);
    try {
      overlay.setFocused(false);
      await overlay.dismiss();

      expect(overlay.order).toEqual(["hide"]);
      expect(overlay.adapter.reactivate).not.toHaveBeenCalled();
      expect(overlay.window.minimize).not.toHaveBeenCalled();
      expect(overlay.window.restore).not.toHaveBeenCalled();
    } finally {
      await overlay.runtime.stop();
    }
  });

  it.each([false, true])("only hides on blur (captured lease: %s)", async (hasLease) => {
    const overlay = await startOverlay(hasLease);
    try {
      overlay.blur();
      await waitFor(() => expect(overlay.window.isVisible()).toBe(false));

      expect(overlay.order).toEqual(["hide"]);
      expect(overlay.adapter.reactivate).not.toHaveBeenCalled();
      expect(overlay.window.minimize).not.toHaveBeenCalled();
      expect(overlay.window.restore).not.toHaveBeenCalled();
    } finally {
      await overlay.runtime.stop();
    }
  });
});

describe("runtime repository adapters (AC4)", () => {
  const TEXT_ITEM = {
    id: "clip-1",
    timestamp: 10,
    type: "text" as const,
    content: "adapter-hello",
    isPinned: false,
    source: "desktop" as const,
  };

  const QUERY = {
    clientId: "tooltip",
    token: 1,
    query: "",
    category: "all",
    filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
    offset: 0,
    limit: 30,
  };

  async function startWithRepository(repository: unknown) {
    const runtime = createAppRuntime({
      repository: () => repository as never,
      paste: flexibleComponent("paste"),
      tray: flexibleComponent("tray"),
      watcher: flexibleComponent("watcher"),
      shortcuts: flexibleComponent("shortcuts"),
      sync: flexibleComponent("sync"),
    });
    await runtime.start();
    const tooltip = electron.FakeBrowserWindow.instances.find((window) =>
      window.loadURL.mock.calls.some(([url]) =>
        String(url).endsWith("#/tooltip"),
      ),
    );
    if (!tooltip) throw new Error("Tooltip sender was not created");
    const handlers = new Map<string, FixtureIpcHandler>(
      electron.state.ipcMainHandle.mock.calls.map(([channel, handler]) => [
        channel,
        (_event: unknown, payload: unknown) =>
          handler({ sender: tooltip.webContents }, payload),
      ] as const),
    );
    return { runtime, handlers };
  }

  it("rejects unknown and cross-surface renderers before dispatching sensitive IPC", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
    });
    const { runtime } = await startWithRepository(repository);
    const settings = electron.FakeBrowserWindow.instances.find((window) =>
      window.loadURL.mock.calls.some(([url]) =>
        String(url).endsWith("#/desktop-settings"),
      ),
    );
    const tooltip = electron.FakeBrowserWindow.instances.find((window) =>
      window.loadURL.mock.calls.some(([url]) =>
        String(url).endsWith("#/tooltip"),
      ),
    );
    const armory = electron.FakeBrowserWindow.instances.find((window) =>
      window.loadURL.mock.calls.some(([url]) =>
        String(url).endsWith("#/armory"),
      ),
    );
    expect(tooltip).toBeDefined();
    expect(armory).toBeDefined();
    const registrations = new Map(electron.state.ipcMainHandle.mock.calls);
    const query = registrations.get("history:query")!;
    const diagnostics = registrations.get("diagnostics:get")!;
    const armorySession = registrations.get("history:get-armory-session")!;
    await expect(
      query({ sender: { id: "unknown" } }, QUERY),
    ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    await expect(
      query({ sender: armory!.webContents }, QUERY),
    ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    await expect(
      diagnostics({ sender: tooltip!.webContents }, {}),
    ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    await expect(
      armorySession({ sender: tooltip!.webContents }, {}),
    ).rejects.toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    // Settings is lazily created. Opening it registers the exact owning webContents.
    runtime.openSettings();
    const settingsWindow = electron.FakeBrowserWindow.instances.find((window) =>
      window.loadURL.mock.calls.some(([url]) =>
        String(url).endsWith("#/desktop-settings"),
      ),
    );
    expect(settingsWindow ?? settings).toBeDefined();
    await expect(
      query({ sender: settingsWindow!.webContents }, QUERY),
    ).resolves.toMatchObject({ success: true });
    await runtime.stop();
  });

  it("keeps first-run onboarding honest: 'paired' needs a paired browser, 'postponed' completes", async () => {
    const root = await createRoot();
    await writeFile(
      join(electron.state.userDataRoot, "onboarding.json"),
      JSON.stringify({
        version: 1,
        completedAt: null,
        browserPairing: "pending",
      }),
    );
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
    });
    const { runtime } = await startWithRepository(repository);
    runtime.openSettings();
    const settings = electron.FakeBrowserWindow.instances.find((window) =>
      window.loadURL.mock.calls.some(([url]) =>
        String(url).endsWith("#/desktop-settings"),
      ),
    )!;
    const registrations = new Map(electron.state.ipcMainHandle.mock.calls);
    const getState = registrations.get("onboarding:get-state")!;
    const complete = registrations.get("onboarding:complete")!;
    const asSettings = { sender: settings.webContents };
    await expect(getState(asSettings, {})).resolves.toMatchObject({
      active: true,
      completedAt: null,
      browserPairing: "pending",
    });
    // No browser is paired: the renderer cannot claim otherwise.
    await expect(
      complete(asSettings, { browserPairing: "paired" }),
    ).rejects.toThrow("NOT_PAIRED");
    await expect(
      complete(asSettings, { browserPairing: "postponed" }),
    ).resolves.toBeUndefined();
    await expect(getState(asSettings, {})).resolves.toMatchObject({
      active: false,
      browserPairing: "postponed",
    });
    await runtime.stop();
  });

  it("serves renderer queries through the plain repository contract", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
    });
    const { runtime, handlers } = await startWithRepository(repository);

    await repository.transact([{ type: "add", item: TEXT_ITEM }]);
    const page = (await handlers.get("history:query")!({}, QUERY)) as {
      success: boolean;
      items: Array<{ id: string }>;
    };

    expect(page.success).toBe(true);
    expect(page.items.map((item) => item.id)).toContain("clip-1");

    await runtime.stop();
  });

  it("replaces pending recovery keys, guards concurrent actions, revokes browsers and announces encryption", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({ root, actorId: "desktop-actor" });
    const enable = vi.spyOn(repository, "enableEncryption");
    const gate = Promise.withResolvers<void>();
    enable.mockImplementationOnce(() => gate.promise);
    await writeAtomicJson(join(electron.state.userDataRoot, "pairing", "pairing.json"), {
      schemaVersion: 1, generation: 0, identity: null,
      pairings: [{ pairingId: "browser_123", label: "Chrome", fingerprint: "ABCD-EFGH-JKLM-NPQR", pairedAt: 1000 }],
    });
    const { runtime } = await startWithRepository(repository);
    runtime.openSettings();
    const settings = electron.FakeBrowserWindow.instances.find(window => window.loadURL.mock.calls.some(([url]) => String(url).endsWith("#/desktop-settings")))!;
    const handlers = new Map(electron.state.ipcMainHandle.mock.calls);
    const event = { sender: settings.webContents };
    const prepare = () => handlers.get("crypto:prepare-encryption")!(event, {});
    const submit = (recoveryConfirmation: unknown, passphrase = "new secret") =>
      handlers.get("crypto:enable-encryption")!(event, { passphrase, recoveryConfirmation });
    try {
      await expect(submit("key")).resolves.toEqual({ success: false, error: "NO_PENDING_RECOVERY_KEY" });
      const first = await prepare();
      const second = await prepare();
      expect(second).not.toBe(first);
      await expect(submit(first)).resolves.toEqual({ success: false, error: "RECOVERY_MISMATCH" });
      await expect(submit(second, "   ")).resolves.toEqual({ success: false, error: "PASSPHRASE_INVALID" });
      const confirmation = String(second).toLowerCase().replaceAll("-", " ");
      const pending = submit(confirmation, " new secret ");
      await vi.waitFor(() => expect(enable).toHaveBeenCalledOnce());
      expect(enable.mock.calls[0]?.slice(0, 2)).toEqual([" new secret ", second]);
      await expect(submit(second)).resolves.toEqual({ success: false, error: "BUSY" });
      await expect(prepare()).rejects.toThrow("BUSY");
      await expect(handlers.get("crypto:reset-passphrase")!(event, { recoveryKey: "key", nextPassphrase: "next secret" })).resolves.toEqual({ success: false, error: "BUSY" });
      gate.resolve();
      await expect(pending).resolves.toEqual({ success: true });
      await expect(submit(second)).resolves.toEqual({ success: false, error: "NO_PENDING_RECOVERY_KEY" });
      const stored = JSON.parse(await readFile(join(electron.state.userDataRoot, "pairing", "pairing.json"), "utf8"));
      expect(stored.pairings).toEqual([]);
      for (const window of electron.FakeBrowserWindow.instances) {
        expect(window.webContents.send).toHaveBeenCalledWith("lock-state:changed", { type: "lock-state-changed", locked: false });
      }
    } finally {
      gate.resolve();
      await runtime.stop();
    }
  });

  it("maps reset and rotation errors and announces successful reset", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({ root, actorId: "desktop-actor" });
    const reset = vi.spyOn(repository, "resetPassphrase");
    const rotate = vi.spyOn(repository, "rotatePassphrase");
    const { runtime } = await startWithRepository(repository);
    runtime.openSettings();
    const settings = electron.FakeBrowserWindow.instances.find(window => window.loadURL.mock.calls.some(([url]) => String(url).endsWith("#/desktop-settings")))!;
    const handlers = new Map(electron.state.ipcMainHandle.mock.calls);
    const event = { sender: settings.webContents };
    const request = { recoveryKey: " raw key ", nextPassphrase: " next secret " };
    try {
      await expect(handlers.get("crypto:reset-passphrase")!(event, { ...request, nextPassphrase: "" })).resolves.toEqual({ success: false, error: "PASSPHRASE_INVALID" });
      expect(reset).not.toHaveBeenCalled();
      for (const [code, error] of [
        ["WRONG_RECOVERY_KEY", "WRONG_RECOVERY_KEY"], ["PROFILE_LOCKED", "BUSY"],
        ["UNSUPPORTED_CRYPTO_MODE", "UNSUPPORTED_CRYPTO_MODE"], ["AUTHENTICATION_FAILED", "FAILED"],
      ] as const) {
        reset.mockRejectedValueOnce(new ProfileCryptoError(code));
        await expect(handlers.get("crypto:reset-passphrase")!(event, request)).resolves.toEqual({ success: false, error });
      }
      reset.mockRejectedValueOnce(new MailboxBusyError());
      await expect(handlers.get("crypto:reset-passphrase")!(event, request)).resolves.toEqual({ success: false, error: "BUSY" });
      rotate.mockRejectedValueOnce(new ProfileCryptoError("WRONG_PASSPHRASE"));
      await expect(handlers.get("crypto:rotate-passphrase")!(event, { currentPassphrase: "old", nextPassphrase: "next secret" })).resolves.toEqual({ success: false, error: "WRONG_PASSPHRASE" });
      reset.mockResolvedValueOnce(undefined);
      await expect(handlers.get("crypto:reset-passphrase")!(event, request)).resolves.toEqual({ success: true });
      expect(reset).toHaveBeenLastCalledWith(" raw key ", " next secret ");
      expect(settings.webContents.send).toHaveBeenCalledWith("lock-state:changed", { type: "lock-state-changed", locked: false });
    } finally {
      await runtime.stop();
    }
  });

  it("serves renderer queries and payloads through the encrypted repository contract", async () => {
    const root = await createRoot();
    const crypto = new ProfileCryptoService({
      keyStore: new MemoryWindowsKeyStore(),
    });
    await crypto.createEncryptedProfile({
      profileId: "runtime-profile",
      passphrase: "correct horse battery staple",
    });
    await crypto.unlockWithPassphrase("correct horse battery staple");
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });
    const { runtime, handlers } = await startWithRepository(repository);

    await repository.transact([{ type: "add", item: TEXT_ITEM }]);
    const page = (await handlers.get("history:query")!({}, QUERY)) as {
      success: boolean;
      items: Array<{ id: string }>;
    };
    const payload = (await handlers.get("history:get-payload")!(
      {},
      { id: "clip-1" },
    )) as {
      success: boolean;
      payload?: { content: string };
    };

    expect(page.success).toBe(true);
    expect(page.items.map((item) => item.id)).toContain("clip-1");
    expect(payload.success).toBe(true);
    expect(payload.payload?.content).toBe("adapter-hello");

    await runtime.stop();
  });

  it("starts with a locked encrypted profile and serves history once it is unlocked", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const creator = new ProfileCryptoService({ keyStore });
    await creator.createEncryptedProfile({
      profileId: "locked-runtime",
      passphrase: "correct horse battery staple",
    });
    const seed = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: creator,
    });
    await seed.transact([{ type: "add", item: TEXT_ITEM }]);
    await seed.close();

    const metadata = loadCryptoProfileMetadataFromManifest(
      JSON.parse(await readFile(join(root, "manifest.json"), "utf8")),
    );
    const lockedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: metadata!,
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: lockedCrypto,
    });
    const { runtime, handlers } = await startWithRepository(repository);
    expect(runtime.isRunning()).toBe(true);
    await expect(
      handlers.get("history:query")!({}, QUERY),
    ).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });

    await lockedCrypto.unlockWithPassphrase("correct horse battery staple");
    const page = (await handlers.get("history:query")!({}, QUERY)) as {
      items: Array<{ id: string }>;
    };
    expect(page.items.map((item) => item.id)).toContain("clip-1");

    await runtime.stop();
  });

  it("reports an occupied Quick Slot as a conflict until replacement is explicit", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
    });
    const { runtime, handlers } = await startWithRepository(repository);
    await repository.transact([
      { type: "add", item: TEXT_ITEM },
      {
        type: "add",
        item: { ...TEXT_ITEM, id: "clip-2", content: "second", timestamp: 11 },
      },
    ]);
    const assign = handlers.get("history:assign-quick-slot")!;

    await assign({}, { slot: 2, itemId: "clip-1", replace: false });
    const conflict = (await assign(
      {},
      { slot: 2, itemId: "clip-2", replace: false },
    )) as {
      success: boolean;
      conflict?: { slot: number; item: { id: string } };
    };
    expect(conflict.success).toBe(false);
    expect(conflict.conflict).toMatchObject({
      slot: 2,
      item: { id: "clip-1" },
    });
    expect(
      (await repository.getQuickSlots()).find((entry) => entry.slot === 2)
        ?.itemId,
    ).toBe("clip-1");

    const replaced = (await assign(
      {},
      { slot: 2, itemId: "clip-2", replace: true },
    )) as {
      success: boolean;
      conflict?: unknown;
    };
    expect(replaced).toMatchObject({ success: true });
    expect(replaced.conflict).toBeUndefined();

    await runtime.stop();
  });

  it("reports the winner as a conflict when two assignments race for one slot", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
    });
    const { runtime, handlers } = await startWithRepository(repository);
    await repository.transact([
      { type: "add", item: TEXT_ITEM },
      {
        type: "add",
        item: { ...TEXT_ITEM, id: "clip-2", content: "second", timestamp: 11 },
      },
    ]);
    const assign = handlers.get("history:assign-quick-slot")!;

    const results = (await Promise.all([
      assign({}, { slot: 3, itemId: "clip-1", replace: false }),
      assign({}, { slot: 3, itemId: "clip-2", replace: false }),
    ])) as Array<{
      success: boolean;
      conflict?: { slot: number; item: { id: string } };
    }>;

    const winner = results.find((result) => result.success);
    const loser = results.find((result) => !result.success);
    expect(winner).toBeDefined();
    const occupantId = (await repository.getQuickSlots()).find(
      (entry) => entry.slot === 3,
    )?.itemId;
    expect(loser?.conflict).toMatchObject({
      slot: 3,
      item: { id: occupantId },
    });

    await runtime.stop();
  });
});

describe("main process import graph (AC4)", () => {
  it("imports without Preact or renderer stores", async () => {
    vi.resetModules();
    vi.doMock("preact", () => {
      throw new Error("RENDERER_CANARY");
    });
    vi.doMock("src/stores/clipboard", () => {
      throw new Error("STORE_CANARY");
    });

    await expect(import(MAIN_MODULE)).resolves.toBeDefined();
  });

  it("imports without touching browser globals", async () => {
    vi.resetModules();
    vi.doMock("preact", () => {
      throw new Error("RENDERER_CANARY");
    });
    vi.doMock("src/stores/clipboard", () => {
      throw new Error("STORE_CANARY");
    });

    const browserGlobals = ["window", "document"] as const;
    const originals: Array<
      [(typeof browserGlobals)[number], PropertyDescriptor | undefined]
    > = browserGlobals.map((name) => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]);
    for (const name of browserGlobals) {
      Object.defineProperty(globalThis, name, {
        configurable: true,
        get() {
          throw new Error("BROWSER_GLOBAL_CANARY:" + name);
        },
      });
    }

    try {
      await expect(import(MAIN_MODULE)).resolves.toBeDefined();
    } finally {
      for (const [name, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    }
  });
});

describe("window routing and security (AC5)", () => {
  const SECURITY =
    "every window must keep contextIsolation true and nodeIntegration false";

  function expectSecureWindows(): void {
    expect(electron.FakeBrowserWindow.instances.length).toBeGreaterThanOrEqual(
      1,
    );
    for (const win of electron.FakeBrowserWindow.instances) {
      const webPreferences = win.options.webPreferences as Record<
        string,
        unknown
      >;
      expect(webPreferences, SECURITY).toMatchObject({
        contextIsolation: true,
        nodeIntegration: false,
      });
    }
  }

  function loadedUrls(): string[] {
    return electron.FakeBrowserWindow.instances.map(
      (win) => win.loadURL.mock.calls[0]?.[0] as string,
    );
  }

  /** Windows that loaded the bare configured entry (no surface route). */
  function spaEntryUrls(): string[] {
    return loadedUrls().filter(
      (url) => url.startsWith(APP_URL) && !url.includes("#"),
    );
  }

  /** Overlay windows load their own document in APP_URL's directory. */
  function overlayUrls(route: "tooltip" | "armory"): string[] {
    return loadedUrls().filter(
      (url) => url === `file:///opt/clipboard-manager/${route}.html#/${route}`,
    );
  }

  it("starts tray-first with only hidden windows, all secure", async () => {
    await importMain();
    electron.state.resolveReady?.();
    await waitRuntimeStarted(3);
    await waitFor(() => {
      expect(overlayUrls("tooltip")).toHaveLength(1);
      expect(overlayUrls("armory")).toHaveLength(1);
    });

    expectSecureWindows();
    // The Settings renderer is prepared in the background but stays hidden.
    expect(spaEntryUrls()).toHaveLength(0);
    const preparedSettings = electron.FakeBrowserWindow.instances.filter(
      (win) =>
        String(win.loadURL.mock.calls[0]?.[0]).includes("#/desktop-settings"),
    );
    expect(preparedSettings).toHaveLength(1);
    expect(preparedSettings[0]!.show).not.toHaveBeenCalled();
    for (const win of electron.FakeBrowserWindow.instances) {
      expect(win.options.show).toBe(false);
    }
  });

  it("loads bundled surface HTML entries and preload in a production build without APP_URL", async () => {
    delete process.env.APP_URL;
    await importMain();
    electron.state.resolveReady?.();
    await waitRuntimeStarted(3);

    const urls = loadedUrls();
    expect(urls.length).toBeGreaterThanOrEqual(3);
    for (const url of urls)
      expect(url).toMatch(
        /^file:\/\/.*\/(?:tooltip\.html#\/tooltip|armory\.html#\/armory|settings\.html#\/desktop-settings)$/,
      );
    for (const win of electron.FakeBrowserWindow.instances) {
      const webPreferences = win.options.webPreferences as Record<
        string,
        unknown
      >;
      expect(webPreferences.preload).toMatch(
        /[\\/]preload[\\/]electron-preload\.cjs$/,
      );
    }
  });
});
