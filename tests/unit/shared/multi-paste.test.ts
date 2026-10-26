import { describe, expect, it } from "vitest";
import { joinMultiPastePayloads, resolveMultiPasteText } from "../../../src/shared/multi-paste";
import type { HistoryPayload } from "../../../src/shared/history-repository";

describe("ordered multi-paste", () => {
  it.each([['newline', 'second\nfirst'], ['space', 'second first'], ['none', 'secondfirst']] as const)("joins full payloads with %s without sorting selection", async (separator, expected) => {
    const payloads: Record<string, HistoryPayload> = {
      first: { id: 'first', type: 'text', content: 'first' },
      second: { id: 'second', type: 'code', content: 'second' },
      image: { id: 'image', type: 'image', content: 'private image bytes' },
    };
    expect(await resolveMultiPasteText(['second', 'image', 'first'], async id => payloads[id]!, separator)).toBe(expected);
  });
  it("defaults to newline and excludes image payloads", () => {
    expect(joinMultiPastePayloads([{ id: 'a', type: 'image', content: 'image' }, { id: 'b', type: 'link', content: 'https://example.com' }])).toBe('https://example.com');
  });
  it("rejects missing or mismatched payloads rather than using summaries", async () => {
    await expect(resolveMultiPasteText(['missing'], async () => null)).rejects.toThrow();
    await expect(resolveMultiPasteText(['requested'], async () => ({ id: 'other', type: 'text', content: 'wrong' }))).rejects.toThrow();
  });
});
