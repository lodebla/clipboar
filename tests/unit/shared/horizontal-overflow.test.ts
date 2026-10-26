import { describe, expect, it } from "vitest";
import {
  getHorizontalOverflowState,
  getHorizontalPageDistance,
} from "../../../src/shared/horizontal-overflow";

describe("horizontal overflow", () => {
  it("reports no controls when content fits", () => {
    expect(
      getHorizontalOverflowState({
        scrollLeft: 0,
        scrollWidth: 300,
        clientWidth: 300,
      }),
    ).toEqual({ hasOverflow: false, canScrollBack: false, canScrollForward: false });
  });

  it("reports the available direction at both ends", () => {
    expect(
      getHorizontalOverflowState({
        scrollLeft: 0,
        scrollWidth: 900,
        clientWidth: 300,
      }),
    ).toEqual({ hasOverflow: true, canScrollBack: false, canScrollForward: true });

    expect(
      getHorizontalOverflowState({
        scrollLeft: 600,
        scrollWidth: 900,
        clientWidth: 300,
      }),
    ).toEqual({ hasOverflow: true, canScrollBack: true, canScrollForward: false });
  });

  it("tolerates sub-pixel positions at the forward edge", () => {
    expect(
      getHorizontalOverflowState({
        scrollLeft: 599.6,
        scrollWidth: 900,
        clientWidth: 300,
      }).canScrollForward,
    ).toBe(false);
  });

  it("uses seventy percent of the viewport with a 120px minimum", () => {
    expect(getHorizontalPageDistance(100)).toBe(120);
    expect(getHorizontalPageDistance(400)).toBe(280);
  });
});
