import { describe, expect, it, vi } from "vitest";
import { createElectronSurfaceClient } from "../../../src-electron/renderer/electron-surface-client";
import type { SurfaceInvalidation } from "../../../src/shared/surface-client";
import type { ClipboardDesktopApi } from "../../../src/types/desktop-bridge";

type EventMethod =
  | "onHistoryInvalidated"
  | "onQuickArmoryInvalidated"
  | "onSettingsInvalidated"
  | "onLockStateChanged"
  | "onSyncStatusChanged";

const EVENT_BINDINGS: Array<[EventMethod, SurfaceInvalidation]> = [
  ["onHistoryInvalidated", { type: "history-invalidated", revision: 7 }],
  ["onQuickArmoryInvalidated", { type: "quick-armory-invalidated" }],
  ["onSettingsInvalidated", { type: "settings-invalidated", namespace: "shared" }],
  ["onLockStateChanged", { type: "lock-state-changed", locked: true }],
  ["onSyncStatusChanged", { type: "sync-status-changed", status: "live" }],
];

function createFakeApi() {
  const listeners = new Map<EventMethod, Set<(event: SurfaceInvalidation) => void>>();
  const subscribe = (method: EventMethod) =>
    vi.fn((listener: (event: SurfaceInvalidation) => void) => {
      const set = listeners.get(method) ?? new Set();
      listeners.set(method, set);
      set.add(listener);
      return () => set.delete(listener);
    });
  const api = {
    queryHistory: vi.fn(async () => ({ success: true })),
    getPayload: vi.fn(async () => ({ success: true })),
    getThumbnail: vi.fn(async () => ({ success: true })),
    getLinkPreview: vi.fn(async () => null),
    deleteItems: vi.fn(async () => ({ revision: 2 })),
    restoreDelete: vi.fn(async () => ({ revision: 3 })),
    setPinned: vi.fn(async () => ({ revision: 4 })),
    updateLanguage: vi.fn(async () => ({ revision: 5 })),
    setOcrText: vi.fn(async () => ({ revision: 6 })),
    replaceItemContent: vi.fn(async () => ({ revision: 7 })),
    addDerivedImage: vi.fn(async () => ({ revision: 8 })),
    setSnippetTag: vi.fn(async () => ({ revision: 8 })),
    getItemBySnippetTag: vi.fn(async () => null),
    getAppIcon: vi.fn(async () => null),
    setPreviewOpen: vi.fn(async (_open: boolean) => undefined),
    getQuickSlots: vi.fn(async () => []),
    assignQuickSlot: vi.fn(async () => ({ success: true, slots: [] })),
    removeQuickSlot: vi.fn(async () => ({ success: true, slots: [] })),
    paste: vi.fn(),
    onHistoryInvalidated: subscribe("onHistoryInvalidated"),
    onQuickArmoryInvalidated: subscribe("onQuickArmoryInvalidated"),
    onSettingsInvalidated: subscribe("onSettingsInvalidated"),
    onLockStateChanged: subscribe("onLockStateChanged"),
    onSyncStatusChanged: subscribe("onSyncStatusChanged"),
  };
  return {
    api,
    // The fake implements only the surface slice the adapter may touch.
    desktop: api as unknown as ClipboardDesktopApi,
    emit(method: EventMethod, event: SurfaceInvalidation) {
      for (const listener of [...(listeners.get(method) ?? [])]) listener(event);
    },
    listenerCount: () =>
      [...listeners.values()].reduce((total, set) => total + set.size, 0),
  };
}

