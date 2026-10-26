import { afterEach, beforeEach, describe, expect, it } from "vitest";
import "../../../src/mock/browser-api";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";

function request(message: unknown): Promise<any> {
  return new Promise((resolve) => {
    (window as any).chrome.runtime.sendMessage(message, resolve);
  });
}

const runtimeListeners: Array<(message: any) => void> = [];

function subscribeToQuickArmory(): Array<unknown> {
  const invalidations: unknown[] = [];
  const listener = (message: any) => {
    if (message?.type === CLIPBOARD_MESSAGES.quickArmoryInvalidated)
      invalidations.push(message);
  };
  runtimeListeners.push(listener);
  (window as any).chrome.runtime.onMessage.addListener(listener);
  return invalidations;
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(
    "mock_local_items",
    JSON.stringify([
      {
        id: "image",
        timestamp: 2,
        type: "image",
        content: "data:image/png;base64,ORIGINAL_SECRET",
        isPinned: false,
        source: "extension",
      },
      {
        id: "target",
        timestamp: 1,
        type: "text",
        content: "target text",
        isPinned: false,
        source: "extension",
      },
    ]),
  );
  localStorage.setItem(
    "mock_sync_settings",
    JSON.stringify(createDefaultUserSettings()),
  );
});

afterEach(async () => {
  await request({ type: CLIPBOARD_MESSAGES.unsubscribeQuickArmory });
  for (const listener of runtimeListeners)
    (window as any).chrome.runtime.onMessage.removeListener(listener);
  runtimeListeners.length = 0;
});

describe("Quick Armory SPA mock", () => {
  it("returns summary-only sessions and refreshed safe slots", async () => {
    const session = await request({
      type: CLIPBOARD_MESSAGES.getQuickArmorySession,
    });

    expect(session.success).toBe(true);
    expect(session.session.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "image", preview: "" }),
      ]),
    );
    expect(JSON.stringify(session)).not.toContain("ORIGINAL_SECRET");

    const assignment = await request({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 2, itemId: "target", replace: false },
    });

    expect(assignment).toMatchObject({
      success: true,
      slots: [{ slot: 2, item: { id: "target" } }],
    });
    expect(JSON.stringify(assignment)).not.toContain("ORIGINAL_SECRET");
  });

  it("repairs blank persisted mappings so a visible free slot can be assigned", async () => {
    localStorage.setItem(
      "mock_local_quick_armory_slots",
      JSON.stringify([
        { slot: 2, itemId: "" },
        { slot: 4, itemId: "  " },
      ]),
    );

    const assignment = await request({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 2, itemId: "target", replace: false },
    });

    expect(assignment).toMatchObject({
      success: true,
      slots: [{ slot: 2, item: { id: "target" } }],
    });
    expect(
      JSON.parse(localStorage.getItem("mock_local_quick_armory_slots") || "[]"),
    ).toEqual([{ slot: 2, itemId: "target" }]);
  });

  it("notifies subscribed runtime listeners for slot-only changes and stops after unsubscribe", async () => {
    const invalidations = subscribeToQuickArmory();
    await request({ type: CLIPBOARD_MESSAGES.subscribeQuickArmory });

    await request({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 2, itemId: "target", replace: false },
    });
    await request({
      type: CLIPBOARD_MESSAGES.removeQuickSlot,
      data: { slot: 2 },
    });

    expect(invalidations).toEqual([
      { type: CLIPBOARD_MESSAGES.quickArmoryInvalidated },
      { type: CLIPBOARD_MESSAGES.quickArmoryInvalidated },
    ]);

    await request({ type: CLIPBOARD_MESSAGES.unsubscribeQuickArmory });
    await request({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 2, itemId: "target", replace: false },
    });
    expect(invalidations).toHaveLength(2);
  });

  it("notifies a listener registered after its Armory subscription", async () => {
    await request({ type: CLIPBOARD_MESSAGES.subscribeQuickArmory });
    const invalidations = subscribeToQuickArmory();

    await request({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 4, itemId: "target", replace: false },
    });

    expect(invalidations).toEqual([
      { type: CLIPBOARD_MESSAGES.quickArmoryInvalidated },
    ]);
  });

  it("persists Settings changes through the promise API and resolves them in sessions", async () => {
    const changes: Array<{ value: unknown; areaName: string }> = [];
    const listener = (value: unknown, areaName: string) => {
      changes.push({ value, areaName });
    };
    const chrome = (window as any).chrome;
    chrome.storage.onChanged.addListener(listener);
    const settings = {
      ...createDefaultUserSettings(),
      armoryMode: "assigned" as const,
      armoryHistoryLimit: 1,
    };

    try {
      await chrome.storage.sync.set({ settings });
      const stored = await chrome.storage.sync.get("settings");
      const session = await request({
        type: CLIPBOARD_MESSAGES.getQuickArmorySession,
      });

      expect(stored).toEqual({ settings });
      expect(session.session.mode).toBe("assigned");
      expect(changes).toEqual([
        expect.objectContaining({
          areaName: "sync",
          value: expect.objectContaining({
            settings: expect.objectContaining({ newValue: settings }),
          }),
        }),
      ]);
    } finally {
      chrome.storage.onChanged.removeListener(listener);
    }
  });

  it("reconciles deleted slot ids and does not revive them after restore", async () => {
    const invalidations = subscribeToQuickArmory();
    await request({ type: CLIPBOARD_MESSAGES.subscribeQuickArmory });
    await request({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 3, itemId: "target", replace: false },
    });

    const deletion = await request({
      type: CLIPBOARD_MESSAGES.delete,
      data: { ids: ["target"] },
    });
    await expect(
      request({ type: CLIPBOARD_MESSAGES.getQuickSlots }),
    ).resolves.toMatchObject({
      success: true,
      slots: [],
    });

    await request({
      type: CLIPBOARD_MESSAGES.restore,
      data: { token: deletion.mutation.undoToken },
    });

    await expect(
      request({ type: CLIPBOARD_MESSAGES.getQuickSlots }),
    ).resolves.toMatchObject({
      success: true,
      slots: [],
    });
    expect(invalidations).toHaveLength(3);
  });
});
