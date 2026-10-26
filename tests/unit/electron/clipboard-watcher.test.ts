import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CATEGORY_RULE_FIXTURES } from "../../fixtures/category-rules";
import {
  createDefaultDesktopSettings,
  normalizeDesktopSettings,
  type DesktopSurfaceSettings,
  type SharedSettings,
} from "../../../src/shared/desktop-settings";
import { createKeyedFingerprint } from "../../../src-electron/clipboard/clipboard-capture";
import { createWriteSuppression } from "../../../src-electron/clipboard/write-suppression";
import { createClipboardWatcher } from "../../../src-electron/clipboard/clipboard-watcher";

/**
 * The unit under test receives the Electron clipboard as an injected port,
 * so behavior never flows through this mock. It only keeps an incidental
 * `electron` module import resolvable in the plain vitest environment, the
 * same way the runtime composition suite mocks electron.
 */
const electronStubs = vi.hoisted(() => {
  const autoStub = (): any => {
    const cache = new Map<PropertyKey, unknown>();
    const fn: any = vi.fn(() => autoStub());
    return new Proxy(fn, {
      get(_target, prop) {
        if (prop === "then") return undefined;
        if (!cache.has(prop)) cache.set(prop, autoStub());
        return cache.get(prop);
      },
    });
  };
  return {
    module: new Proxy(
      {
        clipboard: {
          readText: () => "",
          readImage: () => ({ isEmpty: () => true, toDataURL: () => "" }),
        },
      },
      {
        get(target, prop) {
          if (prop === "__esModule" || prop === "then") return undefined;
          if (!(prop in target)) (target as any)[prop] = autoStub();
          return (target as any)[prop];
        },
      },
    ),
  };
});
vi.mock("electron", () => electronStubs.module);

/**
 * Task 5 acceptance coverage for the main-process clipboard capture service.
 *
 * AC1: capture is owned by typed Electron services and persists ClipboardItem
 *      records through DesktopHistoryRepository.transact — no Pinia, Vue
 *      composables, or renderer state.
 * AC2: start/stop/pause/resume/status lifecycle; adaptive polling cadence of
 *      250 ms after a change or activation, 750 ms while active, and 2 s after
 *      60 s idle.
 * AC3: pause/resume persist DesktopSurfaceSettings.watcherPaused and prevent
 *      or resume capture without losing lifecycle correctness.
 * AC4: text captures run the shared identifyCategory and preserve type,
 *      language, customCategory, and exclusiveCategory; image captures persist
 *      image data; sourceContext is never fabricated.
 * AC5: repeated clipboard values are not recaptured, including text/image
 *      transitions, and normal repository metadata stays intact.
 * AC6: internal-write suppression matches type plus keyed fingerprint at the
 *      watcher and stays correct after the suppression window expires.
 * AC8: the new modules import without Pinia/renderer state.
 *
 * The watcher is exercised through its public behavior with injected ports
 * (clipboard, repository, settings, suppression, fingerprint) under fake
 * timers; runtime composition and legacy removal are covered in
 * clipboard-runtime-composition.test.ts.
 */

type ImagePort = { isEmpty: () => boolean; toDataURL: () => string };

function createSettingsPort(initial: Partial<DesktopSurfaceSettings> = {}) {
  let current = normalizeDesktopSettings({
    ...createDefaultDesktopSettings(),
    ...initial,
  });
  return {
    get current() {
      return current;
    },
    getDesktopSettings: vi.fn(async () => current),
    updateDesktopSettings: vi.fn(async (patch: Record<string, unknown>) => {
      current = normalizeDesktopSettings({ ...current, ...patch });
      return current;
    }),
  };
}

