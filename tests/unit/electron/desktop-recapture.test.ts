import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import type { ClipboardItem } from "../../../src/shared/types";
const roots: string[] = [];
async function repository(actorId: string, deduplicateContent = false) {
  const root = await mkdtemp(join(tmpdir(), "desktop-recapture-"));
  roots.push(root);
  return new FileDesktopHistoryRepository({
    root,
    actorId,
    profileId: "profile",
    deduplicateContent,
  });
}
const clip: ClipboardItem = {
  id: "canonical",
  type: "text",
  content: "recaptured text",
  timestamp: 1,
  isPinned: true,
  source: "desktop",
  language: "typescript",
  customCategory: "notes",
  exclusiveCategory: "notes",
  sourceContext: { domain: "example.org", pageTitle: "source title" },
};
async function slots(repo: FileDesktopHistoryRepository) {
  const { generation } = await repo.open();
  return JSON.parse(
    await readFile(repo.layout.generation(generation).quickSlots, "utf8"),
  ).body;
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
it("preserves same-ID metadata and slot through recapture, export, and reopen", async () => {
  const repo = await repository("a");
  const initial = await repo.transact([
    { type: "add", item: clip },
    { type: "assign-slot", slot: 2, itemId: clip.id, replace: false },
  ]);
  const replica = await repository("b");
  await replica.applyOperations(initial.operations);
  const recapture = await repo.transact([
    {
      type: "add",
      item: {
        id: clip.id,
        type: clip.type,
        content: clip.content,
        timestamp: 2,
        isPinned: false,
        source: "desktop",
      },
    },
  ]);
  expect((await repo.getCatalogSnapshot()).entries[0]).toMatchObject({
    id: clip.id,
    isPinned: true,
    language: clip.language,
    customCategory: clip.customCategory,
    exclusiveCategory: clip.exclusiveCategory,
    sourceContext: clip.sourceContext,
  });
  expect(await slots(repo)).toEqual([{ slot: 2, itemId: clip.id }]);
  expect(recapture.operations.map((operation) => operation.kind)).toEqual([
    "clip-upsert",
  ]);
  await replica.applyOperations(
    await repo.exportOperations((await replica.open()).revisionVector),
  );
  expect((await replica.getCatalogSnapshot()).entries).toEqual(
    (await repo.getCatalogSnapshot()).entries,
  );
  expect(await slots(replica)).toEqual(await slots(repo));
  const generation = recapture.generation;
  await repo.close();
  expect((await repo.open()).generation).toBe(generation);
  expect(await repo.getPayload(clip.id)).toMatchObject({
    content: clip.content,
  });
});
it("keeps the same-ID slot instead of stealing a cross-ID duplicate slot", async () => {
  const repo = await repository("a", true);
  await repo.transact([
    { type: "add", item: clip },
    { type: "assign-slot", slot: 2, itemId: clip.id, replace: false },
    {
      type: "add",
      item: {
        ...clip,
        id: "duplicate",
        content: "different content",
        language: "python",
        customCategory: "other",
        exclusiveCategory: "other",
        sourceContext: { domain: "other.example", pageTitle: "Duplicate" },
      },
    },
    { type: "assign-slot", slot: 4, itemId: "duplicate", replace: false },
  ]);
  const commit = await repo.transact([
    {
      type: "add",
      item: {
        id: clip.id,
        type: clip.type,
        content: "different content",
        timestamp: 3,
        isPinned: false,
        source: "desktop",
      },
    },
  ]);
  expect(await slots(repo)).toEqual([{ slot: 2, itemId: clip.id }]);
  expect((await repo.getCatalogSnapshot()).entries).toEqual([
    expect.objectContaining({
      id: clip.id,
      language: clip.language,
      isPinned: true,
      customCategory: clip.customCategory,
      exclusiveCategory: clip.exclusiveCategory,
      sourceContext: clip.sourceContext,
    }),
  ]);
  expect(
    commit.operations
      .filter((operation) => operation.kind.startsWith("slot-"))
      .map((operation) => [operation.kind, operation.targetId]),
  ).toEqual([["slot-remove", "4"]]);
  await repo.close();
  expect((await repo.open()).generation).toBe(commit.generation);
  expect(await repo.getPayload(clip.id)).toMatchObject({
    content: "different content",
  });
  expect(await repo.getPayload("duplicate")).toBeNull();
  const replica = await repository("b");
  await replica.applyOperations(await repo.exportOperations({}));
  expect((await replica.getCatalogSnapshot()).entries).toEqual(
    (await repo.getCatalogSnapshot()).entries,
  );
  expect(await slots(replica)).toEqual([{ slot: 2, itemId: clip.id }]);
});
