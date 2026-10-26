export const QUICK_SLOT_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

export type QuickSlotNumber = (typeof QUICK_SLOT_NUMBERS)[number];

export interface QuickSlot {
  slot: QuickSlotNumber;
  itemId: string;
}

export interface QuickSlotRepository {
  list(): Promise<QuickSlot[]>;
  assign(slot: QuickSlotNumber, itemId: string): Promise<QuickSlot[]>;
  remove(slot: QuickSlotNumber): Promise<QuickSlot[]>;
  reconcile(validIds: ReadonlySet<string>): Promise<QuickSlot[]>;
}

export function isQuickSlotNumber(value: unknown): value is QuickSlotNumber {
  return (
    typeof value === "number" &&
    QUICK_SLOT_NUMBERS.includes(value as QuickSlotNumber)
  );
}

export function isQuickSlotItemId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