function buildHarness(initialSettings: Partial<DesktopSurfaceSettings> = {}) {
  let currentText = "";
  let currentImage: ImagePort = { isEmpty: () => true, toDataURL: () => "" };
  let idCounter = 0;
  let activationHandler: (() => void) | undefined;

  const readText = vi.fn(() => currentText);
  const readImage = vi.fn(() => currentImage);
  const transact = vi.fn(async (_commands: any) => ({
    generation: "generation-2",
    revision: 1,
    mutation: { reason: "add" as const, ids: [] as string[], revision: 1 },
    operations: [],
  }));
  const sharedSettings: SharedSettings = {
    historyLimit: 0,
    retentionDays: 30,
    tooltipDensity: "detailed",
    themeName: "midnight",
    categoryRules: [...CATEGORY_RULE_FIXTURES],
    armoryMode: "chronological",
    armoryHistoryLimit: 20,
    armorySize: "standard",
    dateFormat: "relative",
    showAbsoluteDateInDetail: true,
    linkPreviews: false,
    ocrEnabled: true,
    colorCategory: false,
    multiPasteSeparator: "newline",
  };
  const getSharedSettings = vi.fn(async () => sharedSettings);
  const settings = createSettingsPort(initialSettings);
  const suppression = createWriteSuppression();
  const fingerprint = createKeyedFingerprint("watcher-test-key");
  const onActivation = vi.fn((handler: () => void) => {
    activationHandler = handler;
    return () => {
      activationHandler = undefined;
    };
  });

  const buildWatcher = (overrides: Record<string, unknown> = {}) =>
    createClipboardWatcher({
      clipboard: { readText, readImage },
      repository: { transact, getSharedSettings } as any,
      settings: settings as any,
      suppression,
      fingerprint,
      createId: () => `id-${++idCounter}`,
      onActivation,
      ...overrides,
    });

  return {
    get currentText() {
      return currentText;
    },
    set currentText(value: string) {
      currentText = value;
    },
    set currentImage(value: ImagePort) {
      currentImage = value;
    },
    readText,
    readImage,
    transact,
    getSharedSettings,
    settings,
    suppression,
    fingerprint,
    onActivation,
    activation: () => activationHandler,
    buildWatcher,
  };
}

let h: ReturnType<typeof buildHarness>;

beforeEach(() => {
  vi.useFakeTimers();
  h = buildHarness();
});

afterEach(() => {
  vi.useRealTimers();
});

function capturedItem(callIndex = 0): any {
  const [commands] = h.transact.mock.calls[callIndex];
  return commands[0].item;
}

/**
 * Advances (fake time) until the repository saw at least `minCalls` capture
 * transactions, so tests stay independent of the pre-activity cadence.
 */
async function advanceUntilCaptured(
  minCalls = 1,
  maxMs = 3_000,
): Promise<void> {
  for (let waited = 0; waited < maxMs; waited += 10) {
    await vi.advanceTimersByTimeAsync(10);
    if (h.transact.mock.calls.length >= minCalls) return;
  }
}

describe("clipboard capture through the desktop repository (AC1, AC4)", () => {
  it("AC1: persists a captured text change through repository.transact as a desktop add", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "plain note";
    await advanceUntilCaptured();

    expect(h.transact).toHaveBeenCalledTimes(1);
    const [commands] = h.transact.mock.calls[0];
    expect(commands).toHaveLength(1);
    expect(commands[0].type).toBe("add");
    expect(commands[0].item).toMatchObject({
      id: "id-1",
      type: "text",
      content: "plain note",
      isPinned: false,
      source: "desktop",
    });
    expect(typeof commands[0].item.timestamp).toBe("number");
  });

  it("AC4: classifies text with the shared rules and preserves exclusive custom metadata", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "ERROR: boom";
    await advanceUntilCaptured();

    expect(capturedItem()).toMatchObject({
      type: "text",
      content: "ERROR: boom",
      customCategory: "Errors",
      exclusiveCategory: "Errors",
    });
    expect(capturedItem().language).toBeUndefined();
  });

  it("AC4: keeps non-exclusive custom captures eligible for the shared All tab", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "See TKT-12345";
    await advanceUntilCaptured();

    expect(capturedItem()).toMatchObject({
      type: "text",
      content: "See TKT-12345",
      customCategory: "Tickets",
    });
    expect(capturedItem().exclusiveCategory).toBeUndefined();
  });

  it("AC4: preserves the detected code language from the shared classifier", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "const x = 5;\nconsole.log(x);";
    await advanceUntilCaptured();

    expect(capturedItem()).toMatchObject({
      type: "code",
      content: "const x = 5;\nconsole.log(x);",
      language: "javascript",
    });
  });

  it("AC4: captures image clipboard data as an image item without classification", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentImage = {
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,QUJD",
    };
    await advanceUntilCaptured();

    expect(capturedItem()).toMatchObject({
      type: "image",
      content: "data:image/png;base64,QUJD",
    });
    expect(capturedItem().language).toBeUndefined();
    expect(capturedItem().sourceContext).toBeUndefined();
  });

  it("AC4: never fabricates sourceContext for text captures", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "plain note";
    await advanceUntilCaptured();

    expect(capturedItem().sourceContext).toBeUndefined();
  });
});

