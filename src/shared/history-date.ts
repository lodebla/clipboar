import type { HistoryDateFormat } from "./types";

/** The two shared settings that decide how history timestamps read. */
export interface HistoryDateDisplay {
  format: HistoryDateFormat;
  showAbsoluteInDetail: boolean;
}

/** `compact`: rows and cards with one short label; `detailed`: room for two. */
export type HistoryDateVariant = "compact" | "detailed";

export interface HistoryDateLabel {
  /** Always visible: "2 minuti fa", "2 min fa", "17:38", "6 ott 2026, 17:38". */
  primary: string;
  /** Detailed relative labels with the option on: the absolute date. */
  secondary?: string;
  /** Full absolute date for hover titles and screen readers. */
  title: string;
  /** Machine-readable `datetime` attribute. */
  iso: string;
}

export const DEFAULT_HISTORY_DATE_DISPLAY: Readonly<HistoryDateDisplay> = {
  format: "relative",
  showAbsoluteInDetail: true,
};

const LOCALE = "it";
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Largest unit first; the first unit the age reaches names it. */
const RELATIVE_UNITS: ReadonlyArray<[Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 365 * DAY],
  ["month", 30 * DAY],
  ["week", 7 * DAY],
  ["day", DAY],
  ["hour", HOUR],
  ["minute", MINUTE],
  ["second", SECOND],
];

const relativeLong = new Intl.RelativeTimeFormat(LOCALE, { numeric: "always" });
const relativeShort = new Intl.RelativeTimeFormat(LOCALE, {
  numeric: "always",
  style: "short",
});
const absoluteMedium = new Intl.DateTimeFormat(LOCALE, {
  dateStyle: "medium",
  timeStyle: "short",
});
const absoluteFull = new Intl.DateTimeFormat(LOCALE, {
  dateStyle: "full",
  timeStyle: "short",
});
const timeOnly = new Intl.DateTimeFormat(LOCALE, { timeStyle: "short" });
const dayMonth = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "short" });
const dayMonthYear = new Intl.DateTimeFormat(LOCALE, { dateStyle: "medium" });

/**
 * "1 secondo fa", "3 giorni fa" (`long`) or "1 sec. fa", "3 gg fa" (`short`).
 * Under one second, and for clock skew into the future, it reads "adesso".
 */
export function formatRelativeTime(
  timestamp: number,
  now: number,
  style: "long" | "short" = "long",
): string {
  const age = now - timestamp;
  if (!(age >= SECOND)) return "adesso";
  const [unit, size] =
    RELATIVE_UNITS.find(([, unitSize]) => age >= unitSize) ?? RELATIVE_UNITS[6];
  const formatter = style === "long" ? relativeLong : relativeShort;
  return formatter.format(-Math.floor(age / size), unit);
}

/** "6 ott 2026, 17:38". */
export function formatAbsoluteDate(timestamp: number): string {
  return absoluteMedium.format(timestamp);
}

/** Mail-style short absolute label: today "17:38", this year "6 ott", else "6 ott 2025". */
function formatCompactAbsolute(timestamp: number, now: number): string {
  const date = new Date(timestamp);
  const today = new Date(now);
  if (date.toDateString() === today.toDateString()) return timeOnly.format(date);
  return date.getFullYear() === today.getFullYear()
    ? dayMonth.format(date)
    : dayMonthYear.format(date);
}

export function describeHistoryDate(
  timestamp: number,
  display: HistoryDateDisplay,
  variant: HistoryDateVariant,
  now: number,
): HistoryDateLabel {
  const valid = Number.isFinite(timestamp);
  const iso = valid ? new Date(timestamp).toISOString() : "";
  if (!valid) return { primary: "", title: "", iso };
  const title = absoluteFull.format(timestamp);
  if (display.format === "absolute") {
    return {
      primary:
        variant === "compact"
          ? formatCompactAbsolute(timestamp, now)
          : formatAbsoluteDate(timestamp),
      title: `${title} (${formatRelativeTime(timestamp, now)})`,
      iso,
    };
  }
  if (variant === "compact") {
    return { primary: formatRelativeTime(timestamp, now, "short"), title, iso };
  }
  return {
    primary: formatRelativeTime(timestamp, now),
    ...(display.showAbsoluteInDetail
      ? { secondary: formatAbsoluteDate(timestamp) }
      : {}),
    title,
    iso,
  };
}

/**
 * Milliseconds until a relative label for `timestamp` can next change, so a
 * live label re-renders only at its own unit boundary (every second for
 * fresh clips, every minute, hour or day for older ones).
 */
export function msUntilHistoryDateChange(timestamp: number, now: number): number {
  const age = Math.max(0, now - timestamp);
  const unit = age < MINUTE ? SECOND : age < HOUR ? MINUTE : age < DAY ? HOUR : DAY;
  return unit - (age % unit) + 5;
}
