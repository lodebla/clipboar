import { expect, describe, it, vi } from "vitest";
import { BrowserHistoryRepository } from "../../../src-bex/browser-history-repository";
import { BrowserQuickSlotRepository } from "../../../src-bex/browser-quick-slot-repository";
import { createHistoryMessageHandler } from "../../../src-bex/history-background-messages";
import { createQuickArmoryHistoryInvalidation } from "../../../src-bex/quick-armory-background-messages";
import type { HistoryStorageArea } from "../../../src-bex/history-repository";
import { CLIPBOARD_MESSAGES } from "../../../src/shared/clipboard-messages";
import type { HistoryMutation } from "../../../src/shared/history-repository";
import type { ClipboardItem } from "../../../src/shared/types";

class MemoryStorage implements HistoryStorageArea {
  private readonly values: Record<string, unknown> = {};

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    const requested =
      keys === null
        ? Object.keys(this.values)
        : Array.isArray(keys)
          ? keys
          : [keys];
    return Object.fromEntries(
      requested
        .filter((key) => key in this.values)
        .map((key) => [key, structuredClone(this.values[key])]),
    );
  }

  async set(values: Record<string, unknown>): Promise<void> {
    Object.assign(this.values, structuredClone(values));
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys])
      delete this.values[key];
  }
}

function item(
  id: string,
  timestamp: number,
  content = `content-${id}`,
): ClipboardItem {
  return {
    id,
    timestamp,
    type: "text",
    content,
    isPinned: false,
    source: "extension",
  };
}

async function setup(initialItems: ClipboardItem[]) {
  const storage = new MemoryStorage();
  const repository = new BrowserHistoryRepository(storage);
  const quickSlots = new BrowserQuickSlotRepository(storage);
  for (const entry of initialItems) await repository.put(entry);

  const notifyOpenSubscriber = vi.fn();
  const reconcileAfterHistoryMutation = createQuickArmoryHistoryInvalidation({
    repository,
    quickSlots,
    onInvalidated: notifyOpenSubscriber,
  });
  const queryService = {
    invalidate: vi.fn(),
    query: vi.fn(),
    getPayload: vi.fn(),
  };
  const historyHandler = createHistoryMessageHandler({
    repository,
    queryService,
    scheduler: { schedule: vi.fn() },
    thumbnailService: { getOrCreate: vi.fn() },
    onMutation: async (mutation) => {
      await reconcileAfterHistoryMutation(mutation);
    },
  });

  const commitExternalMutation = async (mutation: HistoryMutation) => {
    queryService.invalidate(mutation.revision);
    await reconcileAfterHistoryMutation(mutation);
  };

  return {
    repository,
    quickSlots,
    historyHandler,
    notifyOpenSubscriber,
    commitExternalMutation,
  };
}

describe("quick armory background history integration", () => {
  it("reconciles a stale slot after a direct generic delete and invalidates once", async () => {
    const fixture = await setup([item("keep", 2), item("deleted", 1)]);
    await fixture.quickSlots.assign(1, "deleted");
    await fixture.quickSlots.assign(2, "keep");

    await fixture.historyHandler({
      type: CLIPBOARD_MESSAGES.delete,
      data: { ids: ["deleted"] },
    });

    await expect(fixture.quickSlots.list()).resolves.toEqual([
      { slot: 2, itemId: "keep" },
    ]);
    expect(fixture.notifyOpenSubscriber).toHaveBeenCalledTimes(1);
  });

  it("reconciles every stale slot after a bulk generic delete and invalidates once", async () => {
    const fixture = await setup([
      item("keep", 3),
      item("first", 2),
      item("second", 1),
    ]);
    await fixture.quickSlots.assign(1, "first");
    await fixture.quickSlots.assign(2, "second");
    await fixture.quickSlots.assign(3, "keep");

    await fixture.historyHandler({
      type: CLIPBOARD_MESSAGES.delete,
      data: { ids: ["first", "second"] },
    });

    await expect(fixture.quickSlots.list()).resolves.toEqual([
      { slot: 3, itemId: "keep" },
    ]);
    expect(fixture.notifyOpenSubscriber).toHaveBeenCalledTimes(1);
  });

  it("reconciles after retention pruning and invalidates once", async () => {
    const keep = item("keep", 2);
    const fixture = await setup([keep, item("expired", 1)]);
    await fixture.quickSlots.assign(1, "expired");
    await fixture.quickSlots.assign(2, "keep");

    await fixture.commitExternalMutation(
      await fixture.repository.replace([keep], "settings-change"),
    );

    await expect(fixture.quickSlots.list()).resolves.toEqual([
      { slot: 2, itemId: "keep" },
    ]);
    expect(fixture.notifyOpenSubscriber).toHaveBeenCalledTimes(1);
  });

  it("reconciles after controlled replacement and invalidates once", async () => {
    const fixture = await setup([item("old", 1)]);
    await fixture.quickSlots.assign(1, "old");

    await fixture.historyHandler({
      type: CLIPBOARD_MESSAGES.replaceHistory,
      data: { items: [item("replacement", 2)] },
    });

    await expect(fixture.quickSlots.list()).resolves.toEqual([]);
    expect(fixture.notifyOpenSubscriber).toHaveBeenCalledTimes(1);
  });

  it("reconciles after native sync and invalidates once", async () => {
    const replacement = item("native", 2);
    const fixture = await setup([item("old", 1)]);
    await fixture.quickSlots.assign(1, "old");

    await fixture.commitExternalMutation(
      await fixture.repository.replace([replacement], "native-sync"),
    );

    await expect(fixture.quickSlots.list()).resolves.toEqual([]);
    expect(fixture.notifyOpenSubscriber).toHaveBeenCalledTimes(1);
  });

  it("keeps a canonical Quick Slot when duplicate content is recaptured", async () => {
    const fixture = await setup([item("old", 1, "same-content")]);
    await fixture.quickSlots.assign(1, "old");

    const response = await fixture.historyHandler({
      type: CLIPBOARD_MESSAGES.add,
      data: item("new", 2, "same-content"),
    });

    expect(response).toMatchObject({ mutation: { ids: ["old"] } });
    await expect(fixture.quickSlots.list()).resolves.toEqual([
      { slot: 1, itemId: "old" },
    ]);
    expect(fixture.notifyOpenSubscriber).toHaveBeenCalledTimes(1);
  });
});
