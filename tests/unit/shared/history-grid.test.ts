import { describe, expect, it } from 'vitest';
import { cardGridOffsets, cardGridMove, cardGridColumns } from '../../../src/shared/history-grid';
import { getVisibleIndexRange } from '../../../src/shared/visible-range';
describe('history card grid', () => {
  it('uses two columns only at the width boundary', () => {
    expect(cardGridColumns(339)).toBe(1); expect(cardGridColumns(340)).toBe(2);
  });
  it('virtualizes complete rows including an incomplete last row', () => {
    const offsets = cardGridOffsets(5, 2);
    expect(offsets).toEqual([0, 176, 352, 528]);
    expect(getVisibleIndexRange(offsets, 176, 176)).toEqual({ start: 1, end: 2 });
  });
  it('moves vertically by column and never wraps horizontally', () => {
    expect(cardGridMove(1, 'ArrowDown', 5, 2)).toBe(3);
    expect(cardGridMove(3, 'ArrowDown', 5, 2)).toBe(4);
    expect(cardGridMove(2, 'ArrowLeft', 5, 2)).toBe(2);
    expect(cardGridMove(1, 'ArrowRight', 5, 2)).toBe(1);
    expect(cardGridMove(4, 'ArrowUp', 5, 2)).toBe(2);
  });
  it('caps the card grid pitch and keeps the last row bounded', () => {
    expect(cardGridOffsets(1, 1)).toEqual([0, 176]);
    expect(cardGridOffsets(0, 2)).toEqual([0]);
  });
});
