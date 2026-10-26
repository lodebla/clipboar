import { describe, expect, it, vi } from "vitest";
import { createQuickArmoryMessageHandler } from "../../../src-bex/quick-armory-background-messages";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";
import type {
  HistoryCatalogEntry,
  HistoryCatalogSnapshot,
  HistoryMutation,
} from "../../../src/shared/history-repository";
import type { QuickSlot, QuickSlotNumber } from "../../../src/shared/quick-slots";

function entry(
  id: string,
  timestamp: number,
  overrides: Partial<HistoryCatalogEntry> = {},
): HistoryCatalogEntry {
  return {
    id,
    timestamp,
    type: "text",
    isPinned: false,
    source: "extension",
    preview: `preview-${id}`,
    hasPayload: true,
    thumbnailState: "missing",
    ...overrides,
  };
}

function snapshot(entries: HistoryCatalogEntry[]): HistoryCatalogSnapshot {
  return {
    schemaVersion: 2,
    revision: 7,
    mediaRevision: 0,
    entries,
  };
}

function createQuickSlots(
  initial: QuickSlot[] = [],
  options: { synchronizeInitialListReads?: boolean } = {},
) {
  let slots = [...initial];
  const operations: string[] = [];
  let initialListReads = 0;
  let releaseInitialListReads: (() => void) | undefined;
  const initialListReadsReady = new Promise<void>((resolve) => {
    releaseInitialListReads = resolve;
  });

  return {
    operations,
    list: vi.fn(async () => {
      if (
        options.synchronizeInitialListReads &&
        initialListReads < 2
      ) {
        initialListReads += 1;
        await initialListReadsReady;
      }
      return [...slots];
    }),
    assign: vi.fn(async (slot: QuickSlotNumber, itemId: string) => {
      operations.push("slot");
      slots = [
        ...slots.filter((entry) => entry.slot !== slot && entry.itemId !== itemId),
        { slot, itemId },
      ].sort((left, right) => left.slot - right.slot);
      return [...slots];
    }),
    remove: vi.fn(async (slot: QuickSlotNumber) => {
      operations.push("remove");
      slots = slots.filter((entry) => entry.slot !== slot);
      return [...slots];
    }),
    reconcile: vi.fn(async () => [...slots]),
    releaseInitialListReads: () => releaseInitialListReads?.(),
  };
}

function setup(options: { synchronizeInitialListReads?: boolean } = {}) {
  const catalog = snapshot([
    entry("image", 3, {
      type: "image",
      preview: "",
      thumbnailState: "ready",
    }),
    entry("occupied", 2),
    entry("target", 1),
  ]);
  const quickSlots = createQuickSlots([], options);
  const operations = quickSlots.operations;
  const repository = {
    getCatalogSnapshot: vi.fn(async () => structuredClone(catalog)),
    setPinned: vi.fn(async (id: string, pinned: boolean): Promise<HistoryMutation> => {
      operations.push("pin");
      const catalogEntry = catalog.entries.find((entry) => entry.id === id);
      if (catalogEntry) catalogEntry.isPinned = pinned;
      return { revision: 8, reason: "pin", ids: [id] };
    }),
  };
  const loadSettings = vi.fn(async () => createDefaultUserSettings());
  const onHistoryMutation = vi.fn(async () => {
    operations.push("mutation");
  });
  const onSlotsChanged = vi.fn(async () => {
    operations.push("slots-changed");
  });
  const payload = "data:image/png;base64,ORIGINAL_SECRET";
  const handler = createQuickArmoryMessageHandler({
    repository,
    quickSlots,
    loadSettings,
    onHistoryMutation,
    onSlotsChanged,
  });

  return {
    handler,
    repository,
    quickSlots,
    loadSettings,
    onHistoryMutation,
    onSlotsChanged,
    operations,
    payload,
  };
}

