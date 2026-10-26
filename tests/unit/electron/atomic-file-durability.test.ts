import { dirname, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const filesystem = vi.hoisted(() => {
  const syncedDirectories: string[] = [];
  return {
    syncedDirectories,
    mkdir: vi.fn(async (path: string) => path),
    open: vi.fn(async (path: string, flags: string) => {
      if (flags === "r") {
        return {
          async sync() {
            syncedDirectories.push(path);
          },
          async close() {},
        };
      }
      return {
        async writeFile() {},
        async sync() {},
        async close() {},
      };
    }),
    rename: vi.fn(async () => undefined),
    unlink: vi.fn(async () => undefined),
  };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const replacements = {
    mkdir: filesystem.mkdir,
    open: filesystem.open,
    rename: filesystem.rename,
    unlink: filesystem.unlink,
  };
  return {
    ...actual,
    default: { ...(actual.default as object), ...replacements },
    ...replacements,
  };
});

import { writeAtomicFile } from "../../../src-electron/repository/atomic-file";

describe("writeAtomicFile directory durability", () => {
  it("syncs the parent that publishes a newly created destination directory", async () => {
    const parent = dirname("/repo/generations/generation-2/catalog.envelope");
    await writeAtomicFile(
      "/repo/generations/generation-2/catalog.envelope",
      Buffer.from("catalog"),
    );

    expect(filesystem.syncedDirectories).toEqual([
      dirname(resolve(parent)),
      parent,
    ]);
  });
});
