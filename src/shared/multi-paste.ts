import type { HistoryPayload } from "./history-repository";
import type { MultiPasteSeparator } from "./types";

const SEPARATORS: Record<MultiPasteSeparator, string> = { newline: "\n", space: " ", none: "" };

export function joinMultiPastePayloads(payloads: readonly HistoryPayload[], separator: MultiPasteSeparator = "newline"): string {
  return payloads.filter(payload => payload.type !== "image").map(payload => payload.content).join(SEPARATORS[separator]);
}

export async function resolveMultiPasteText(ids: readonly string[], load: (id: string) => Promise<HistoryPayload | null | undefined>, separator: MultiPasteSeparator = "newline"): Promise<string> {
  const payloads = await Promise.all(ids.map(async id => {
    const payload = await load(id);
    if (!payload || payload.id !== id) throw new Error("Clip unavailable");
    return payload;
  }));
  return joinMultiPastePayloads(payloads, separator);
}