describe("quick armory background message boundary", () => {
  it("returns a safe session without original payloads", async () => {
    const { handler, repository, payload } = setup();

    const response = await handler({
      type: CLIPBOARD_MESSAGES.getQuickArmorySession,
    });

    expect(response).toMatchObject({
      success: true,
      session: { entries: expect.any(Array) },
    });
    if (typeof response !== "object" || response === null || !("session" in response)) {
      throw new Error("Quick Armory session response did not include a session");
    }
    const session = response.session;
    if (
      typeof session !== "object" ||
      session === null ||
      !("entries" in session) ||
      !Array.isArray(session.entries)
    ) {
      throw new Error("Quick Armory session response did not include entries");
    }
    const entries = session.entries;
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      id: "image",
      preview: "",
    });
    expect(JSON.stringify(response)).not.toContain(payload);
    expect(repository.getCatalogSnapshot).toHaveBeenCalledTimes(1);
  });

  it("returns safe resolved slot summaries without materializing history", async () => {
    const { handler, quickSlots, payload } = setup();
    await quickSlots.assign(2, "image");

    const response = await handler({ type: CLIPBOARD_MESSAGES.getQuickSlots });

    expect(response).toMatchObject({
      success: true,
      slots: [{ slot: 2, item: { id: "image", preview: "" } }],
    });
    expect(JSON.stringify(response)).not.toContain(payload);
  });

  it("requires replace before overwriting an occupied slot", async () => {
    const { handler, quickSlots, repository, onHistoryMutation } = setup();
    await quickSlots.assign(1, "occupied");

    await expect(handler({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 1, itemId: "target" },
    })).resolves.toMatchObject({
      success: false,
      error: "Quick slot is occupied",
      occupant: { slot: 1, item: { id: "occupied" } },
    });
    expect(repository.setPinned).not.toHaveBeenCalled();
    expect(onHistoryMutation).not.toHaveBeenCalled();

    const replacement = await handler({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 1, itemId: "target", replace: true },
    });

    expect(repository.setPinned).toHaveBeenCalledWith("target", true);
    expect(replacement).toMatchObject({
      success: true,
      slots: [{ slot: 1, item: { id: "target", isPinned: true } }],
    });
  });

  it("serializes concurrent assignments before checking an occupied slot", async () => {
    const { handler, quickSlots, repository, onHistoryMutation } = setup({
      synchronizeInitialListReads: true,
    });

    const first = handler({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 5, itemId: "target" },
    });
    const second = handler({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 5, itemId: "occupied" },
    });
    quickSlots.releaseInitialListReads();

    const responses = await Promise.all([
      first,
      second,
    ]);

    expect(responses).toHaveLength(2);
    expect(responses).toContainEqual(expect.objectContaining({ success: true }));
    expect(responses).toContainEqual(
      expect.objectContaining({
        success: false,
        error: "Quick slot is occupied",
      }),
    );
    expect(repository.setPinned).toHaveBeenCalledTimes(1);
    expect(quickSlots.assign).toHaveBeenCalledTimes(1);
    expect(onHistoryMutation).toHaveBeenCalledTimes(1);
  });

  it("pins, persists, then emits one history mutation for assignment", async () => {
    const { handler, operations, onHistoryMutation, onSlotsChanged } = setup();

    const response = await handler({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 4, itemId: "target" },
    });

    expect(response).toMatchObject({
      success: true,
      session: { slots: [{ slot: 4, item: { id: "target" } }] },
    });
    expect(operations).toEqual(["pin", "slot", "mutation"]);
    expect(onHistoryMutation).toHaveBeenCalledTimes(1);
    expect(onSlotsChanged).not.toHaveBeenCalled();
  });

  it("removes only the mapping and emits one armory-only invalidation", async () => {
    const { handler, quickSlots, repository, onHistoryMutation, onSlotsChanged } = setup();
    await quickSlots.assign(4, "target");

    const response = await handler({
      type: CLIPBOARD_MESSAGES.removeQuickSlot,
      data: { slot: 4 },
    });

    expect(response).toMatchObject({ success: true, slots: [] });
    expect(repository.setPinned).not.toHaveBeenCalled();
    expect(onHistoryMutation).not.toHaveBeenCalled();
    expect(onSlotsChanged).toHaveBeenCalledTimes(1);
  });

  it("rejects assignment for a catalog item that no longer exists", async () => {
    const { handler, repository, quickSlots } = setup();

    await expect(handler({
      type: CLIPBOARD_MESSAGES.assignQuickSlot,
      data: { slot: 3, itemId: "missing" },
    })).resolves.toMatchObject({
      success: false,
      error: "Clipboard item no longer exists",
    });
    expect(repository.setPinned).not.toHaveBeenCalled();
    expect(quickSlots.assign).not.toHaveBeenCalled();
  });
});
