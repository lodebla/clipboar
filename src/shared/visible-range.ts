export interface VisibleIndexRange {
  start: number;
  end: number;
}

/**
 * Cumulative row offsets for a virtualized list whose rows may differ in
 * height: `offsets[i]` is the top of row `i` and `offsets[rows.length]` the
 * total height.
 */
export function rowOffsets<Row>(
  rows: readonly Row[],
  heightOf: (row: Row) => number,
): number[] {
  const offsets = new Array<number>(rows.length + 1);
  offsets[0] = 0;
  for (let index = 0; index < rows.length; index++) {
    offsets[index + 1] = offsets[index]! + Math.max(1, heightOf(rows[index]!));
  }
  return offsets;
}

/** First index whose offset is greater than (or, with `inclusive`, equal to) `value`. */
function searchOffsets(
  offsets: readonly number[],
  value: number,
  inclusive: boolean,
): number {
  let low = 0;
  let high = offsets.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const offset = offsets[middle]!;
    if (inclusive ? offset >= value : offset > value) high = middle;
    else low = middle + 1;
  }
  return low;
}

/**
 * Rows intersecting the viewport: partially visible rows count, and a row
 * that starts exactly at the bottom edge does not (exclusive end).
 */
export function getVisibleIndexRange(
  offsets: readonly number[],
  scrollTop: number,
  viewportHeight: number,
): VisibleIndexRange {
  const count = offsets.length - 1;
  if (count <= 0) return { start: 0, end: 0 };
  const top = Math.max(0, scrollTop);
  const bottom = top + Math.max(0, viewportHeight);
  const start = Math.min(count, searchOffsets(offsets, top, false) - 1);
  const end = Math.max(start, Math.min(count, searchOffsets(offsets, bottom, true)));
  return { start, end };
}

export function isIndexVisible(
  index: number,
  range: VisibleIndexRange,
): boolean {
  return index >= range.start && index < range.end;
}
