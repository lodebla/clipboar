import { describe, expect, it } from "vitest";
import { BrowserQuickSlotRepository } from "../../../src-bex/browser-quick-slot-repository";
import type { HistoryStorageArea } from "../../../src-bex/history-repository";

const QUICK_SLOT_STORAGE_KEY = "quick-armory:v1:slots";

class MemoryStorage implements HistoryStorageArea {
  readonly values: Record<string, unknown>;
  setCalls = 0;

  constructor(
    values: Record<string, unknown> = {},
    private readonly latencyMs = 0,
  ) {
    this.values = structuredClone(values);
  }

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    await this.wait();
    const requested = keys === null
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
    this.setCalls += 1;
    await this.wait();
    Object.assign(this.values, structuredClone(values));
  }

  async remove(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) delete this.values[key];
  }

  private async wait(): Promise<void> {
    if (this.latencyMs)
      await new Promise<void>((resolve) => setTimeout(resolve, this.latencyMs));
  }
}

describe("BrowserQuickSlotRepository", () => {
  it("moves an item to its new slot and persists ascending assignments", async () => {
    const storage = new MemoryStorage();
    const repository = new BrowserQuickSlotRepository(storage);

    await repository.assign(7, "same-item");
    const slots = await repository.assign(2, "same-item");

    expect(slots).toEqual([{ slot: 2, itemId: "same-item" }]);
    expect(await repository.list()).toEqual(slots);
    expect(storage.values).toEqual({ [QUICK_SLOT_STORAGE_KEY]: slots });
  });

  it("removes stale assignments during reconciliation", async () => {
    const repository = new BrowserQuickSlotRepository(new MemoryStorage());
    await repository.assign(1, "live");
    await repository.assign(2, "deleted");

    await expect(repository.reconcile(new Set(["live"]))).resolves.toEqual([
      { slot: 1, itemId: "live" },
    ]);
  });

  it("serializes concurrent assignments without losing either slot", async () => {
    const repository = new BrowserQuickSlotRepository(new MemoryStorage({}, 5));

    await Promise.all([
      repository.assign(1, "first"),
      repository.assign(2, "second"),
    ]);

    await expect(repository.list()).resolves.toEqual([
      { slot: 1, itemId: "first" },
      { slot: 2, itemId: "second" },
    ]);
  });

  it("lists only canonical assignments from malformed storage", async () => {
    const storage = new MemoryStorage({
      [QUICK_SLOT_STORAGE_KEY]: [
        { slot: 9, itemId: "last" },
        { slot: 2, itemId: "second" },
        { slot: 2, itemId: "duplicate-slot" },
        { slot: 4, itemId: "second" },
        { slot: 3, itemId: 3 },
        { slot: 10, itemId: "outside-range" },
        null,
      ],
    });
    const repository = new BrowserQuickSlotRepository(storage);

    await expect(repository.list()).resolves.toEqual([
      { slot: 2, itemId: "second" },
      { slot: 9, itemId: "last" },
    ]);
    expect(storage.setCalls).toBe(0);
  });

  it("discards blank persisted ids and repairs their slots with valid assignments", async () => {
    const storage = new MemoryStorage({
      [QUICK_SLOT_STORAGE_KEY]: [
        { slot: 1, itemId: "" },
        { slot: 2, itemId: "  \t" },
        { slot: 3, itemId: "legitimate-id" },
      ],
    });
    const repository = new BrowserQuickSlotRepository(storage);

    await expect(repository.list()).resolves.toEqual([
      { slot: 3, itemId: "legitimate-id" },
    ]);

    await repository.assign(1, "first");
    await expect(repository.assign(2, "second")).resolves.toEqual([
      { slot: 1, itemId: "first" },
      { slot: 2, itemId: "second" },
      { slot: 3, itemId: "legitimate-id" },
    ]);
    expect(storage.values).toEqual({
      [QUICK_SLOT_STORAGE_KEY]: [
        { slot: 1, itemId: "first" },
        { slot: 2, itemId: "second" },
        { slot: 3, itemId: "legitimate-id" },
      ],
    });
  });

  it("persists canonical storage when removal changes normalized assignments", async () => {
    const storage = new MemoryStorage({
      [QUICK_SLOT_STORAGE_KEY]: [
        { slot: 2, itemId: "live" },
        { slot: 2, itemId: "duplicate-slot" },
      ],
    });
    const repository = new BrowserQuickSlotRepository(storage);

    await expect(repository.remove(2)).resolves.toEqual([]);

    expect(storage.values).toEqual({
      [QUICK_SLOT_STORAGE_KEY]: [],
    });
    expect(storage.setCalls).toBe(1);
  });

  it("does not write when removal or reconciliation leave normalized assignments unchanged", async () => {
    const storage = new MemoryStorage({
      [QUICK_SLOT_STORAGE_KEY]: [
        { slot: 2, itemId: "live" },
        { slot: 2, itemId: "duplicate-slot" },
      ],
    });
    const repository = new BrowserQuickSlotRepository(storage);

    await repository.remove(9);
    await repository.reconcile(new Set(["live"]));

    expect(storage.setCalls).toBe(0);
  });
});
