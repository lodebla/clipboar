import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTauriDesktopBridge, type TauriDesktopBridge } from "../../../src/desktop-bridge/tauri";
import { IpcPayloadError } from "../../../src/desktop-bridge/validation";
import { EVENT_BINDINGS } from "./fixtures";

/**
 * `listen` is mocked with registrations the test settles by hand, which makes
 * the race between a disposer and the asynchronous registration observable.
 */

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

type Subscribe = (listener: unknown) => () => void;
type Unlisten = () => unknown;

interface Registration {
  event: string;
  handler: (message: { event: string; id: number; payload: unknown }) => void;
  resolve(unlisten: Unlisten): void;
  reject(reason: unknown): void;
}

let registrations: Registration[];
let bridge: TauriDesktopBridge;
let on: Record<string, Subscribe>;

/** Runs the promise reactions queued so far; the bridge chains at most two. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 4; tick += 1) await Promise.resolve();
}

function deliver(registration: Registration, payload: unknown): void {
  registration.handler({ event: registration.event, id: 1, payload });
}

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.listen.mockReset();
  registrations = [];
  tauri.listen.mockImplementation((event: string, handler: Registration["handler"]) => {
    const { promise, resolve, reject } = Promise.withResolvers<Unlisten>();
    registrations.push({ event, handler, resolve, reject });
    return promise;
  });
  bridge = createTauriDesktopBridge({ imageDragSupported: false });
  on = bridge.api as unknown as Record<string, Subscribe>;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(EVENT_BINDINGS)("%s", (method, event, validPayload) => {
  it("listens on its fixed event and delivers validated payloads", async () => {
    const listener = vi.fn();

    const dispose = on[method](listener);

    expect(dispose).toBeTypeOf("function");
    expect(tauri.listen).toHaveBeenCalledTimes(1);
    expect(tauri.listen.mock.calls[0]).toHaveLength(2);
    expect(tauri.listen.mock.calls[0][0]).toBe(event);
    expect(tauri.listen.mock.calls[0][1]).toBeTypeOf("function");
    expect(tauri.invoke).not.toHaveBeenCalled();

    registrations[0].resolve(vi.fn());
    await settle();
    deliver(registrations[0], JSON.stringify(validPayload));

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(validPayload);
  });

  it("drops payloads that are not valid JSON text of its shape", async () => {
    const listener = vi.fn();
    on[method](listener);
    registrations[0].resolve(vi.fn());
    await settle();

    for (const malformed of [
      undefined,
      null,
      42,
      validPayload, // an object: the backend only ever sends JSON text
      "",
      "history-invalidated",
      "{not json",
      "null",
      "{}",
      "[]",
      JSON.stringify("string"),
      JSON.stringify({ type: "unknown-invalidation" }),
      JSON.stringify({ ...(validPayload as object), extra: true }),
    ]) {
      deliver(registrations[0], malformed);
    }

    expect(listener).not.toHaveBeenCalled();
  });
});

describe("event payload shapes", () => {
  it.each([
    ["onHistoryInvalidated", { type: "history-invalidated", revision: "3" }],
    ["onHistoryInvalidated", { type: "history-invalidated" }],
    ["onQuickArmoryInvalidated", { type: "quick-armory-invalidated", revision: 1 }],
    ["onSettingsInvalidated", { type: "settings-invalidated", namespace: "other" }],
    ["onLockStateChanged", { type: "lock-state-changed", locked: "yes" }],
    ["onSyncStatusChanged", { type: "sync-status-changed", status: "bogus" }],
    [
      "onOverlayStateChanged",
      { type: "overlay-state-changed", state: { surface: "settings", visible: true, target: null, pasteWarmup: null } },
    ],
    ["onPairingChanged", { type: "pairing-changed", pairingId: "browser_123" }],
  ])("drops a %s payload with a wrong field: %j", async (method, payload) => {
    const listener = vi.fn();
    on[method](listener);
    registrations[0].resolve(vi.fn());
    await settle();

    deliver(registrations[0], JSON.stringify(payload));

    expect(listener).not.toHaveBeenCalled();
  });

  it("restores lone surrogates from the JSON text of a payload", async () => {
    const listener = vi.fn();
    on.onOverlayStateChanged(listener);
    registrations[0].resolve(vi.fn());
    await settle();

    deliver(
      registrations[0],
      '{"type":"overlay-state-changed","state":{"surface":"tooltip","visible":true,' +
        '"target":{"label":"notepad\\ud800.exe","adapter":"window-keystroke","capturedAt":5},"pasteWarmup":null}}',
    );

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0][0].state.target.label).toBe("notepad\ud800.exe");
  });
});

describe("subscription lifecycle", () => {
  it("unlistens exactly once and stops delivering after disposal", async () => {
    const listener = vi.fn();
    const unlisten = vi.fn();
    const dispose = on.onHistoryInvalidated(listener);
    registrations[0].resolve(unlisten);
    await settle();

    dispose();
    dispose();
    deliver(registrations[0], JSON.stringify({ type: "history-invalidated", revision: 1 }));

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
  });

  it("unlistens as soon as the registration lands when disposed before it", async () => {
    const listener = vi.fn();
    const unlisten = vi.fn();
    const dispose = on.onHistoryInvalidated(listener);

    dispose();
    deliver(registrations[0], JSON.stringify({ type: "history-invalidated", revision: 1 }));
    expect(unlisten).not.toHaveBeenCalled();

    registrations[0].resolve(unlisten);
    await settle();

    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
    dispose();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("keeps independent subscriptions independent", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const unlistenFirst = vi.fn();
    const unlistenSecond = vi.fn();
    on.onHistoryInvalidated(first);
    const disposeSecond = on.onSyncStatusChanged(second);
    registrations[0].resolve(unlistenFirst);
    registrations[1].resolve(unlistenSecond);
    await settle();

    disposeSecond();

    expect(tauri.listen.mock.calls.map(([event]) => event)).toEqual([
      "history:invalidated",
      "sync-status:changed",
    ]);
    expect(unlistenSecond).toHaveBeenCalledTimes(1);
    expect(unlistenFirst).not.toHaveBeenCalled();
    deliver(registrations[0], JSON.stringify({ type: "history-invalidated", revision: 5 }));
    expect(first).toHaveBeenCalledWith({ type: "history-invalidated", revision: 5 });
    deliver(registrations[1], JSON.stringify({ type: "sync-status-changed", status: "live" }));
    expect(second).not.toHaveBeenCalled();
  });

  it("registers a fresh listener for every subscription of the same event", () => {
    on.onHistoryInvalidated(vi.fn());
    on.onHistoryInvalidated(vi.fn());

    expect(tauri.listen).toHaveBeenCalledTimes(2);
    expect(registrations[0].handler).not.toBe(registrations[1].handler);
  });

  it.each([undefined, null, "listener", 42, {}])(
    "throws a payload error synchronously for the non-function listener %j",
    (listener) => {
      expect(() => on.onHistoryInvalidated(listener)).toThrow(IpcPayloadError);
      expect(tauri.listen).not.toHaveBeenCalled();
    },
  );

  it("logs a failed registration, goes silent and never rejects unhandled", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const listener = vi.fn();
    const dispose = on.onHistoryInvalidated(listener);

    registrations[0].reject(new Error("event:allow-listen denied"));
    await settle();

    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toContain("history:invalidated");
    expect(error.mock.calls[0][1]).toHaveProperty("message", "event:allow-listen denied");
    expect(() => dispose()).not.toThrow();
    deliver(registrations[0], JSON.stringify({ type: "history-invalidated", revision: 1 }));
    expect(listener).not.toHaveBeenCalled();
  });

  it.each([
    ["rejecting", () => vi.fn().mockRejectedValue(new Error("gone"))],
    [
      "throwing",
      () =>
        vi.fn(() => {
          throw new Error("gone");
        }),
    ],
  ])("swallows a %s unlisten with a warning", async (_kind, createUnlisten) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dispose = on.onHistoryInvalidated(vi.fn());
    registrations[0].resolve(createUnlisten());
    await settle();

    expect(() => dispose()).not.toThrow();
    await settle();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toHaveProperty("message", "gone");
  });
});

describe("bridge disposal", () => {
  it("unlistens every live subscription once, whether registered or still pending", async () => {
    const unlistenOne = vi.fn();
    const unlistenTwo = vi.fn();
    const unlistenPending = vi.fn();
    const disposeOne = on.onHistoryInvalidated(vi.fn());
    on.onSyncStatusChanged(vi.fn());
    on.onPairingChanged(vi.fn());
    registrations[0].resolve(unlistenOne);
    registrations[1].resolve(unlistenTwo);
    await settle();
    disposeOne();

    bridge.dispose();
    bridge.dispose();
    registrations[2].resolve(unlistenPending);
    await settle();

    expect(unlistenOne).toHaveBeenCalledTimes(1);
    expect(unlistenTwo).toHaveBeenCalledTimes(1);
    expect(unlistenPending).toHaveBeenCalledTimes(1);
  });

  it("stops every listener from receiving events", async () => {
    const listener = vi.fn();
    on.onLockStateChanged(listener);
    registrations[0].resolve(vi.fn());
    await settle();

    bridge.dispose();
    deliver(registrations[0], JSON.stringify({ type: "lock-state-changed", locked: true }));

    expect(listener).not.toHaveBeenCalled();
  });
});
