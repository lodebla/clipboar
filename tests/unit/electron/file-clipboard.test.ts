// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { areFilesAvailable } from "../../../src-electron/clipboard/file-clipboard";

describe("file reference availability", () => {
  it("requires every exact path and observes deletion without cached metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "kb-files-"));
    try {
      const path = join(root, "città  report.txt ");
      await writeFile(path, "fixture");
      const entry = { path, name: "città  report.txt ", size: 7, extension: "txt" };
      expect(await areFilesAvailable([entry])).toBe(true);
      expect(await areFilesAvailable([entry, { ...entry, path: path.trim() }])).toBe(false);
      await rm(path);
      expect(await areFilesAvailable([entry])).toBe(false);
      expect(await areFilesAvailable([])).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
