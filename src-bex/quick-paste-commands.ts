import { resolveQuickPasteItem } from "../src/shared/quick-paste";
import type { HistoryCatalogSnapshot, HistoryPayload } from "../src/shared/history-repository";
import type { QuickSlot } from "../src/shared/quick-slots";

export function createQuickPasteCommandHandler(options: {
  getCatalogSnapshot(): Promise<HistoryCatalogSnapshot>;
  getSlots(): Promise<QuickSlot[]>;
  getPayload(id: string): Promise<HistoryPayload | null>;
  paste(payload: HistoryPayload): Promise<unknown>;
}) {
  return async (command: string): Promise<boolean> => {
    const match = /^paste-item-([1-9])$/.exec(command);
    if (!match) return false;
    const [snapshot, slots] = await Promise.all([options.getCatalogSnapshot(), options.getSlots()]);
    const item = resolveQuickPasteItem(snapshot.entries, slots, Number(match[1]));
    if (item) {
      const payload = await options.getPayload(item.id);
      if (payload) await options.paste(payload);
    }
    return true;
  };
}