describe("deduplication (AC5)", () => {
  it("AC5: does not recapture an unchanged clipboard value", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "same value";
    await advanceUntilCaptured();
    expect(h.transact).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.transact).toHaveBeenCalledTimes(1);
  });

  it("AC5: dedupes repeated values across text/image transitions", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "same value";
    await advanceUntilCaptured();
    h.currentImage = {
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,QUJD",
    };
    await advanceUntilCaptured(2);
    expect(h.transact).toHaveBeenCalledTimes(2);

    // Returning to the earlier text value must not create a third record.
    h.currentImage = { isEmpty: () => true, toDataURL: () => "" };
    h.currentText = "same value";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.transact).toHaveBeenCalledTimes(2);

    // Nor must returning to the earlier image value.
    h.currentText = "";
    h.currentImage = {
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,QUJD",
    };
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.transact).toHaveBeenCalledTimes(2);
  });

  it("AC5: seeds the pre-start clipboard without capturing it", async () => {
    h.currentText = "already on the clipboard";
    const watcher = h.buildWatcher();
    watcher.start();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.transact).not.toHaveBeenCalled();

    h.currentText = "next copy";
    await advanceUntilCaptured();
    expect(h.transact).toHaveBeenCalledTimes(1);
    expect(capturedItem().content).toBe("next copy");
  });

  it("AC5: adopts the first successful reads after seed failures without capturing them", async () => {
    h.currentText = "existing text";
    h.currentImage = {
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,ZXhpc3Rpbmc=",
    };
    h.readText.mockImplementationOnce(() => {
      throw new Error("clipboard text unavailable");
    });
    h.readImage.mockImplementationOnce(() => {
      throw new Error("clipboard image unavailable");
    });
    const watcher = h.buildWatcher();

    watcher.start();
    await vi.advanceTimersByTimeAsync(500);

    expect(h.transact).not.toHaveBeenCalled();
  });
});

