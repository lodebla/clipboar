import {
  isQuickSlotItemId,
  isQuickSlotNumber,
  type QuickSlot,
  type QuickSlotNumber,
  type QuickSlotRepository,
} from "../src/shared/quick-slots";
import type { HistoryStorageArea } from "./history-repository";

const QUICK_SLOT_STORAGE_KEY = "quick-armory:v1:slots";

export class BrowserQuickSlotRepository implements QuickSlotRepository {
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(private readonly storage: HistoryStorageArea) {}

  list(): Promise<QuickSlot[]> {
    return this.readNormalized();
  }

  assign(slot: QuickSlotNumber, itemId: string): Promise<QuickSlot[]> {
    return this.enqueue(async () => {
      const current = await this.readNormalized();
      const next = [
        ...current.filter((entry) => entry.slot !== slot && entry.itemId !== itemId),
        { slot, itemId },
      ].sort((left, right) => left.slot - right.slot);
      await this.storage.set({ [QUICK_SLOT_STORAGE_KEY]: next });
      return next;
    });
  }

  remove(slot: QuickSlotNumber): Promise<QuickSlot[]> {
    return this.enqueue(async () => {
      const current = await this.readNormalized();
      const next = current.filter((entry) => entry.slot !== slot);
      if (!sameSlots(current, next))
        await this.storage.set({ [QUICK_SLOT_STORAGE_KEY]: next });
      return next;
    });
  }

  /**
   * Follows renamed clips (`from` → `to`). A merged clip keeps one slot: its
   * own, else the first-listed (surviving) source's, else the lowest one.
   */
  rename(renames: ReadonlyArray<{ from: string; to: string }>): Promise<QuickSlot[]> {
    return this.enqueue(async () => {
      const current = await this.readNormalized();
      const target = new Map<string, string>();
      const rank = new Map<string, number>();
      renames.forEach(({ from, to }, index) => {
        if (target.has(from)) return;
        target.set(from, to);
        rank.set(from, index);
      });
      // Per resulting clip, keep the slot of its best holder: itself (-1), then renames in order.
      const best = new Map<string, QuickSlot & { rank: number }>();
      for (const entry of current) {
        const to = target.get(entry.itemId);
        const candidate = { slot: entry.slot, itemId: to ?? entry.itemId, rank: to ? rank.get(entry.itemId)! : -1 };
        const previous = best.get(candidate.itemId);
        if (!previous || candidate.rank < previous.rank || (candidate.rank === previous.rank && candidate.slot < previous.slot)) {
          best.set(candidate.itemId, candidate);
        }
      }
      const next = normalizeSlots([...best.values()].map(({ slot, itemId }) => ({ slot, itemId })));
      if (!sameSlots(current, next)) await this.storage.set({ [QUICK_SLOT_STORAGE_KEY]: next });
      return next;
    });
  }

  /** Sets the whole assignment (remote sync); returns whether it changed. */
  replaceAll(slots: readonly QuickSlot[]): Promise<boolean> {
    return this.enqueue(async () => {
      const current = await this.readNormalized();
      const next = normalizeSlots(slots);
      if (sameSlots(current, next)) return false;
      await this.storage.set({ [QUICK_SLOT_STORAGE_KEY]: next });
      return true;
    });
  }

  reconcile(validIds: ReadonlySet<string>): Promise<QuickSlot[]> {
    return this.enqueue(async () => {
      const current = await this.readNormalized();
      const next = current.filter((entry) => validIds.has(entry.itemId));
      if (!sameSlots(current, next))
        await this.storage.set({ [QUICK_SLOT_STORAGE_KEY]: next });
      return next;
    });
  }

  private async readNormalized(): Promise<QuickSlot[]> {
    const stored = await this.storage.get(QUICK_SLOT_STORAGE_KEY);
    return normalizeSlots(stored[QUICK_SLOT_STORAGE_KEY]);
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function normalizeSlots(value: unknown): QuickSlot[] {
  if (!Array.isArray(value)) return [];

  const slots = new Set<QuickSlotNumber>();
  const itemIds = new Set<string>();
  const normalized: QuickSlot[] = [];
  for (const entry of value) {
    if (!isStoredQuickSlot(entry) || slots.has(entry.slot) || itemIds.has(entry.itemId))
      continue;
    slots.add(entry.slot);
    itemIds.add(entry.itemId);
    normalized.push({ slot: entry.slot, itemId: entry.itemId });
  }
  return normalized.sort((left, right) => left.slot - right.slot);
}

function isStoredQuickSlot(value: unknown): value is QuickSlot {
  if (!value || typeof value !== "object") return false;
  const entry = value as { slot?: unknown; itemId?: unknown };
  return isQuickSlotNumber(entry.slot) && isQuickSlotItemId(entry.itemId);
}

function sameSlots(left: readonly QuickSlot[], right: readonly QuickSlot[]): boolean {
  return left.length === right.length && left.every(
    (entry, index) =>
      entry.slot === right[index].slot && entry.itemId === right[index].itemId,
  );
}
