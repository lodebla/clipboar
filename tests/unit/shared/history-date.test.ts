import { describe, expect, it } from "vitest";
import {
  describeHistoryDate,
  formatAbsoluteDate,
  formatRelativeTime,
  msUntilHistoryDateChange,
} from "../../../src/shared/history-date";

const now = new Date(2026, 9, 6, 17, 38).getTime();
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe("formatRelativeTime", () => {
  it.each([
    [999, "adesso"],
    [-1, "adesso"],
    [SECOND, "1 secondo fa"],
    [59 * SECOND, "59 secondi fa"],
    [MINUTE, "1 minuto fa"],
    [2 * HOUR, "2 ore fa"],
    [DAY, "1 giorno fa"],
    [7 * DAY, "1 settimana fa"],
    [30 * DAY, "1 mese fa"],
    [365 * DAY, "1 anno fa"],
  ])("formats an age of %i ms as %s", (age, expected) => {
    expect(formatRelativeTime(now - age, now)).toBe(expected);
  });
});

describe("describeHistoryDate", () => {
  const relativeWithDetail = {
    format: "relative" as const,
    showAbsoluteInDetail: true,
  };
  const relativeWithoutDetail = {
    format: "relative" as const,
    showAbsoluteInDetail: false,
  };
  const absolute = { format: "absolute" as const, showAbsoluteInDetail: true };
  const recent = now - 2 * MINUTE;

  it("uses a short relative label in compact rows", () => {
    expect(describeHistoryDate(recent, relativeWithDetail, "compact", now).primary).toBe(
      "2 min fa",
    );
  });

  it("adds the absolute date only to detailed relative labels when enabled", () => {
    const detailed = describeHistoryDate(
      recent,
      relativeWithDetail,
      "detailed",
      now,
    );
    expect(detailed.primary).toBe("2 minuti fa");
    expect(detailed.secondary).toBe(formatAbsoluteDate(recent));

    const withoutAbsolute = describeHistoryDate(
      recent,
      relativeWithoutDetail,
      "detailed",
      now,
    );
    expect(withoutAbsolute.primary).toBe("2 minuti fa");
    expect(withoutAbsolute.secondary).toBeUndefined();
  });

  it("uses time, day and month, then day month and year for compact absolute labels", () => {
    const sameDay = describeHistoryDate(now, absolute, "compact", now);
    expect(sameDay.primary).toBe(
      new Intl.DateTimeFormat("it", { timeStyle: "short" }).format(now),
    );

    const sameYear = new Date(2026, 9, 5, 17, 38).getTime();
    expect(
      describeHistoryDate(sameYear, absolute, "compact", now).primary,
    ).toBe(new Intl.DateTimeFormat("it", { day: "numeric", month: "short" }).format(sameYear));

    const otherYear = new Date(2025, 9, 6, 17, 38).getTime();
    expect(
      describeHistoryDate(otherYear, absolute, "compact", now).primary,
    ).toBe(new Intl.DateTimeFormat("it", { dateStyle: "medium" }).format(otherYear));
  });

  it("uses a full absolute date for detailed absolute labels", () => {
    const detailed = describeHistoryDate(recent, absolute, "detailed", now);
    expect(detailed.primary).toBe(formatAbsoluteDate(recent));
    expect(detailed.secondary).toBeUndefined();
  });
});

describe("msUntilHistoryDateChange", () => {
  it.each([
    [0, 1_005],
    [SECOND - 1, 6],
    [MINUTE - 1, 6],
    [MINUTE, MINUTE + 5],
    [HOUR - 1, 6],
    [HOUR, HOUR + 5],
    [DAY - 1, 6],
    [DAY, DAY + 5],
  ])("waits to the next unit boundary at age %i ms", (age, expected) => {
    expect(msUntilHistoryDateChange(now - age, now)).toBe(expected);
  });
});
