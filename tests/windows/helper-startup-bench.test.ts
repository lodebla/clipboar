// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parseTasklistRss, summarizeSamples } from "./helper-startup-bench";

describe("Windows helper benchmark reporting", () => {
  it("reports nearest-rank p50/p95 without dropping the cold first sample", () => {
    const samples = [100, 1, 3, 2, 4];
    expect(summarizeSamples(samples)).toEqual({ p50: 3, p95: 100, min: 1, max: 100 });
    expect(samples).toEqual([100, 1, 3, 2, 4]);
    expect(summarizeSamples([0])).toEqual({ p50: 0, p95: 0, min: 0, max: 0 });
    for (const invalid of [[], [-1], [NaN], [Infinity]]) {
      expect(() => summarizeSamples(invalid)).toThrow(/samples/);
    }
  });

  it.each(["1,234 K", "1.234 K", "1 234 K", "1\u00a0234 K"])("reads the exact helper's working set with localized grouping %s", (memory) => {
    expect(parseTasklistRss([
      '"unrelated.exe","5","Console","1","999 K"',
      `"clipboard-win-helper.exe","42","Console","1","${memory}"`,
    ].join("\r\n"), 42)).toBe(1_263_616);
  });

  it("never silently reports a missing helper's RSS as zero", () => {
    expect(() => parseTasklistRss('INFO: No tasks are running which match the specified criteria.', 42)).toThrow(/working-set/);
    expect(() => parseTasklistRss('"helper.exe","43","Console","1","123 K"', 42)).toThrow(/working-set/);
  });
});
