// @vitest-environment node
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  legacyHistoryPath,
  migrateLegacyHistory,
} from "../../../src-electron/install/profile-migration";
import type { ClipboardItem } from "../../../src/shared/types";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function home(legacy?: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kb-migration-"));
  roots.push(root);
  if (legacy !== undefined) {
    await mkdir(join(root, ".clipboard-manager"));
    await writeFile(legacyHistoryPath(root), legacy, "utf8");
  }
  return root;
}

const legacyItems: ClipboardItem[] = [
  {
    id: "old-1",
    type: "text",
    content: "legacy one",
    timestamp: 1_000,
    isPinned: true,
    source: "desktop",
  },
  {
    id: "old-2",
    type: "link",
    content: "https://example.org",
    timestamp: 2_000,
    isPinned: false,
    source: "extension",
  },
];

describe("legacy history migration", () => {
  it("does nothing without a legacy file", async () => {
    await expect(
      migrateLegacyHistory({
        homeDir: await home(),
        importItems: async () => 0,
      }),
    ).resolves.toEqual({
      status: "none",
    });
  });

  it("imports every clip, then keeps the legacy file as a timestamped backup, once", async () => {
    const root = await home(JSON.stringify(legacyItems));
    const imported: ClipboardItem[] = [];
    const importItems = async (items: ClipboardItem[]) => {
      imported.push(...items);
      return items.length;
    };
    const outcome = await migrateLegacyHistory({
      homeDir: root,
      importItems,
      now: () => new Date("2026-09-28T10:00:00.000Z"),
    });
    expect(outcome).toEqual({
      status: "migrated",
      imported: 2,
      backup: `${legacyHistoryPath(root)}.migrated-2026-09-28T10-00-00-000Z`,
    });
    expect(
      imported.map(({ content, isPinned }) => ({ content, isPinned })),
    ).toEqual([
      { content: "legacy one", isPinned: true },
      { content: "https://example.org", isPinned: false },
    ]);
    expect(await readdir(join(root, ".clipboard-manager"))).toEqual([
      "history.json.migrated-2026-09-28T10-00-00-000Z",
    ]);
    expect(
      JSON.parse(
        await readFile(
          outcome.status === "migrated" ? outcome.backup : "",
          "utf8",
        ),
      ),
    ).toEqual(legacyItems);
    // Next start: nothing left to migrate.
    await expect(
      migrateLegacyHistory({ homeDir: root, importItems }),
    ).resolves.toEqual({ status: "none" });
    expect(imported).toHaveLength(2);
  });

  it("leaves the legacy file in place when it is unreadable or the import is incomplete", async () => {
    const broken = await home("{not json");
    await expect(
      migrateLegacyHistory({ homeDir: broken, importItems: async () => 0 }),
    ).resolves.toEqual({
      status: "failed",
      code: "LEGACY_UNREADABLE",
    });
    await expect(readFile(legacyHistoryPath(broken), "utf8")).resolves.toBe(
      "{not json",
    );

    // Parseable but not a lossless clip list: never retired.
    for (const invalid of [JSON.stringify({ items: legacyItems }), JSON.stringify([...legacyItems, 42]), JSON.stringify([{ id: "x", type: "text", timestamp: 1 }])]) {
      const root = await home(invalid);
      await expect(migrateLegacyHistory({ homeDir: root, importItems: async (items) => items.length })).resolves.toEqual({
        status: "failed",
        code: "LEGACY_INVALID",
      });
      await expect(readFile(legacyHistoryPath(root), "utf8")).resolves.toBe(invalid);
    }

    const partial = await home(JSON.stringify(legacyItems));
    await expect(
      migrateLegacyHistory({ homeDir: partial, importItems: async () => 1 }),
    ).resolves.toEqual({
      status: "failed",
      code: "VERIFY_FAILED",
    });
    await expect(
      migrateLegacyHistory({
        homeDir: partial,
        importItems: async () => {
          throw new Error("PROFILE_LOCKED");
        },
      }),
    ).resolves.toEqual({ status: "failed", code: "IMPORT_FAILED" });
    await expect(readFile(legacyHistoryPath(partial), "utf8")).resolves.toBe(
      JSON.stringify(legacyItems),
    );
  });
});
