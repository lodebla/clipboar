// @vitest-environment node
import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  parseTasklistRss,
  resolveWinHelperPath,
  summarizeSamples,
} from "./helper-startup-bench";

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
  it("resolves the helper built into the Rust resource pipeline", () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-rust-helper-"));
    const helper = join(root, "dist", "win-helper", "clipboard-win-helper.exe");
    try {
      mkdirSync(dirname(helper), { recursive: true });
      writeFileSync(helper, "Rust helper");
      expect(resolveWinHelperPath({ root, env: {} })).toBe(helper);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts an installed resource or explicit helper override", () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-rust-helper-"));
    const resourceRoot = join(root, "installed");
    const packaged = join(
      resourceRoot,
      "ClipBoard Manager",
      "resources",
      "win-helper",
      "clipboard-win-helper.exe",
    );
    const override = join(root, "override.exe");
    try {
      mkdirSync(dirname(packaged), { recursive: true });
      writeFileSync(packaged, "packaged Rust helper");
      writeFileSync(override, "override Rust helper");
      expect(
        resolveWinHelperPath({
          root,
          env: { LOCALAPPDATA: resourceRoot },
        }),
      ).toBe(packaged);
      expect(resolveWinHelperPath({ root, env: {}, override })).toBe(override);
      expect(() =>
        resolveWinHelperPath({
          root,
          env: {},
          override: join(root, "missing.exe"),
        }),
      ).toThrow(/not a file/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
