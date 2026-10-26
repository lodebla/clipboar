import { describe, expect, it } from "vitest";
import {
  createBenchmarkDatasets,
  percentile,
} from "../../../scripts/benchmark-history-search";

describe("history search benchmark harness", () => {
  it("builds deterministic production-shaped reference datasets", () => {
    const first = createBenchmarkDatasets({ scale: 0.01 });
    const second = createBenchmarkDatasets({ scale: 0.01 });

    expect(first).toEqual(second);
    expect(first.short).toHaveLength(100);
    expect(first.long).toHaveLength(20);
    expect(first.worst).toHaveLength(5);
    expect(first.mixed.filter((item) => item.type === "image")).toHaveLength(2);
  });

  it("reports nearest-rank percentiles used by the acceptance gates", () => {
    expect(percentile([1, 2, 3, 4, 100], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 100], 0.95)).toBe(100);
  });
});
