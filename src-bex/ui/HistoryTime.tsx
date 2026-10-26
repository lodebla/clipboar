import { h } from "preact";
import { useEffect, useState } from "preact/hooks";
import {
  describeHistoryDate,
  msUntilHistoryDateChange,
  type HistoryDateDisplay,
  type HistoryDateVariant,
} from "../../src/shared/history-date";

export interface HistoryTimeProps {
  timestamp: number;
  display: HistoryDateDisplay;
  variant: HistoryDateVariant;
  class?: string;
}

/**
 * Live timestamp label. A relative label re-renders only when its own text
 * can change (every second for fresh clips, then every minute, hour, day).
 */
export function HistoryTime({ timestamp, display, variant, class: className }: HistoryTimeProps) {
  const [, setTick] = useState(0);
  const now = Date.now();
  useEffect(() => {
    const timer = setTimeout(
      () => setTick((tick) => tick + 1),
      msUntilHistoryDateChange(timestamp, now),
    );
    return () => clearTimeout(timer);
  });
  const label = describeHistoryDate(timestamp, display, variant, now);
  return (
    <time
      class={`history-time${className ? ` ${className}` : ""}`}
      dateTime={label.iso}
      title={label.title}
    >
      {label.primary}
      {label.secondary && <span class="history-time__absolute">{label.secondary}</span>}
    </time>
  );
}

export const HISTORY_TIME_CSS = `
  .history-time {
    display: inline-flex;
    align-items: baseline;
    gap: 6px;
    min-width: 0;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .history-time__absolute { opacity: 0.72; }
  .history-time__absolute::before { content: "·"; margin-right: 6px; }
`;