describe("createElectronSurfaceClient", () => {
  it("exposes only the SurfaceClient port, never the wider desktop bridge", () => {
    const client = createElectronSurfaceClient(createFakeApi().desktop);

    expect(Object.keys(client).sort()).toEqual(
      [
        "assignQuickSlot",
        "deleteItems",
        "getPayload",
        "getQuickSlots",
        "getThumbnail",
        "queryHistory",
        "getLinkPreview",
        "getFileAvailability",
        "removeQuickSlot",
        "restoreDelete",
        "setPinned",
        "subscribe",
        "updateLanguage",
        "setOcrText",
        "replaceItemContent",
        "addDerivedImage",
        "setSnippetTag",
        "getItemBySnippetTag",
        "getAppIcon",
        "setPreviewOpen",
      ].sort(),
    );
  });

  it("exposes native drag only on supported desktop platforms", async () => {
    const fake = createFakeApi();
    const startImageDrag = vi.fn(async (_id: string) => undefined);
    const supported = createElectronSurfaceClient({ ...fake.desktop, imageDragSupported: true, startImageDrag });
    await supported.startImageDrag!("image-1");
    expect(startImageDrag).toHaveBeenCalledWith("image-1");
    const unsupported = createElectronSurfaceClient({ ...fake.desktop, imageDragSupported: false, startImageDrag });
    expect(unsupported.startImageDrag).toBeUndefined();
  });

  it("propagates desktop bridge rejections to the surface", async () => {
    const fake = createFakeApi();
    fake.api.deleteItems.mockRejectedValueOnce(new Error("INVALID_IPC_PAYLOAD"));
    const client = createElectronSurfaceClient(fake.desktop);

    await expect(client.deleteItems(["clip-1"])).rejects.toThrow("INVALID_IPC_PAYLOAD");
  });
  it("forwards link preview requests through the narrow desktop API", async () => {
    const fake = createFakeApi();
    const client = createElectronSurfaceClient(fake.desktop);

    await expect(client.getLinkPreview!("clip-1")).resolves.toBeNull();
    expect(fake.api.getLinkPreview).toHaveBeenCalledWith("clip-1");
  });

  it("forwards preview opening and restoration and propagates failures", async () => {
    const fake = createFakeApi();
    const client = createElectronSurfaceClient(fake.desktop);
    await client.setPreviewOpen!(true);
    await client.setPreviewOpen!(false);
    expect(fake.api.setPreviewOpen.mock.calls).toEqual([[true], [false]]);
    fake.api.setPreviewOpen.mockRejectedValueOnce(new Error("preview failed"));
    await expect(client.setPreviewOpen!(true)).rejects.toThrow("preview failed");
  });

  it("normalizes Electron-wrapped snippet tag conflicts to the shared conflict error", async () => {
    const fake = createFakeApi();
    fake.api.setSnippetTag.mockRejectedValueOnce(
      new Error("Error invoking remote method 'history:set-snippet-tag': Error: SNIPPET_TAG_CONFLICT"),
    );
    fake.api.setSnippetTag.mockRejectedValueOnce(new Error("INVALID_IPC_PAYLOAD"));
    const client = createElectronSurfaceClient(fake.desktop);

    await expect(client.setSnippetTag("clip-1", "firma")).rejects.toThrow(/^SNIPPET_TAG_CONFLICT$/);
    await expect(client.setSnippetTag("clip-1", "firma")).rejects.toThrow("INVALID_IPC_PAYLOAD");
  });

  it("unwraps a snippet conflict raised by Undo", async () => {
    const fake = createFakeApi();
    fake.api.restoreDelete.mockRejectedValueOnce(
      new Error("Error invoking remote method 'history:restore-delete': SnippetTagConflictError: SNIPPET_TAG_CONFLICT"),
    );
    const client = createElectronSurfaceClient(fake.desktop);

    await expect(client.restoreDelete("undo-1")).rejects.toThrow(/^SNIPPET_TAG_CONFLICT$/);
  });


  it.each(EVENT_BINDINGS)("delivers %s events as surface invalidations", (method, event) => {
    const fake = createFakeApi();
    const client = createElectronSurfaceClient(fake.desktop);
    const listener = vi.fn();

    client.subscribe(listener);
    fake.emit(method, event);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(event);
  });

  it("removes every desktop listener exactly once on unsubscribe", () => {
    const fake = createFakeApi();
    const client = createElectronSurfaceClient(fake.desktop);
    const listener = vi.fn();

    const unsubscribe = client.subscribe(listener);
    expect(fake.listenerCount()).toBe(EVENT_BINDINGS.length);

    unsubscribe();
    unsubscribe();
    expect(fake.listenerCount()).toBe(0);

    fake.emit("onHistoryInvalidated", { type: "history-invalidated", revision: 8 });
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps independent subscriptions isolated", () => {
    const fake = createFakeApi();
    const client = createElectronSurfaceClient(fake.desktop);
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = client.subscribe(first);
    client.subscribe(second);
    unsubscribeFirst();
    fake.emit("onLockStateChanged", { type: "lock-state-changed", locked: false });

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(fake.listenerCount()).toBe(EVENT_BINDINGS.length);
  });
});
