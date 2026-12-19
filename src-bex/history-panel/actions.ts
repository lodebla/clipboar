import type { HistorySummary } from "../../src/shared/history-query";
import type { MultiPasteSeparator } from "../../src/shared/types";

export type TooltipItem = HistorySummary & { content: string; suggested?: boolean };

export type ActionOutcome = "done" | "copied-only" | "failed" | "handled";

export interface HistoryActions {
  paste(item: TooltipItem): Promise<ActionOutcome>;
  copy(item: TooltipItem): Promise<ActionOutcome>;
  copyMany(items: TooltipItem[], separator?: MultiPasteSeparator): Promise<ActionOutcome>;
  pasteMany(items: TooltipItem[], separator?: MultiPasteSeparator): Promise<ActionOutcome>;
  openLink(item: TooltipItem): Promise<ActionOutcome>;
}