describe("lifecycle and adaptive cadence (AC2)", () => {
  it("AC2: exposes running status and stops polling after stop", async () => {
    const watcher = h.buildWatcher();
    expect(watcher.getStatus().running).toBe(false);

    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(watcher.getStatus().running).toBe(true);

    const pollsAtStop = h.readText.mock.calls.length;
    watcher.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(watcher.getStatus().running).toBe(false);
    expect(h.readText.mock.calls.length).toBe(pollsAtStop);
  });

  it("AC2: stop invalidates an in-flight poll before its image transaction", async () => {
    let releaseTextCapture!: () => void;
    const textCaptureBlocked = new Promise<void>((resolve) => {
      releaseTextCapture = resolve;
    });
    h.transact.mockImplementationOnce(async () => {
      await textCaptureBlocked;
      return {
        generation: "generation-2",
        revision: 1,
        mutation: { reason: "add" as const, ids: [], revision: 1 },
        operations: [],
      };
    });

    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    h.currentText = "in-flight text";
    h.currentImage = {
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,aW1hZ2U=",
    };

    await vi.advanceTimersByTimeAsync(250);
    expect(h.transact).toHaveBeenCalledTimes(1);
    expect(capturedItem().type).toBe("text");

    watcher.stop();
    releaseTextCapture();
    await vi.advanceTimersByTimeAsync(1);

    expect(h.transact).toHaveBeenCalledTimes(1);
  });

  it("AC2: polls at 250 ms after a change", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "burst";
    await advanceUntilCaptured();
    expect(watcher.getStatus().cadenceMs).toBe(250);

    const pollsAfterCapture = h.readText.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(
      h.readText.mock.calls.length - pollsAfterCapture,
    ).toBeGreaterThanOrEqual(3);
  });

  it("AC2: settles to 750 ms while active after the post-change burst", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "burst";
    await advanceUntilCaptured();
    await vi.advanceTimersByTimeAsync(3_500);

    expect(watcher.getStatus().cadenceMs).toBe(750);
    const pollsMark = h.readText.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    const polls = h.readText.mock.calls.length - pollsMark;
    expect(polls).toBeGreaterThanOrEqual(3);
    expect(polls).toBeLessThanOrEqual(6);
  });

  it("AC2: drops to 2 s after 60 s idle and returns to 250 ms on a change", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(h.transact).not.toHaveBeenCalled();
    expect(watcher.getStatus().cadenceMs).toBe(2_000);

    const pollsMark = h.readText.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.readText.mock.calls.length - pollsMark).toBeLessThanOrEqual(2);

    h.currentText = "wake up";
    await advanceUntilCaptured();
    expect(watcher.getStatus().cadenceMs).toBe(250);
  });

  it("AC2: returns to the 250 ms cadence after activation", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    await vi.advanceTimersByTimeAsync(61_000);
    expect(watcher.getStatus().cadenceMs).toBe(2_000);

    h.activation()?.();
    expect(watcher.getStatus().cadenceMs).toBe(250);

    const pollsMark = h.readText.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.readText.mock.calls.length - pollsMark).toBeGreaterThanOrEqual(3);
  });

  it("AC2: records lastErrorCode on capture failure and lastCaptureAt on success without losing the poll loop", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.transact.mockRejectedValueOnce(new Error("EIO"));
    h.currentText = "will-fail";
    await advanceUntilCaptured();
    expect(h.transact).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10);
    expect(watcher.getStatus().lastErrorCode).toBeTypeOf("string");

    h.currentText = "recovers";
    await vi.advanceTimersByTimeAsync(500);
    expect(h.transact).toHaveBeenCalledTimes(2);
    expect(watcher.getStatus().lastCaptureAt).toBeTypeOf("number");
    expect(capturedItem(1).content).toBe("recovers");
  });

  it("AC2: retries the same clipboard value after a repository failure", async () => {
    h.transact.mockRejectedValueOnce(new Error("EIO"));
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "retry unchanged value";
    await advanceUntilCaptured();
    expect(h.transact).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);

    expect(h.transact).toHaveBeenCalledTimes(2);
    expect(capturedItem(1).content).toBe("retry unchanged value");
    expect(watcher.getStatus().lastCaptureAt).toBeTypeOf("number");
  });
});

