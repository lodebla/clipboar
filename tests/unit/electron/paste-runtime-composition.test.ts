import { describe, expect, it, vi } from "vitest";
import type {
  PasteExecuteRequest,
  PasteResult,
  PasteTargetLease,
} from "../../../src/shared/paste-contracts";
import type { HistoryPayload } from "../../../src/shared/history-repository";
import type { ClipboardType } from "../../../src/shared/types";
import {
  createAppRuntime,
  type AppRuntime,
  type AppRuntimeOverrides,
  type RuntimeComponent,
} from "../../../src-electron/runtime/app-runtime";
import type {
  WriteSuppression,
  WriteSuppressionEntry,
} from "../../../src-electron/clipboard/write-suppression";

const electron = vi.hoisted(() => {
  const state = {
    clipboardText: "runtime-clipboard-before-paste",
    ipcHandlers: new Map<
      string,
      (event: unknown, payload: unknown) => Promise<unknown>
    >(),
    shortcutHandlers: new Map<string, () => void | Promise<void>>(),
  };

  type AutoStub = ((...args: unknown[]) => unknown) &
    Record<PropertyKey, unknown>;

  function autoStub(): AutoStub {
    const cache = new Map<PropertyKey, unknown>();
    const fn = vi.fn(() => autoStub()) as unknown as AutoStub;
    return new Proxy(fn, {
      get(_target, property) {
        if (property === "then") return undefined;
        if (!cache.has(property)) cache.set(property, autoStub());
        return cache.get(property);
      },
    });
  }

  class FakeBrowserWindow {
    static instances: FakeBrowserWindow[] = [];
    readonly loadURL = vi.fn();
    readonly focus = vi.fn();
    visible = false;
    readonly show = vi.fn(() => {
      this.visible = true;
    });
    readonly hide = vi.fn(() => {
      this.visible = false;
    });
    readonly isVisible = vi.fn(() => this.visible);
    readonly isFocused = vi.fn(() => this.visible);
    readonly setBounds = vi.fn();
    readonly setOpacity = vi.fn();
    readonly getBounds = vi.fn(() => ({ x: 0, y: 0, width: 720, height: 560 }));
    readonly minimize = vi.fn();
    readonly restore = vi.fn();
    readonly destroy = vi.fn();
    readonly isDestroyed = vi.fn(() => false);
    readonly isMinimized = vi.fn(() => false);
    readonly on = vi.fn();
    readonly once = vi.fn();
    private readonly cache = new Map<PropertyKey, unknown>();

    constructor(_options: Record<string, unknown>) {
      FakeBrowserWindow.instances.push(this);
    }

    get webContents(): Record<string, unknown> {
      if (!this.cache.has("webContents")) {
        this.cache.set(
          "webContents",
          new Proxy(
            { openDevTools: vi.fn(), closeDevTools: vi.fn(), on: vi.fn(), getURL: () => String(this.loadURL.mock.calls[0]?.[0] ?? "") },
            {
              get(target, property) {
                if (property === "then") return undefined;
                if (!(property in target)) {
                  (target as Record<PropertyKey, unknown>)[property] = vi.fn();
                }
                return (target as Record<PropertyKey, unknown>)[property];
              },
            },
          ),
        );
      }
      return this.cache.get("webContents") as Record<string, unknown>;
    }
  }

  const browserWindow = new Proxy(FakeBrowserWindow, {
    get(target, property) {
      if (property in target) {
        return (target as unknown as Record<PropertyKey, unknown>)[property];
      }
      return autoStub();
    },
  });

  const explicit: Record<string, unknown> = {
    app: new Proxy(
      {
        getPath: vi.fn(() => "/tmp/task6-paste-runtime"),
        isPackaged: false,
        on: vi.fn(),
        off: vi.fn(),
      },
      {
        get(target, property) {
          if (property === "then") return undefined;
          if (!(property in target)) {
            (target as Record<PropertyKey, unknown>)[property] = vi.fn();
          }
          return (target as Record<PropertyKey, unknown>)[property];
        },
      },
    ),
    BrowserWindow: browserWindow,
    clipboard: {
      readText: vi.fn(() => state.clipboardText),
      writeText: vi.fn((value: string) => {
        state.clipboardText = value;
      }),
      readImage: vi.fn(() => ({
        isEmpty: () => true,
        toDataURL: () => "",
      })),
      writeImage: vi.fn(),
    },
    globalShortcut: {
      register: vi.fn(
        (accelerator: string, handler: () => void | Promise<void>) => {
          state.shortcutHandlers.set(accelerator, handler);
          return true;
        },
      ),
      unregister: vi.fn((accelerator: string) => state.shortcutHandlers.delete(accelerator)),
      unregisterAll: vi.fn(() => state.shortcutHandlers.clear()),
    },
    ipcMain: {
      handle: vi.fn(
        (
          channel: string,
          handler: (event: unknown, payload: unknown) => Promise<unknown>,
        ) => {
          state.ipcHandlers.set(channel, handler);
        },
      ),
      removeHandler: vi.fn((channel: string) => {
        state.ipcHandlers.delete(channel);
      }),
      on: vi.fn(),
    },
    Menu: {
      buildFromTemplate: vi.fn(() => ({})),
      setApplicationMenu: vi.fn(),
    },
    nativeImage: {
      createEmpty: vi.fn(() => autoStub()),
      createFromDataURL: vi.fn(() => autoStub()),
      createFromPath: vi.fn(() => autoStub()),
    },
    nativeTheme: { shouldUseDarkColors: false, on: vi.fn() },
    screen: {
      getAllDisplays: vi.fn(() => [
        { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
      ]),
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
      screenToDipRect: vi.fn((_display: unknown, rect: unknown) => rect),
      on: vi.fn(),
    },
    Tray: vi.fn(() => autoStub()),
  };

  return {
    state,
    FakeBrowserWindow,
    module: new Proxy(explicit, {
      get(target, property) {
        if (property === "__esModule" || property === "then") return undefined;
        if (!(property in target)) {
          target[property as string] = autoStub();
        }
        return target[property as string];
      },
    }),
  };
});

vi.mock("electron", () => electron.module);

const MODULE_SPECIFIER =
  "../../../src-electron/paste/paste-runtime-composition";
const MODULE_PATHNAME = "/src-electron/paste/paste-runtime-composition";
const RED_TOKEN = "TASK6_RED_AC13";

type OverlaySource = "tooltip" | "quick-armory";

interface PasteTargetAdapter {
  capture(): Promise<PasteTargetLease | null>;
  isValid(lease: PasteTargetLease): Promise<boolean>;
  reactivate(lease: PasteTargetLease): Promise<boolean>;
  injectPaste(
    lease: PasteTargetLease,
  ): Promise<"confirmed" | "unverified" | "failed">;
}

interface ClipboardPort {
  writeText(value: string): void | Promise<void>;
  writeImage(value: unknown): void | Promise<void>;
  readText(): string;
  readImage(): unknown;
}

interface OverlayPort {
  showTooltip(): void | Promise<void>;
  showArmory(): void | Promise<void>;
  hideTooltip(): void | Promise<void>;
  hideArmory(): void | Promise<void>;
}

interface RuntimeWatcher {
  start(): void;
  stop(): void;
}

interface ObservedWatcher extends RuntimeWatcher {
  shouldSuppressClipboard(type: ClipboardType, value: string): boolean;
}

interface PasteRuntimeComposition {
  pasteController: {
    paste(request: PasteExecuteRequest): Promise<PasteResult>;
  };
  suppression: WriteSuppression;
  coordinator: {
    openTooltip(): Promise<void>;
    openArmory(): Promise<void>;
    leaseFor(source: OverlaySource): PasteTargetLease | null;
    hideFor(source: OverlaySource): Promise<void>;
  };
  watcher?: RuntimeWatcher;
}

type Fingerprint = (value: string) => string;

type CreatePasteRuntimeComposition = (deps: {
  adapter: PasteTargetAdapter;
  clipboard: ClipboardPort;
  suppression?: WriteSuppression;
  fingerprint: Fingerprint;
  overlays: OverlayPort;
  settings: {
    getDesktopSettings(): Promise<{
      pasteDelayMs: number;
      armoryRetainConfirmedItemInClipboard: boolean;
    }>;
  };
  resolvePayload(itemId: string): Promise<HistoryPayload | null>;
  createWatcher?: (deps: {
    suppression: WriteSuppression;
    fingerprint: Fingerprint;
  }) => RuntimeWatcher;
}) => PasteRuntimeComposition | Promise<PasteRuntimeComposition>;

interface AppRuntimePastePorts {
  adapter: PasteTargetAdapter;
  suppression: WriteSuppression;
  fingerprint: Fingerprint;
  createWatcher(deps: {
    suppression: WriteSuppression;
    fingerprint: Fingerprint;
  }): RuntimeWatcher;
}

type CreateAppRuntimeWithPastePorts = (
  overrides?: AppRuntimeOverrides & {
    pasteRuntime?: AppRuntimePastePorts;
  },
) => AppRuntime;

async function loadFactory(): Promise<unknown> {
  // This test intentionally loads a not-yet-created Task 6 boundary at runtime
  // so the frozen RED is an assertion rather than a transform-time import error.
  try {
    const module = (await import(/* @vite-ignore */ MODULE_SPECIFIER)) as {
      createPasteRuntimeComposition?: unknown;
    };
    return module.createPasteRuntimeComposition;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isExactResolutionFailure =
      (message.includes(MODULE_SPECIFIER) ||
        message.includes(MODULE_PATHNAME)) &&
      [
        "Cannot find module",
        "Failed to load url",
        "Failed to resolve import",
        "ERR_MODULE_NOT_FOUND",
        "Does the file exist",
      ].some((fragment) => message.includes(fragment));

    if (!isExactResolutionFailure) throw error;
    return undefined;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.resolve();
  }
}

function inertComponent(): RuntimeComponent {
  return {
    start() {},
    stop() {},
  };
}

function createObservedSuppression(now: () => number): {
  suppression: WriteSuppression;
  armed: WriteSuppressionEntry[];
} {
  const armed: WriteSuppressionEntry[] = [];
  const entries = new Map<string, number>();
  const keyOf = (type: WriteSuppressionEntry["type"], fingerprint: string) =>
    `${type}\u0000${fingerprint}`;

  return {
    armed,
    suppression: {
      arm(entry): void {
        armed.push({ ...entry });
        entries.set(keyOf(entry.type, entry.fingerprint), entry.expiresAt);
      },
      shouldSuppress(type, fingerprint): boolean {
        const key = keyOf(type, fingerprint);
        const expiresAt = entries.get(key);
        if (expiresAt === undefined) return false;
        entries.delete(key);
        return now() < expiresAt;
      },
    },
  };
}

describe("paste runtime composition", () => {
  it("[AC2][AC3][AC13] composes capture, source-routed paste, app-runtime shortcuts, and one watcher-visible suppression registry", async () => {
    const candidate = await loadFactory();
    expect(
      candidate,
      `${RED_TOKEN} createPasteRuntimeComposition must exist before AC13 can run`,
    ).toBeTypeOf("function");
    const createPasteRuntimeComposition =
      candidate as CreatePasteRuntimeComposition;

    const timeline: string[] = [];
    const clipboardWrites: string[] = [];
    const validatedLeases: PasteTargetLease[] = [];
    const reactivatedLeases: PasteTargetLease[] = [];
    const injectedLeases: PasteTargetLease[] = [];
    const observedSuppression = createObservedSuppression(() => 0);
    let watcherSuppression: WriteSuppression | undefined;
    let watcherConsumer: ObservedWatcher | undefined;
    let clipboardText = "clipboard-before-paste";
    const fingerprint = vi.fn(
      (value: string): string => `task6-digest-${value.length}`,
    );

    const capturedLease: PasteTargetLease = {
      id: "capture-from-injected-adapter",
      generation: 7,
      capturedAt: 12_345,
      platform: "win32",
      windowId: "0x0000CAFE",
      processId: 4242,
      executableName: "editor.exe",
      displayId: "display-2",
      adapter: "window-keystroke",
      caretBounds: { x: 20, y: 40, width: 2, height: 18 },
    };
    const armoryCapturedLease: PasteTargetLease = {
      ...capturedLease,
      id: "capture-for-quick-armory",
      generation: 8,
      capturedAt: 12_346,
      windowId: "0x0000BEEF",
      processId: 5252,
      executableName: "armory-editor.exe",
      displayId: "display-3",
    };
    const captureResults = [capturedLease, armoryCapturedLease];

    const adapter: PasteTargetAdapter = {
      async capture() {
        timeline.push("adapter.capture");
        const captured = captureResults.shift();
        if (!captured) throw new Error("Unexpected capture without a fixture");
        return captured;
      },
      async isValid(lease) {
        validatedLeases.push(lease);
        return true;
      },
      async reactivate(lease) {
        reactivatedLeases.push(lease);
        return true;
      },
      async injectPaste(lease) {
        injectedLeases.push(lease);
        return "unverified";
      },
    };

    const runtime = await createPasteRuntimeComposition({
      adapter,
      clipboard: {
        writeText(value) {
          clipboardText = value;
          clipboardWrites.push(value);
        },
        writeImage() {
          throw new Error("the text AC13 fixture must not use the image path");
        },
        readText() {
          return clipboardText;
        },
        readImage() {
          return null;
        },
      },
      suppression: observedSuppression.suppression,
      fingerprint,
      overlays: {
        showTooltip() {
          timeline.push("overlays.showTooltip");
        },
        showArmory() {
          timeline.push("overlays.showArmory");
        },
        hideTooltip() {
          timeline.push("overlays.hideTooltip");
        },
        hideArmory() {
          timeline.push("overlays.hideArmory");
        },
      },
      settings: {
        async getDesktopSettings() {
          return {
            pasteDelayMs: 0,
            armoryRetainConfirmedItemInClipboard: true,
          };
        },
      },
      async resolvePayload(itemId) {
        return {
          id: itemId,
          type: "text",
          content: "payload staged through the composed service",
        };
      },
      createWatcher({ suppression, fingerprint: watcherFingerprint }) {
        watcherSuppression = suppression;
        watcherConsumer = {
          start() {},
          stop() {},
          shouldSuppressClipboard(type, value) {
            return suppression.shouldSuppress(type, watcherFingerprint(value));
          },
        };
        return watcherConsumer;
      },
    });

    expect(runtime.suppression).toBe(observedSuppression.suppression);
    expect(watcherSuppression).toBe(runtime.suppression);
    expect(watcherConsumer).toBeDefined();

    await runtime.coordinator.openTooltip();
    expect(timeline.slice(0, 2)).toEqual([
      "adapter.capture",
      "overlays.showTooltip",
    ]);

    await runtime.coordinator.openArmory();
    expect(runtime.coordinator.leaseFor("quick-armory")).toBe(
      armoryCapturedLease,
    );
    expect(runtime.coordinator.leaseFor("tooltip")).toBe(capturedLease);

    const routedLease = runtime.coordinator.leaseFor("tooltip");
    expect(routedLease).toMatchObject({
      platform: "win32",
      windowId: capturedLease.windowId,
      processId: capturedLease.processId,
      executableName: capturedLease.executableName,
      displayId: capturedLease.displayId,
      adapter: capturedLease.adapter,
      caretBounds: capturedLease.caretBounds,
    });
    if (routedLease === null) return;

    // The renderer can only name an item: lease and content come from main.
    const result = await runtime.pasteController.paste({
      itemId: "payload-1",
      source: "tooltip",
    });

    expect(clipboardWrites).toEqual([
      "payload staged through the composed service",
    ]);
    expect(validatedLeases).toEqual([routedLease]);
    expect(reactivatedLeases).toEqual([routedLease]);
    expect(injectedLeases).toEqual([routedLease]);
    expect(result).toMatchObject({
      status: "injected-unverified",
      copied: true,
      injected: true,
      adapter: "window-keystroke",
    });

    expect(observedSuppression.armed).toHaveLength(1);
    const [stagedWrite] = observedSuppression.armed;
    expect(stagedWrite).toBeDefined();
    if (stagedWrite === undefined) return;

    if (watcherConsumer === undefined) return;
    expect(fingerprint).toHaveBeenCalledWith(clipboardText);
    expect(stagedWrite.fingerprint).toBe(fingerprint(clipboardText));
    expect(
      watcherConsumer.shouldSuppressClipboard(stagedWrite.type, clipboardText),
    ).toBe(true);
    expect(
      watcherConsumer.shouldSuppressClipboard(stagedWrite.type, clipboardText),
    ).toBe(false);

    electron.state.clipboardText = "runtime-clipboard-before-paste";
    electron.state.ipcHandlers.clear();
    electron.state.shortcutHandlers.clear();
    electron.FakeBrowserWindow.instances.length = 0;
    process.env.APP_URL = "file:///opt/clipboard-manager/index.html";
    process.env.QUASAR_ELECTRON_PRELOAD_FOLDER = "preload";
    process.env.QUASAR_ELECTRON_PRELOAD_EXTENSION = ".cjs";
    delete process.env.DEBUGGING;

    const runtimeTooltipLease: PasteTargetLease = {
      ...capturedLease,
      id: "app-runtime-tooltip",
      generation: 17,
      capturedAt: 22_001,
      windowId: "0x0000AAA1",
      processId: 7001,
      displayId: "display-runtime-tooltip",
    };
    const runtimeArmoryLease: PasteTargetLease = {
      ...capturedLease,
      id: "app-runtime-armory",
      generation: 18,
      capturedAt: 22_002,
      windowId: "0x0000AAA2",
      processId: 7002,
      displayId: "display-runtime-armory",
    };
    const runtimeTooltipCapture = deferred<PasteTargetLease | null>();
    const runtimeArmoryCapture = deferred<PasteTargetLease | null>();
    const runtimeCaptureQueue = [runtimeTooltipCapture, runtimeArmoryCapture];
    const runtimeCaptureShowOrder: string[] = [];
    const runtimeValidatedLeases: PasteTargetLease[] = [];
    const runtimeReactivatedLeases: PasteTargetLease[] = [];
    const runtimeInjectedLeases: PasteTargetLease[] = [];
    const runtimeAdapter: PasteTargetAdapter = {
      capture: vi.fn(() => {
        runtimeCaptureShowOrder.push("adapter.capture");
        const pending = runtimeCaptureQueue.shift();
        if (!pending) {
          throw new Error("Unexpected app-runtime capture without a fixture");
        }
        return pending.promise;
      }),
      async isValid(lease) {
        runtimeValidatedLeases.push(lease);
        return true;
      },
      async reactivate(lease) {
        runtimeReactivatedLeases.push(lease);
        return true;
      },
      async injectPaste(lease) {
        runtimeInjectedLeases.push(lease);
        return "unverified";
      },
    };
    const runtimeSuppression = createObservedSuppression(() => 0);
    const runtimeFingerprint = vi.fn(
      (value: string): string => `runtime-digest-${value.length}`,
    );
    let watcherPorts:
      | {
          suppression: WriteSuppression;
          fingerprint: Fingerprint;
        }
      | undefined;
    const runtimeWatcher: RuntimeWatcher = {
      start: vi.fn(),
      stop: vi.fn(),
    };
    const runtimePayload = "payload through app-runtime default paste";
    const repository = {
      open: vi.fn(async () => ({
        generation: "task6-runtime",
        revision: 0,
        revisionVector: {},
      })),
      close: vi.fn(async () => undefined),
      getPayload: vi.fn(async (id: string): Promise<HistoryPayload | null> =>
        id === "runtime-payload"
          ? { id, type: "text", content: runtimePayload }
          : null,
      ),
    };

    const createAppRuntimeWithPastePorts =
      createAppRuntime as unknown as CreateAppRuntimeWithPastePorts;
    const appRuntime = createAppRuntimeWithPastePorts({
      repository: () => repository as never,
      queryMutation: inertComponent,
      tray: inertComponent,
      sync: inertComponent,
      pasteRuntime: {
        adapter: runtimeAdapter,
        suppression: runtimeSuppression.suppression,
        fingerprint: runtimeFingerprint,
        createWatcher(deps) {
          watcherPorts = deps;
          return runtimeWatcher;
        },
      },
    });

    try {
      await appRuntime.start();

      expect(watcherPorts).toBeDefined();
      if (!watcherPorts) return;
      expect(watcherPorts.suppression).toBe(runtimeSuppression.suppression);
      expect(watcherPorts.fingerprint).toBe(runtimeFingerprint);
      expect(runtimeWatcher.start).toHaveBeenCalledTimes(1);

      const tooltipWindow = electron.FakeBrowserWindow.instances.find(
        (window) =>
          window.loadURL.mock.calls[0]?.[0] ===
          "file:///opt/clipboard-manager/index.html#/tooltip",
      );
      const armoryWindow = electron.FakeBrowserWindow.instances.find(
        (window) =>
          window.loadURL.mock.calls[0]?.[0] ===
          "file:///opt/clipboard-manager/index.html#/armory",
      );
      expect(tooltipWindow).toBeDefined();
      expect(armoryWindow).toBeDefined();
      if (!tooltipWindow || !armoryWindow) return;
      tooltipWindow.show.mockImplementation(() => {
        runtimeCaptureShowOrder.push("overlays.showTooltip");
      });
      armoryWindow.show.mockImplementation(() => {
        runtimeCaptureShowOrder.push("overlays.showArmory");
      });

      const tooltipShortcut = electron.state.shortcutHandlers.get(
        "CommandOrControl+Shift+V",
      );
      const armoryShortcut = electron.state.shortcutHandlers.get(
        "CommandOrControl+Shift+K",
      );
      expect(tooltipShortcut).toBeTypeOf("function");
      expect(armoryShortcut).toBeTypeOf("function");
      if (!tooltipShortcut || !armoryShortcut) return;

      const openingTooltip = tooltipShortcut();
      await flushMicrotasks();
      expect(runtimeAdapter.capture).toHaveBeenCalledTimes(1);
      expect(tooltipWindow.show).not.toHaveBeenCalled();
      runtimeTooltipCapture.resolve(runtimeTooltipLease);
      await Promise.resolve(openingTooltip);
      await flushMicrotasks();
      expect(tooltipWindow.show).toHaveBeenCalledTimes(1);

      const openingArmory = armoryShortcut();
      await flushMicrotasks();
      expect(runtimeAdapter.capture).toHaveBeenCalledTimes(2);
      expect(armoryWindow.show).not.toHaveBeenCalled();
      runtimeArmoryCapture.resolve(runtimeArmoryLease);
      await Promise.resolve(openingArmory);
      await flushMicrotasks();
      expect(armoryWindow.show).toHaveBeenCalledTimes(1);
      expect(runtimeCaptureShowOrder).toEqual([
        "adapter.capture",
        "overlays.showTooltip",
        "adapter.capture",
        "overlays.showArmory",
      ]);

      const pasteHandler = electron.state.ipcHandlers.get("paste:execute");
      expect(pasteHandler).toBeTypeOf("function");
      if (!pasteHandler) return;
      const runtimeResult = await pasteHandler({ sender: tooltipWindow.webContents }, {
        itemId: "runtime-payload",
        source: "tooltip",
      } satisfies PasteExecuteRequest);

      expect(electron.state.clipboardText).toBe(runtimePayload);
      expect(runtimeValidatedLeases).toEqual([runtimeTooltipLease]);
      expect(runtimeReactivatedLeases).toEqual([runtimeTooltipLease]);
      expect(runtimeInjectedLeases).toEqual([runtimeTooltipLease]);
      expect(runtimeResult).toMatchObject({
        status: "injected-unverified",
        copied: true,
        injected: true,
        adapter: runtimeTooltipLease.adapter,
      });

      expect(runtimeSuppression.armed).toHaveLength(1);
      expect(runtimeFingerprint).toHaveBeenCalledWith(runtimePayload);
      const clipboardValueObservedByWatcher = electron.state.clipboardText;
      const watcherComputedFingerprint = watcherPorts.fingerprint(
        clipboardValueObservedByWatcher,
      );
      expect(watcherComputedFingerprint).toBe(
        runtimeFingerprint(runtimePayload),
      );
      expect(
        watcherPorts.suppression.shouldSuppress(
          "text",
          watcherComputedFingerprint,
        ),
      ).toBe(true);
      expect(
        watcherPorts.suppression.shouldSuppress(
          "text",
          watcherPorts.fingerprint(clipboardValueObservedByWatcher),
        ),
      ).toBe(false);
    } finally {
      await appRuntime.stop();
    }
  });
});
