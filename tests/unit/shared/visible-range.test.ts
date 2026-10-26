import { describe, expect, it } from "vitest";
import {
  getVisibleIndexRange,
  isIndexVisible,
  rowOffsets,
} from "../../../src/shared/visible-range";

const uniform = (count: number, height: number) =>
  rowOffsets(Array.from({ length: count }), () => height);

describe("visible range", () => {
  it("includes partially visible first and last items", () => {
    expect(getVisibleIndexRange(uniform(20, 100), 10, 200)).toEqual({
      start: 0,
      end: 3,
    });
  });

  it("uses an exclusive end at an exact item boundary", () => {
    const range = getVisibleIndexRange(uniform(20, 100), 200, 200);
    expect(range).toEqual({ start: 2, end: 4 });
    expect(isIndexVisible(3, range)).toBe(true);
    expect(isIndexVisible(4, range)).toBe(false);
  });

  it("follows rows of different heights", () => {
    // 40px text rows with a 96px image row at index 2: tops 0, 40, 80, 176, 216.
    const offsets = rowOffsets(["text", "text", "image", "text", "text"], (row) =>
      row === "image" ? 96 : 40,
    );
    expect(offsets).toEqual([0, 40, 80, 176, 216, 256]);
    // The image row alone covers 100-170.
    expect(getVisibleIndexRange(offsets, 100, 70)).toEqual({ start: 2, end: 3 });
    expect(getVisibleIndexRange(offsets, 170, 10)).toEqual({ start: 2, end: 4 });
  });

  it("clamps empty and out-of-range values", () => {
    expect(getVisibleIndexRange(rowOffsets([], () => 40), -20, 300)).toEqual({
      start: 0,
      end: 0,
    });
    expect(getVisibleIndexRange(uniform(3, 40), 500, 100)).toEqual({
      start: 3,
      end: 3,
    });
  });
});