describe("pause persistence (AC3)", () => {
  it("AC3: pause persists watcherPaused and prevents capture; resume persists and resumes", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "before-pause";
    await advanceUntilCaptured();
    expect(h.transact).toHaveBeenCalledTimes(1);

    await watcher.pause();
    expect(h.settings.updateDesktopSettings).toHaveBeenCalledWith(
      expect.objectContaining({ watcherPaused: true }),
    );
    expect(h.settings.current.watcherPaused).toBe(true);
    expect(watcher.getStatus().paused).toBe(true);

    h.currentText = "while-paused";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.transact).toHaveBeenCalledTimes(1);

    await watcher.resume();
    expect(h.settings.updateDesktopSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ watcherPaused: false }),
    );
    expect(h.settings.current.watcherPaused).toBe(false);
    expect(watcher.getStatus().paused).toBe(false);

    h.currentText = "after-resume";
    await advanceUntilCaptured(2);
    expect(h.transact).toHaveBeenCalledTimes(2);
    expect(capturedItem(1).content).toBe("after-resume");
  });

  it("AC3: a watcher started with persisted watcherPaused stays paused until resume", async () => {
    h = buildHarness({ watcherPaused: true });
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    expect(watcher.getStatus().paused).toBe(true);

    h.currentText = "persisted-pause";
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.transact).not.toHaveBeenCalled();

    await watcher.resume();
    h.currentText = "resumed-capture";
    await advanceUntilCaptured();
    expect(h.transact).toHaveBeenCalledTimes(1);
  });

  it("AC3: ignores a stale startup pause snapshot after a newer resume notification", async () => {
    let resolveInitialSettings!: (settings: DesktopSurfaceSettings) => void;
    const initialSettings = new Promise<DesktopSurfaceSettings>((resolve) => {
      resolveInitialSettings = resolve;
    });
    let notifyPauseChanged!: (watcherPaused: boolean) => void;
    const resumedSettings = normalizeDesktopSettings({
      ...createDefaultDesktopSettings(),
      watcherPaused: false,
    });
    const stalePausedSettings = normalizeDesktopSettings({
      ...createDefaultDesktopSettings(),
      watcherPaused: true,
    });
    const settings = {
      getDesktopSettings: vi
        .fn()
        .mockImplementationOnce(() => initialSettings)
        .mockResolvedValue(resumedSettings),
      updateDesktopSettings: vi.fn(async () => resumedSettings),
      onWatcherPauseChanged: vi.fn(
        (listener: (watcherPaused: boolean) => void) => {
          notifyPauseChanged = listener;
          return () => undefined;
        },
      ),
    };
    const watcher = h.buildWatcher({ settings });

    watcher.start();
    notifyPauseChanged(false);
    h.currentText = "first copy after resume";
    resolveInitialSettings(stalePausedSettings);
    await vi.advanceTimersByTimeAsync(251);

    expect(watcher.getStatus().paused).toBe(false);
    expect(h.transact).toHaveBeenCalledTimes(1);
    expect(capturedItem().content).toBe("first copy after resume");
  });

  it("AC3: does not start a repository transaction when pause completes during classification", async () => {
    const sharedSettings = await h.getSharedSettings();
    let releaseSettings!: (settings: SharedSettings) => void;
    const pendingSettings = new Promise<SharedSettings>((resolve) => {
      releaseSettings = resolve;
    });
    const watcher = h.buildWatcher({
      repository: {
        getSharedSettings: vi.fn(() => pendingSettings),
        transact: h.transact,
      },
    });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.currentText = "pending classification";
    h.currentImage = {
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,cGF1c2VkLWltYWdl",
    };
    await vi.advanceTimersByTimeAsync(250);
    await watcher.pause();
    releaseSettings(sharedSettings);
    await vi.advanceTimersByTimeAsync(1);

    expect(watcher.getStatus().paused).toBe(true);
    expect(h.transact).not.toHaveBeenCalled();
  });
});

describe("internal-write suppression at the watcher (AC6)", () => {
  it("AC6: does not recapture a suppressed internal write, even after expiry", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.suppression.arm({
      type: "text",
      fingerprint: h.fingerprint("internal"),
      expiresAt: Date.now() + 2_000,
    });

    h.currentText = "internal";
    await vi.advanceTimersByTimeAsync(100);
    expect(h.transact).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_400);
    expect(h.transact).not.toHaveBeenCalled();

    h.currentText = "fresh copy";
    await advanceUntilCaptured();
    expect(h.transact).toHaveBeenCalledTimes(1);
    expect(capturedItem().content).toBe("fresh copy");
  });

  it("AC6: suppression is type-matched so an image change is still captured", async () => {
    const watcher = h.buildWatcher();
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);

    h.suppression.arm({
      type: "text",
      fingerprint: h.fingerprint("internal"),
      expiresAt: Date.now() + 2_000,
    });

    h.currentText = "internal";
    h.currentImage = {
      isEmpty: () => false,
      toDataURL: () => "data:image/png;base64,RE9N",
    };
    await advanceUntilCaptured();

    expect(h.transact).toHaveBeenCalledTimes(1);
    expect(capturedItem()).toMatchObject({
      type: "image",
      content: "data:image/png;base64,RE9N",
    });
  });
});

