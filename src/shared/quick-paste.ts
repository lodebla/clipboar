import type { QuickSlot } from "./quick-slots";

/** Quick paste ignores pins. Timestamp ties retain the supplied display order. */
export function resolveQuickPasteItem<T extends { id: string; timestamp: number }>(
  history: readonly T[],
  slots: readonly QuickSlot[],
  index: number,
): T | null {
  if (!Number.isInteger(index) || index < 1 || index > 9) return null;
  if (slots.length > 0) {
    const assignment = slots.find(({ slot }) => slot === index);
    return assignment ? history.find(({ id }) => id === assignment.itemId) ?? null : null;
  }
  // Only keep the nine candidates needed by these shortcuts, without sorting history.
  const recent: T[] = [];
  for (const item of history) {
    const position = recent.findIndex((candidate) => item.timestamp > candidate.timestamp);
    if (position === -1) {
      if (recent.length < index) recent.push(item);
    } else {
      recent.splice(position, 0, item);
      if (recent.length > index) recent.pop();
    }
  }
  return recent[index - 1] ?? null;
}

export const QUICK_PASTE_SHORTCUT_ACTIONS = [
  "pasteItem1", "pasteItem2", "pasteItem3", "pasteItem4", "pasteItem5",
  "pasteItem6", "pasteItem7", "pasteItem8", "pasteItem9",
] as const;
export type QuickPasteShortcutAction = typeof QUICK_PASTE_SHORTCUT_ACTIONS[number];
