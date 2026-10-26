import { mkdtemp, readdir, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureDurableDirectory,
  writeAtomicFile,
} from "../../../src-electron/repository/atomic-file";
import { createFileLayout } from "../../../src-electron/repository/file-layout";

const temporaryRoots: string[] = [];

async function createTemporaryRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "desktop-atomic-file-"));
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("writeAtomicFile", () => {
  it("creates nested directories when Windows mkdir returns a device path", async () => {
    const root = await createTemporaryRoot();
    const directory = join(root, "generations", "generation-1");

    await expect(ensureDurableDirectory(directory)).resolves.toBeUndefined();
    await expect(readdir(directory)).resolves.toEqual([]);
  });

  it("keeps opaque IDs distinct on case-insensitive Windows filesystems", async () => {
    const layout = createFileLayout(await createTemporaryRoot());
    const upper = layout.clipObject("Clip", "generation-1");
    const lower = layout.clipObject("clip", "generation-1");

    expect(upper.toLocaleLowerCase()).not.toBe(lower.toLocaleLowerCase());
  });

  it("keeps unpaired surrogates distinct from valid Unicode", async () => {
    const layout = createFileLayout(await createTemporaryRoot());
    const unpairedSurrogate = layout.clipObject("\ud800", "generation-1");
    const replacementCharacter = layout.clipObject("\ufffd", "generation-1");

    expect(unpairedSurrogate.toLocaleLowerCase()).not.toBe(
      replacementCharacter.toLocaleLowerCase(),
    );
  });

  it("bounds filesystem segments for long opaque IDs", async () => {
    const layout = createFileLayout(await createTemporaryRoot());
    const first = layout.clipObject("A".repeat(100), "generation-1");
    const second = layout.clipObject(`${"A".repeat(99)}B`, "generation-1");
    const firstSegment = basename(dirname(first));
    const secondSegment = basename(dirname(second));

    expect(firstSegment.length).toBeLessThanOrEqual(120);
    expect(secondSegment.length).toBeLessThanOrEqual(120);
    expect(firstSegment).not.toBe(secondSegment);
    await expect(
      writeAtomicFile(first, Buffer.from("payload")),
    ).resolves.toBeUndefined();
  });

  it("replaces an existing destination and leaves no sibling temporary files", async () => {
    const root = await createTemporaryRoot();
    const destination = join(root, "nested", "catalog.envelope");
    await mkdir(dirname(destination), { recursive: true });

    await writeAtomicFile(destination, Buffer.from("first generation"));
    expect(await readFile(destination, "utf8")).toBe("first generation");

    await writeAtomicFile(destination, Buffer.from("second generation"));

    expect(await readFile(destination, "utf8")).toBe("second generation");
    await expect(readdir(dirname(destination))).resolves.toEqual([
      "catalog.envelope",
    ]);
  });
});
