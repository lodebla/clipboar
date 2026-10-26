import { rowOffsets } from './visible-range';
export const CARD_HEIGHT = 164;
export const CARD_GAP = 12;
export function cardGridColumns(width: number): number { return width >= 340 ? 2 : 1; }
export function cardGridOffsets(count: number, columns: number, height = CARD_HEIGHT, gap = CARD_GAP): number[] {
  return rowOffsets(Array.from({ length: Math.ceil(count / columns) }), () => height + gap);
}
export function cardGridMove(index: number, key: string, count: number, columns: number): number {
  if (!count) return -1;
  if (index < 0) return 0;
  switch (key) {
    case 'ArrowUp': return Math.max(0, index - columns);
    case 'ArrowDown': return Math.min(count - 1, index + columns);
    case 'ArrowLeft': return index % columns ? index - 1 : index;
    case 'ArrowRight': return index % columns < columns - 1 && index + 1 < count ? index + 1 : index;
    default: return index;
  }
}