describe("main-process ownership (AC1, AC8)", () => {
  it("AC8: imports capture services without Pinia or renderer stores", async () => {
    vi.resetModules();
    vi.doMock("pinia", () => {
      throw new Error("PINIA_CANARY");
    });
    vi.doMock("src/stores/clipboard", () => {
      throw new Error("STORE_CANARY");
    });

    await expect(
      import("../../../src-electron/clipboard/clipboard-watcher"),
    ).resolves.toBeDefined();
    await expect(
      import("../../../src-electron/clipboard/write-suppression"),
    ).resolves.toBeDefined();
    await expect(
      import("../../../src-electron/clipboard/clipboard-capture"),
    ).resolves.toBeDefined();
  });
});

describe("desktop source app capture", () => {
  it("attaches source metadata and skips ignored normalized executables", async () => {
    h = buildHarness({ ignoredApps: ["c:/apps/blocked.exe"] });
    let source = { name: "Editor", executable: "C:\\Apps\\Editor.exe", windowTitle: "Private" };
    const watcher = h.buildWatcher({ querySourceApp: async () => source });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    h.currentText = "first capture";
    await advanceUntilCaptured();
    expect(capturedItem().sourceApp).toEqual(source);
    expect(watcher.getStatus().sourceAppLookups).toEqual({ ok: 1, timeout: 0, failed: 0, "no-owner": 0 });
    source = { name: "Blocked", executable: "C:\\Apps\\BLOCKED.EXE", windowTitle: "Never logged" };
    h.currentText = "ignored capture";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.transact).toHaveBeenCalledTimes(1);
    watcher.stop();
  });

  it("captures without metadata after a stalled or failed lookup", async () => {
    let fails = false;
    const watcher = h.buildWatcher({ querySourceApp: () => {
      if (fails) return Promise.reject(new Error("lookup unavailable"));
      return Promise.withResolvers().promise;
    } });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    h.currentText = "timeout capture";
    await advanceUntilCaptured();
    expect(capturedItem().sourceApp).toBeUndefined();
    fails = true;
    h.currentText = "failure capture";
    await advanceUntilCaptured(2);
    expect(capturedItem(1).sourceApp).toBeUndefined();
    expect(watcher.getStatus().sourceAppLookups).toEqual({ ok: 0, timeout: 1, failed: 1, "no-owner": 0 });
    watcher.stop();
  });

  it("captures an allowed copy of the same value after an ignored native revision", async () => {
    h = buildHarness({ ignoredApps: ["c:/blocked.exe"] });
    let sequence = 1;
    let source = { name: "Blocked", executable: "C:\\blocked.exe" };
    const nativeReader = {
      readSnapshot: async () => ({ sequence, source, paths: [] }),
      getSequence: async () => sequence,
      dispose: vi.fn(),
    };
    const watcher = h.buildWatcher({ nativeReader });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    h.currentText = "same private value";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.transact).not.toHaveBeenCalled();
    source = { name: "Allowed", executable: "C:\\allowed.exe" };
    sequence += 1;
    await advanceUntilCaptured();
    expect(capturedItem().sourceApp).toEqual(source);
    watcher.stop();
    expect(nativeReader.dispose).toHaveBeenCalled();
  });

  it("discards content when the native revision changed before content validation", async () => {
    let mismatch = true;
    const nativeReader = {
      readSnapshot: async () => ({ sequence: 1, source: { name: "Editor", executable: "C:\\editor.exe" }, paths: [] }),
      getSequence: async () => mismatch ? 2 : 1,
      dispose: vi.fn(),
    };
    const watcher = h.buildWatcher({ nativeReader });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    h.currentText = "racing clipboard";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.transact).not.toHaveBeenCalled();
    mismatch = false;
    await advanceUntilCaptured();
    expect(capturedItem().content).toBe("racing clipboard");
    watcher.stop();
  });
  it("keeps metadata bound to sampled content when the clipboard changes during later persistence work", async () => {
    let sequence = 1;
    let snapshotReads = 0;
    const nativeReader = {
      readSnapshot: async () => {
        snapshotReads += 1;
        if (snapshotReads === 1) return { sequence: 0, source: null, paths: [] };
        if (snapshotReads === 2) return { sequence, source: { name: "Editor", executable: "C:\\editor.exe" }, paths: [] };
        return "stale" as const;
      },
      getSequence: async () => sequence,
      dispose: vi.fn(),
    };
    const watcher = h.buildWatcher({ nativeReader });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    h.currentText = "bound clipboard";
    const shared = await h.getSharedSettings();
    h.getSharedSettings.mockImplementationOnce(async () => {
      sequence = 2;
      return shared;
    });
    await advanceUntilCaptured();
    expect(capturedItem()).toMatchObject({
      content: "bound clipboard",
      sourceApp: { name: "Editor", executable: "C:\\editor.exe" },
    });
    watcher.stop();
  });

  it("does not capture an explicitly stale native snapshot without attribution", async () => {
    const nativeReader = { readSnapshot: async () => "stale" as const, getSequence: vi.fn(), dispose: vi.fn() };
    const watcher = h.buildWatcher({ nativeReader });
    watcher.start();
    await vi.advanceTimersByTimeAsync(1);
    h.currentText = "must retry attribution";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.transact).not.toHaveBeenCalled();
    watcher.stop();
  });

  it("captures the first multi-file copy made before the initial native poll", async () => {
    let paths: string[] = [];
    const nativeReader = { readSnapshot: async () => ({ sequence: 2, source: null, paths }), getSequence: async () => 2, dispose: vi.fn() };
    const watcher = h.buildWatcher({ nativeReader, fileCapture: {
      stat: async () => ({ size: 10, mtimeMs: 2, isFile: () => true }),
      readFile: async () => Buffer.from("preview"),
    } });
    watcher.start();
    paths = ["C:\\日本語\\ a.txt", "C:\\second.txt"];
    await advanceUntilCaptured();
    expect(capturedItem()).toMatchObject({ type: "file", content: paths.join("\n") });
    expect(capturedItem().files.map((file: { path: string }) => file.path)).toEqual(paths);
    watcher.stop();
  });

  it("warms the native reader before taking the startup baseline", async () => {
    const preparation: string[] = [];
    let sequence = 1;
    const nativeReader = {
      warm: async () => { preparation.push("warm"); },
      readSnapshot: async () => {
        preparation.push("snapshot");
        return { sequence, source: null, paths: [] };
      },
      getSequence: async () => sequence,
      dispose: vi.fn(),
    };
    const watcher = h.buildWatcher({ nativeReader });
    await watcher.prepare();
    expect(preparation).toEqual(["warm", "snapshot"]);
    watcher.stop();
  });

  it("seeds native startup/resume file lists while retaining later revisions", async () => {
    let sequence = 1;
    let paths = ["C:\\initial.txt", "C:\\initial2.txt"];
    const nativeReader = { warm: async () => undefined, readSnapshot: async () => ({ sequence, source: null, paths }), getSequence: async () => sequence, dispose: vi.fn() };
    const watcher = h.buildWatcher({ nativeReader, fileCapture: {
      stat: async () => ({ size: 10, mtimeMs: 2, isFile: () => true }),
      readFile: async () => Buffer.from("preview"),
    } });
    await watcher.prepare();
    watcher.start();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.transact).not.toHaveBeenCalled();
    await watcher.pause();
    paths = ["C:\\paused.txt", "C:\\paused2.txt"];
    sequence += 1;
    await watcher.resume();
    paths = ["C:\\after-resume.txt"];
    sequence += 1;
    await advanceUntilCaptured();
    expect(capturedItem().files.map((file: { path: string }) => file.path)).toEqual(paths);
    watcher.stop();
  });
});
