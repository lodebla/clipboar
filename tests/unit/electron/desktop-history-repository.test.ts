import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_HISTORY_FILTERS } from "../../../src/shared/history-view";
import type { SharedSettings } from "../../../src/shared/desktop-settings";
import type { ClipboardItem } from "../../../src/shared/types";
import type { SyncOperation } from "../../../src/shared/sync-contracts";
import {
  createSyncReplicaState,
  mergeOperations,
} from "../../../src/shared/sync-merge";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import { createFileLayout } from "../../../src-electron/repository/file-layout";
import { TRIGRAM_ENGINE_VERSION } from "../../../src-bex/history-search-trigram";
import { SnippetTagConflictError } from "../../../src-electron/repository/types";
import type { DesktopThumbnailGenerator } from "../../../src-electron/repository/types";
import { clipIdFor, PLAIN_CLIP_ID_KEY } from "../../../src/shared/clip-identity";

const temporaryRoots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "desktop-history-repository-"));
  temporaryRoots.push(root);
  return root;
}

function item(
  id: string,
  overrides: Partial<ClipboardItem> = {},
): ClipboardItem {
  return {
    id,
    timestamp: Number(id.replace(/\D/g, "")) || 1,
    type: "text",
    content: `content-${id}`,
    isPinned: false,
    source: "desktop",
    ...overrides,
  };
}

function syncOperation(
  operationId: string,
  wallTime: number,
  kind: SyncOperation["kind"],
  targetId: string,
  body: unknown,
  actorId = "remote-actor",
): SyncOperation {
  return {
    schemaVersion: 1,
    operationId,
    actorId,
    clock: { wallTime, counter: 0, actorId },
    kind,
    targetId,
    encryptedBody: { mode: "none", body },
  };
}

async function readEnvelopeBody(path: string): Promise<any> {
  return JSON.parse(await readFile(path, "utf8")).body;
}

async function removePersistedFieldValues(
  root: string,
  generation: string,
): Promise<void> {
  const generationLayout = createFileLayout(root).generation(generation);
  const catalogEnvelope = JSON.parse(
    await readFile(generationLayout.catalog, "utf8"),
  );
  delete catalogEnvelope.body.fieldValues;
  const catalogBytes = `${JSON.stringify(catalogEnvelope, null, 2)}\n`;
  await writeFile(generationLayout.catalog, catalogBytes, "utf8");

  const marker = JSON.parse(await readFile(generationLayout.commit, "utf8"));
  marker.files.catalog = {
    sha256: createHash("sha256").update(catalogBytes).digest("hex"),
    byteLength: Buffer.byteLength(catalogBytes),
  };
  await writeFile(
    generationLayout.commit,
    `${JSON.stringify(marker, null, 2)}\n`,
    "utf8",
  );
}

async function rewriteLegacyDensityGeneration(
  root: string,
  generation: string,
  mode:
    | "legacy-only"
    | "older-legacy-register"
    | "newer-legacy-register",
): Promise<void> {
  const generationLayout = createFileLayout(root).generation(generation);
  const catalogEnvelope = JSON.parse(
    await readFile(generationLayout.catalog, "utf8"),
  );
  const settingsEnvelope = JSON.parse(
    await readFile(generationLayout.sharedSettings, "utf8"),
  );
  const catalog = catalogEnvelope.body;
  const settings = settingsEnvelope.body;
  const tooltipKey = "setting:tooltipDensity";
  const legacyKey = "setting:historyViewDensity";
  const tooltipClock = catalog.fieldClocks[tooltipKey];
  if (!tooltipClock) throw new Error("expected a persisted tooltip density clock");

  if (mode === "legacy-only") {
    const legacyValue = catalog.fieldValues[tooltipKey];
    delete catalog.fieldClocks[tooltipKey];
    delete catalog.fieldValues[tooltipKey];
    catalog.fieldClocks[legacyKey] = tooltipClock;
    catalog.fieldValues[legacyKey] = legacyValue;
    settings.historyViewDensity = settings.tooltipDensity;
    delete settings.tooltipDensity;
  } else {
    const legacyWins = mode === "newer-legacy-register";
    catalog.fieldClocks[legacyKey] = {
      ...tooltipClock,
      wallTime: tooltipClock.wallTime + (legacyWins ? 1 : -1),
    };
    catalog.fieldValues[legacyKey] = "compact";
    settings.historyViewDensity = "compact";
  }

  const catalogBytes = `${JSON.stringify(catalogEnvelope, null, 2)}\n`;
  const settingsBytes = `${JSON.stringify(settingsEnvelope, null, 2)}\n`;
  await writeFile(generationLayout.catalog, catalogBytes, "utf8");
  await writeFile(generationLayout.sharedSettings, settingsBytes, "utf8");
  const marker = JSON.parse(
    await readFile(generationLayout.commit, "utf8"),
  );
  marker.files.catalog = {
    sha256: createHash("sha256").update(catalogBytes).digest("hex"),
    byteLength: Buffer.byteLength(catalogBytes),
  };
  marker.files.sharedSettings = {
    sha256: createHash("sha256").update(settingsBytes).digest("hex"),
    byteLength: Buffer.byteLength(settingsBytes),
  };
  await writeFile(
    generationLayout.commit,
    `${JSON.stringify(marker, null, 2)}\n`,
    "utf8",
  );
}

async function rewritePreNewSharedSettingsGeneration(
  root: string,
  generation: string,
): Promise<void> {
  const generationLayout = createFileLayout(root).generation(generation);
  const catalogEnvelope = JSON.parse(
    await readFile(generationLayout.catalog, "utf8"),
  );
  const settingsEnvelope = JSON.parse(
    await readFile(generationLayout.sharedSettings, "utf8"),
  );
  const catalog = catalogEnvelope.body;
  const settings = settingsEnvelope.body;
  for (const field of [
    "armorySize",
    "dateFormat",
    "showAbsoluteDateInDetail",
    "linkPreviews",
  ]) {
    delete settings[field];
    delete catalog.fieldClocks[`setting:${field}`];
    if (catalog.fieldValues) delete catalog.fieldValues[`setting:${field}`];
  }

  const catalogBytes = `${JSON.stringify(catalogEnvelope, null, 2)}\n`;
  const settingsBytes = `${JSON.stringify(settingsEnvelope, null, 2)}\n`;
  await writeFile(generationLayout.catalog, catalogBytes, "utf8");
  await writeFile(generationLayout.sharedSettings, settingsBytes, "utf8");
  const marker = JSON.parse(
    await readFile(generationLayout.commit, "utf8"),
  );
  marker.files.catalog = {
    sha256: createHash("sha256").update(catalogBytes).digest("hex"),
    byteLength: Buffer.byteLength(catalogBytes),
  };
  marker.files.sharedSettings = {
    sha256: createHash("sha256").update(settingsBytes).digest("hex"),
    byteLength: Buffer.byteLength(settingsBytes),
  };
  await writeFile(
    generationLayout.commit,
    `${JSON.stringify(marker, null, 2)}\n`,
    "utf8",
  );
}

/** What a pre-split desktop logged: the old density key, still in its exported log. */
function legacyDensityOperation(): SyncOperation {
  return syncOperation(
    "legacy-density-detailed",
    200,
    "shared-setting-set",
    "shared-settings",
    { historyViewDensity: "detailed" },
  );
}

/** A repository root whose newest generation still carries the pre-split density register. */
async function createLegacyDensityRoot(actorId: string): Promise<string> {
  const root = await createRoot();
  const original = new FileDesktopHistoryRepository({
    actorId,
    root,
    profileId: `${actorId}-profile`,
  });
  await original.open();
  const commit = await original.applyOperations([legacyDensityOperation()]);
  await original.close();
  await rewriteLegacyDensityGeneration(root, commit.generation, "legacy-only");
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("FileDesktopHistoryRepository", () => {
  it("commits immutable generations and reopens their payloads", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      profileId: "profile-1",
      now: () => 1_000,
    });

    await expect(repository.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
      revisionVector: {},
    });

    const commit = await repository.transact([
      { type: "add", item: item("clip-1") },
    ]);
    expect(commit).toMatchObject({
      generation: "generation-2",
      revision: 1,
      mutation: { reason: "add", ids: ["clip-1"], revision: 1 },
    });
    expect(commit.operations).toHaveLength(1);
    await repository.close();

    const reopened = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-2",
      revision: 1,
    });
    await expect(reopened.getPayload("clip-1")).resolves.toEqual({
      id: "clip-1",
      type: "text",
      content: "content-clip-1",
    });
  });

  it("opens older shared-settings records with new defaults and rejects invalid updates", async () => {
    const root = await createRoot();
    const actorId = "pre-display-settings-profile";
    const original = new FileDesktopHistoryRepository({
      actorId,
      root,
      profileId: `${actorId}-profile`,
    });
    await original.open();
    await original.close();
    await rewritePreNewSharedSettingsGeneration(root, "generation-1");

    const reopened = new FileDesktopHistoryRepository({ actorId, root });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
    });
    expect(await reopened.getSharedSettings()).toMatchObject({
      armorySize: "standard",
      dateFormat: "relative",
      showAbsoluteDateInDetail: true,
      linkPreviews: false,
    });

    await expect(
      reopened.applyOperations([
        syncOperation(
          "invalid-armory-size",
          100,
          "shared-setting-set",
          "shared-settings",
          { armorySize: "huge" },
        ),
      ]),
    ).rejects.toThrow("Invalid shared setting armorySize");
    expect((await reopened.getSharedSettings()).armorySize).toBe("standard");
    await reopened.close();
  });

  it("resets a legacy density winner with a newer compact operation and leaves the log intact", async () => {
    const root = await createLegacyDensityRoot("legacy-density-desktop");

    // The wall clock lags the legacy register; the reset still has to outrank it.
    const reopened = new FileDesktopHistoryRepository({
      actorId: "legacy-density-desktop",
      root,
      now: () => 50,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-3",
    });
    expect(await reopened.getSharedSettings()).toMatchObject({
      tooltipDensity: "compact",
    });

    const resetClock = {
      wallTime: 200,
      counter: 1,
      actorId: "legacy-density-desktop",
    };
    const exported = await reopened.exportOperations({});
    expect(exported).toHaveLength(2);
    expect(exported[0]).toMatchObject(legacyDensityOperation());
    expect(exported[1]).toMatchObject({
      kind: "shared-setting-set",
      clock: resetClock,
      encryptedBody: { mode: "none", body: { tooltipDensity: "compact" } },
    });
    // A replica linked from that log ends where the desktop is.
    const replica = mergeOperations(createSyncReplicaState(), exported).state;
    expect(replica.sharedSettings.tooltipDensity).toBe("compact");
    expect(replica.registers.clocks["setting:tooltipDensity"]).toEqual(
      resetClock,
    );

    // The legacy keys left the persisted generation together with the reset.
    const generationLayout = createFileLayout(root).generation("generation-3");
    const catalog = await readEnvelopeBody(generationLayout.catalog);
    const settings = await readEnvelopeBody(generationLayout.sharedSettings);
    expect(catalog.fieldClocks["setting:tooltipDensity"]).toEqual(resetClock);
    expect(catalog.fieldValues["setting:tooltipDensity"]).toBe("compact");
    expect(catalog.fieldClocks["setting:historyViewDensity"]).toBeUndefined();
    expect(catalog.fieldValues["setting:historyViewDensity"]).toBeUndefined();
    expect(settings).toMatchObject({ tooltipDensity: "compact" });
    expect(settings.historyViewDensity).toBeUndefined();

    // An older legacy operation replayed later still loses to the reset.
    await reopened.applyOperations([
      syncOperation(
        "stale-legacy-density-clock-100",
        100,
        "shared-setting-set",
        "shared-settings",
        { historyViewDensity: "detailed" },
        "stale-legacy-desktop",
      ),
    ]);
    expect(await reopened.getSharedSettings()).toMatchObject({
      tooltipDensity: "compact",
    });
    await reopened.close();

    // Nothing is left to reset on the next open.
    const again = new FileDesktopHistoryRepository({
      actorId: "legacy-density-desktop",
      root,
      now: () => 50,
    });
    await again.open();
    expect(await again.exportOperations({})).toHaveLength(3);
    await again.close();
  });

  it.each(["before-current", "after-current-publication"] as const)(
    "records the density reset exactly once when the process dies at %s",
    async (failPoint) => {
      const root = await createLegacyDensityRoot("legacy-density-crash");
      const crashing = new FileDesktopHistoryRepository({
        actorId: "legacy-density-crash",
        root,
        now: () => 50,
        failPoint,
      });
      await expect(crashing.open()).rejects.toThrow(
        `injected crash at ${failPoint}`,
      );

      const recovered = new FileDesktopHistoryRepository({
        actorId: "legacy-density-crash",
        root,
        now: () => 50,
      });
      const { generation } = await recovered.open();
      expect(await recovered.getSharedSettings()).toMatchObject({
        tooltipDensity: "compact",
      });
      const exported = await recovered.exportOperations({});
      expect(exported).toHaveLength(2);
      expect(exported[1]).toMatchObject({
        encryptedBody: { mode: "none", body: { tooltipDensity: "compact" } },
      });
      const catalog = await readEnvelopeBody(
        createFileLayout(root).generation(generation).catalog,
      );
      expect(catalog.fieldClocks["setting:historyViewDensity"]).toBeUndefined();
      expect(catalog.fieldClocks["setting:tooltipDensity"]).toMatchObject({
        wallTime: 200,
        counter: 1,
      });
      await recovered.close();
    },
  );

  it("keeps callers that arrive during the density reset behind its commit", async () => {
    const root = await createLegacyDensityRoot("legacy-density-race");
    let concurrent: Promise<SharedSettings> | undefined;
    const repository: FileDesktopHistoryRepository = new FileDesktopHistoryRepository({
      actorId: "legacy-density-race",
      root,
      now: () => 50,
      onFailPoint: (point) => {
        if (point === "after-journal") {
          concurrent ??= repository.getSharedSettings();
        }
      },
    });

    await repository.open();

    expect((await concurrent)?.tooltipDensity).toBe("compact");
    await repository.close();
  });

  it("prefers a newer Tooltip register over a persisted legacy density register", async () => {
    const root = await createRoot();
    const original = new FileDesktopHistoryRepository({
      actorId: "legacy-density-precedence",
      root,
      profileId: "legacy-density-precedence-profile",
    });
    await original.open();
    const originalCommit = await original.applyOperations([
      syncOperation(
        "tooltip-density-clock-200",
        200,
        "shared-setting-set",
        "shared-settings",
        { tooltipDensity: "detailed" },
      ),
    ]);
    await original.close();
    await rewriteLegacyDensityGeneration(
      root,
      originalCommit.generation,
      "older-legacy-register",
    );

    const reopened = new FileDesktopHistoryRepository({
      actorId: "legacy-density-precedence",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: originalCommit.generation,
    });
    expect(await reopened.getSharedSettings()).toMatchObject({
      tooltipDensity: "detailed",
    });
    expect(await reopened.exportOperations({})).toHaveLength(1);
    const committed = await reopened.transact([
      { type: "add", item: item("clip-after-density-precedence") },
    ]);
    const generationLayout = createFileLayout(root).generation(
      committed.generation,
    );
    const catalog = await readEnvelopeBody(generationLayout.catalog);
    const settings = await readEnvelopeBody(generationLayout.sharedSettings);
    expect(catalog.fieldClocks["setting:tooltipDensity"]).toEqual({
      wallTime: 200,
      counter: 0,
      actorId: "remote-actor",
    });
    expect(catalog.fieldValues["setting:tooltipDensity"]).toBe("detailed");
    expect(catalog.fieldClocks["setting:historyViewDensity"]).toBeUndefined();
    expect(catalog.fieldValues["setting:historyViewDensity"]).toBeUndefined();
    expect(settings.historyViewDensity).toBeUndefined();
    await reopened.close();
  });
  it("uses the newer legacy register when it wins the density clock comparison", async () => {
    const root = await createRoot();
    const original = new FileDesktopHistoryRepository({
      actorId: "legacy-density-register-wins",
      root,
      profileId: "legacy-density-register-wins-profile",
    });
    await original.open();
    const originalCommit = await original.applyOperations([
      syncOperation(
        "tooltip-density-clock-200",
        200,
        "shared-setting-set",
        "shared-settings",
        { tooltipDensity: "detailed" },
      ),
    ]);
    await original.close();
    await rewriteLegacyDensityGeneration(
      root,
      originalCommit.generation,
      "newer-legacy-register",
    );

    const reopened = new FileDesktopHistoryRepository({
      actorId: "legacy-density-register-wins",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: originalCommit.generation,
    });
    expect(await reopened.getSharedSettings()).toMatchObject({
      tooltipDensity: "compact",
    });
    expect(await reopened.exportOperations({})).toHaveLength(1);
    const committed = await reopened.transact([
      { type: "add", item: item("clip-after-newer-legacy-density") },
    ]);
    const generationLayout = createFileLayout(root).generation(
      committed.generation,
    );
    const catalog = await readEnvelopeBody(generationLayout.catalog);
    expect(catalog.fieldClocks["setting:tooltipDensity"]).toEqual({
      wallTime: 201,
      counter: 0,
      actorId: "remote-actor",
    });
    expect(catalog.fieldValues["setting:tooltipDensity"]).toBe("compact");
    expect(catalog.fieldClocks["setting:historyViewDensity"]).toBeUndefined();
    expect(catalog.fieldValues["setting:historyViewDensity"]).toBeUndefined();
    await reopened.close();
  });
  it("rejects modified legacy density data before applying persisted migration", async () => {
    const root = await createRoot();
    const original = new FileDesktopHistoryRepository({
      actorId: "legacy-density-integrity",
      root,
      profileId: "legacy-density-integrity-profile",
    });
    await original.open();
    const commit = await original.applyOperations([
      syncOperation(
        "tooltip-density-clock-200",
        200,
        "shared-setting-set",
        "shared-settings",
        { tooltipDensity: "detailed" },
      ),
    ]);
    await original.close();
    await rewriteLegacyDensityGeneration(root, commit.generation, "legacy-only");

    const generationLayout = createFileLayout(root).generation(commit.generation);
    const catalogEnvelope = JSON.parse(
      await readFile(generationLayout.catalog, "utf8"),
    );
    catalogEnvelope.body.fieldClocks["setting:historyViewDensity"].wallTime = 201;
    await writeFile(
      generationLayout.catalog,
      `${JSON.stringify(catalogEnvelope, null, 2)}\n`,
      "utf8",
    );

    const reopened = new FileDesktopHistoryRepository({
      actorId: "legacy-density-integrity",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
    });
    await reopened.close();
  });

  it("does not let an in-flight open republish state after close", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "close-race-device",
      root,
      profileId: "close-race-profile",
    });

    const opening = repository.open();
    await repository.close();
    await opening;
    await rm(root, { recursive: true, force: true });

    await expect(repository.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    await expect(
      readFile(createFileLayout(root).current, "utf8"),
    ).resolves.toBe("generation-1\n");
  });

  it("orders opaque item ids independently from the host locale", async () => {
    const repository = new FileDesktopHistoryRepository({
      actorId: "ordering-device",
      root: await createRoot(),
      profileId: "ordering-profile",
    });
    await repository.open();
    await repository.transact([
      { type: "add", item: item("ä", { timestamp: 10 }) },
      { type: "add", item: item("z", { timestamp: 10 }) },
    ]);

    expect(
      (await repository.getCatalogSnapshot()).entries.map(({ id }) => id),
    ).toEqual(["z", "ä"]);
  });

  it("migrates persisted catalogs that predate field value registers", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "legacy-device",
      root,
      profileId: "legacy-profile",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("legacy") }]);
    const assignment = await repository.transact([
      {
        type: "assign-slot",
        slot: 1,
        itemId: "legacy",
        replace: false,
      },
    ]);
    await repository.close();
    await removePersistedFieldValues(root, assignment.generation);

    const reopened = new FileDesktopHistoryRepository({
      actorId: "legacy-device",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: assignment.generation,
      revision: assignment.revision,
    });
    expect((await reopened.getCatalogSnapshot()).entries[0]).toMatchObject({
      id: "legacy",
      isPinned: true,
    });
    const migrated = await reopened.transact([
      { type: "remove-slot", slot: 1 },
    ]);
    await expect(
      readEnvelopeBody(
        createFileLayout(root).generation(migrated.generation).quickSlots,
      ),
    ).resolves.toEqual([]);
  });

  it("deduplicates normalized content and serves bounded history queries", async () => {
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root: await createRoot(),
      profileId: "profile-1",
      now: () => 2_000,
      deduplicateContent: true,
    });
    await repository.open();
    await repository.transact([
      { type: "add", item: item("old", { content: "same\r\n" }) },
    ]);
    await repository.transact([
      {
        type: "add",
        item: item("new", { timestamp: 20, content: " same\n" }),
      },
    ]);

    await expect(repository.getPayload("old")).resolves.toBeNull();
    const page = await repository.query({
      clientId: "test",
      token: 7,
      query: "same",
      category: "all",
      filters: DEFAULT_HISTORY_FILTERS,
      offset: 0,
      limit: 10,
    });
    expect(page).toMatchObject({
      success: true,
      token: 7,
      hasMore: false,
      reset: false,
    });
    expect(page.items.map(({ id }) => id)).toEqual(["new"]);
    expect(page.items[0]).not.toHaveProperty("content");
  });

  it("keeps deduplication optional and exports convergent removals", async () => {
    const disabled = new FileDesktopHistoryRepository({
      actorId: "disabled-device",
      root: await createRoot(),
    });
    await disabled.open();
    await disabled.transact([
      { type: "add", item: item("disabled-old", { content: "same" }) },
    ]);
    await disabled.transact([
      { type: "add", item: item("disabled-new", { content: "same" }) },
    ]);
    expect(
      (await disabled.getCatalogSnapshot()).entries.map(({ id }) => id).sort(),
    ).toEqual(["disabled-new", "disabled-old"]);

    const source = new FileDesktopHistoryRepository({
      actorId: "source-device",
      root: await createRoot(),
      profileId: "dedup-profile",
      deduplicateContent: true,
    });
    const target = new FileDesktopHistoryRepository({
      actorId: "target-device",
      root: await createRoot(),
      profileId: "dedup-profile",
      deduplicateContent: true,
    });
    await source.open();
    await target.open();
    const initial = await source.transact([
      { type: "add", item: item("old", { content: "same" }) },
    ]);
    await target.applyOperations(initial.operations);
    const replacement = await source.transact([
      { type: "add", item: item("new", { content: "same" }) },
    ]);
    await target.applyOperations(replacement.operations);

    expect(replacement.operations.map(({ kind }) => kind)).toEqual([
      "clip-delete",
      "clip-upsert",
    ]);
    await expect(target.getPayload("old")).resolves.toBeNull();
    await expect(target.getPayload("new")).resolves.toMatchObject({
      content: "same",
    });
  });

  it("supports metadata, slot, delete, and opaque undo transactions", async () => {
    let nextId = 0;
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root: await createRoot(),
      profileId: "profile-1",
      now: () => 10_000,
      createId: () => `generated-${++nextId}`,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("code-1", {
          type: "code",
          content: "const value = 1",
          language: "javascript",
        }),
      },
      { type: "add", item: item("text-1") },
    ]);
    await repository.transact([
      { type: "set-pinned", id: "code-1", isPinned: true },
      { type: "set-language", id: "code-1", language: "typescript" },
      {
        type: "assign-slot",
        slot: 1,
        itemId: "code-1",
        replace: false,
      },
    ]);

    await expect(
      repository.transact([
        {
          type: "assign-slot",
          slot: 1,
          itemId: "text-1",
          replace: false,
        },
      ]),
    ).rejects.toThrow("occupied");
    await repository.transact([
      {
        type: "assign-slot",
        slot: 1,
        itemId: "text-1",
        replace: true,
      },
    ]);

    const deleted = await repository.transact([
      { type: "delete", ids: ["code-1"] },
    ]);
    expect(deleted.mutation.undoToken).toBeTruthy();
    expect(deleted.mutation).not.toHaveProperty("content");
    await expect(repository.getPayload("code-1")).resolves.toBeNull();

    await repository.transact([
      { type: "restore", undoToken: deleted.mutation.undoToken! },
    ]);
    await expect(repository.getPayload("code-1")).resolves.toMatchObject({
      content: "const value = 1",
    });
    const page = await repository.query({
      clientId: "test",
      token: 1,
      query: "",
      category: "all",
      filters: DEFAULT_HISTORY_FILTERS,
      offset: 0,
      limit: 10,
    });
    expect(page.items.find(({ id }) => id === "code-1")).toMatchObject({
      isPinned: true,
      language: "typescript",
    });
  });

  it("persists bounded previews with their link clips and drops them on sync deletion", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "preview-device",
      root,
      profileId: "preview-profile",
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("preview-clip", {
          type: "link",
          content: "https://example.com/story",
        }),
      },
    ]);
    const preview = {
      url: "https://example.com/story",
      title: "Saved preview title",
      siteName: "Example",
    };
    await expect(
      repository.saveLinkPreview("preview-clip", preview),
    ).resolves.toBe(true);
    await expect(repository.getLinkPreview("preview-clip")).resolves.toEqual(
      preview,
    );
    await expect(
      repository.saveLinkPreview("preview-clip", {
        ...preview,
        title: "x".repeat(301),
      }),
    ).resolves.toBe(false);
    await repository.close();

    const reopened = new FileDesktopHistoryRepository({
      actorId: "preview-device",
      root,
    });
    await reopened.open();
    await expect(reopened.getLinkPreview("preview-clip")).resolves.toEqual(
      preview,
    );

    const deleted = await reopened.transact([
      { type: "delete", ids: ["preview-clip"] },
    ]);
    const deletedCatalog = await readEnvelopeBody(
      createFileLayout(root).generation(deleted.generation).catalog,
    );
    expect(deletedCatalog.linkPreviewRevisions).not.toHaveProperty(
      "preview-clip",
    );
    await expect(reopened.getLinkPreview("preview-clip")).resolves.toBeNull();
    await expect(
      readdir(join(createFileLayout(root).linkPreviewObjects, "preview-clip")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await reopened.transact([
      { type: "restore", undoToken: deleted.mutation.undoToken! },
    ]);
    await expect(reopened.getLinkPreview("preview-clip")).resolves.toBeNull();

    await reopened.applyOperations([
      syncOperation(
        "remote-preview-delete",
        Date.now() + 1_000_000,
        "clip-delete",
        "preview-clip",
        { deleted: true },
      ),
    ]);
    await expect(reopened.getLinkPreview("preview-clip")).resolves.toBeNull();
    await expect(
      readdir(join(createFileLayout(root).linkPreviewObjects, "preview-clip")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await reopened.close();
  });

  it("converges the pin side effect of Quick Slot assignment", async () => {
    const local = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root: await createRoot(),
      profileId: "desktop-actor",
      now: () => 40_000,
    });
    await local.open();
    await local.transact([{ type: "add", item: item("slotted") }]);
    await local.transact([
      {
        type: "assign-slot",
        slot: 1,
        itemId: "slotted",
        replace: false,
      },
    ]);

    const remote = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root: await createRoot(),
      profileId: "browser-profile",
    });
    await remote.open();
    await remote.applyOperations(await local.exportOperations({}));
    const page = await remote.query({
      clientId: "remote",
      token: 0,
      query: "",
      category: "all",
      filters: DEFAULT_HISTORY_FILTERS,
      offset: 0,
      limit: 10,
    });
    expect(page.items.find(({ id }) => id === "slotted")).toMatchObject({
      isPinned: true,
    });
  });

  it("does not resurrect a displaced Quick Slot assignment", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "slot-device",
      root,
      profileId: "slot-profile",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("moving") }]);
    await repository.transact([
      { type: "assign-slot", slot: 1, itemId: "moving", replace: false },
    ]);
    const moved = await repository.transact([
      { type: "assign-slot", slot: 2, itemId: "moving", replace: false },
    ]);
    expect(moved.operations.map(({ kind }) => kind)).toContain("slot-remove");
    const removed = await repository.transact([
      { type: "remove-slot", slot: 2 },
    ]);
    await expect(
      readEnvelopeBody(
        createFileLayout(root).generation(removed.generation).quickSlots,
      ),
    ).resolves.toEqual([]);
  });

  it("rejects distinct operations that reuse one actor clock", async () => {
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root: await createRoot(),
      profileId: "desktop-profile",
    });
    await repository.open();
    const clock = { wallTime: 60_000, counter: 0, actorId: "browser-actor" };
    const first: SyncOperation = {
      schemaVersion: 1,
      operationId: "clock-operation-1",
      actorId: "browser-actor",
      clock,
      kind: "clip-upsert",
      targetId: "clock-1",
      encryptedBody: { mode: "none", body: { item: item("clock-1") } },
    };
    const second: SyncOperation = {
      ...first,
      operationId: "clock-operation-2",
      targetId: "clock-2",
      encryptedBody: { mode: "none", body: { item: item("clock-2") } },
    };

    await expect(repository.applyOperations([first, second])).rejects.toThrow(
      "actor clock",
    );
    await expect(repository.getPayload("clock-1")).resolves.toBeNull();
    await expect(repository.getPayload("clock-2")).resolves.toBeNull();
  });

  it("exports unseen operations and applies validated plain operations once", async () => {
    const repository = new FileDesktopHistoryRepository({
      actorId: "desktop-device",
      root: await createRoot(),
      profileId: "desktop-actor",
      now: () => 50_000,
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("local-1") }]);

    const exported = await repository.exportOperations({});
    expect(exported).toHaveLength(1);
    await expect(
      repository.exportOperations({
        "desktop-device": {
          wallTime: exported[0]!.clock.wallTime,
          counter: exported[0]!.clock.counter,
        },
      }),
    ).resolves.toEqual([]);

    const remoteItem = item("remote-1", {
      timestamp: 60,
      content: "from remote",
      source: "extension",
    });
    const operation: SyncOperation = {
      schemaVersion: 1,
      operationId: "remote-operation-1",
      actorId: "browser-actor",
      clock: { wallTime: 60_000, counter: 0, actorId: "browser-actor" },
      kind: "clip-upsert",
      targetId: remoteItem.id,
      encryptedBody: { mode: "none", body: { item: remoteItem } },
    };

    const applied = await repository.applyOperations([operation, operation]);
    expect(applied.mutation).toMatchObject({
      reason: "native-sync",
      ids: ["remote-1"],
    });
    await expect(repository.getPayload("remote-1")).resolves.toMatchObject({
      content: "from remote",
    });
    const revision = applied.revision;
    const duplicate = await repository.applyOperations([operation]);
    expect(duplicate.revision).toBe(revision);
    expect(duplicate.operations).toEqual([]);
  });

  it("pages exported operations in clock order", async () => {
    let now = 1_000;
    const repository = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "paged-export-profile",
      actorId: "desktop-device",
      now: () => (now += 10),
    });
    await repository.open();
    for (const id of ["page-1", "page-2", "page-3"]) {
      await repository.transact([{ type: "add", item: item(id) }]);
    }
    const all = await repository.exportOperations({});
    const page = await repository.exportOperations({}, 2);
    expect(page).toEqual(all.slice(0, 2));
    const next = page.at(-1)!.clock;
    await expect(
      repository.exportOperations({ [next.actorId]: { wallTime: next.wallTime, counter: next.counter } }, 2),
    ).resolves.toEqual(all.slice(2, 4));
  });

  it("synchronizes opaque item identifiers without normalization", async () => {
    const source = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "opaque-sync-profile",
      actorId: "source-device",
      now: () => 70_000,
    });
    const target = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "opaque-sync-profile",
      actorId: "target-device",
      now: () => 70_000,
    });
    await source.open();
    await target.open();

    const opaqueId = " clip-with-spaces ";
    const commit = await source.transact([
      { type: "add", item: item(opaqueId) },
    ]);
    await target.applyOperations(commit.operations);

    await expect(target.getPayload(opaqueId)).resolves.toMatchObject({
      id: opaqueId,
      content: `content-${opaqueId}`,
    });
  });

  it("preserves surrounding whitespace in local actor identifiers", async () => {
    const actorId = " actor-with-spaces ";
    const repository = new FileDesktopHistoryRepository({
      root: await createRoot(),
      actorId,
    });
    await repository.open();
    const commit = await repository.transact([
      { type: "add", item: item("opaque-actor-item") },
    ]);

    expect(commit.operations[0]?.actorId).toBe(actorId);
    expect(
      Object.hasOwn((await repository.open()).revisionVector, actorId),
    ).toBe(true);
  });

  it("preserves opaque item and actor identifiers across reopen", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "opaque-profile",
      actorId: "__proto__",
      now: () => 100,
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("__proto__") }]);

    await expect(repository.getPayload("__proto__")).resolves.toMatchObject({
      content: "content-__proto__",
    });
    const vector = (await repository.open()).revisionVector;
    expect(Object.hasOwn(vector, "__proto__")).toBe(true);
    await repository.close();

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "__proto__",
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-2",
      revision: 1,
    });
    await expect(reopened.getPayload("__proto__")).resolves.toMatchObject({
      content: "content-__proto__",
    });
  });

  it("keeps actors distinct and advances local HLC past observed clocks", async () => {
    let desktopNow = 1_000;
    let browserNow = 1_000;
    const desktop = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "shared-profile",
      actorId: "desktop-device",
      now: () => desktopNow,
    });
    const browser = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "shared-profile",
      actorId: "browser-device",
      now: () => browserNow,
    });
    await desktop.open();
    await browser.open();
    const desktopInitial = await desktop.transact([
      { type: "add", item: item("desktop-item") },
    ]);
    const browserInitial = await browser.transact([
      { type: "add", item: item("browser-item") },
    ]);
    await expect(
      browser.applyOperations(desktopInitial.operations),
    ).resolves.toBeDefined();
    await expect(
      desktop.applyOperations(browserInitial.operations),
    ).resolves.toBeDefined();

    browserNow = 100_000;
    const remote = await browser.transact([
      { type: "add", item: item("clock-item") },
      { type: "set-pinned", id: "clock-item", isPinned: true },
    ]);
    await desktop.applyOperations(remote.operations);
    desktopNow = 1_000;
    const localOverride = await desktop.transact([
      { type: "set-pinned", id: "clock-item", isPinned: false },
    ]);
    expect(localOverride.operations[0]!.clock).toMatchObject({
      actorId: "desktop-device",
      wallTime: 100_000,
    });
    expect(localOverride.operations[0]!.clock.counter).toBeGreaterThan(0);
    await browser.applyOperations(localOverride.operations);
    expect(
      (await desktop.getCatalogSnapshot()).entries.find(
        ({ id }) => id === "clock-item",
      )?.isPinned,
    ).toBe(false);
    expect(
      (await browser.getCatalogSnapshot()).entries.find(
        ({ id }) => id === "clock-item",
      )?.isPinned,
    ).toBe(false);
  });

  it("materializes metadata, settings, and pending slots independent of delivery order", async () => {
    const firstRoot = await createRoot();
    const secondRoot = await createRoot();
    const first = new FileDesktopHistoryRepository({
      root: firstRoot,
      profileId: "ordered-profile",
      actorId: "desktop-first",
    });
    const second = new FileDesktopHistoryRepository({
      root: secondRoot,
      profileId: "ordered-profile",
      actorId: "desktop-second",
    });
    await first.open();
    await second.open();
    const upsert = syncOperation(
      "ordered-upsert",
      10,
      "clip-upsert",
      "ordered",
      { item: item("ordered") },
    );
    const pin = syncOperation("ordered-pin", 20, "pin-set", "ordered", {
      isPinned: true,
    });
    const language = syncOperation(
      "ordered-language",
      21,
      "language-set",
      "ordered",
      { language: "typescript" },
    );
    const slot = syncOperation("ordered-slot", 22, "slot-assign", "1", {
      slot: 1,
      itemId: "ordered",
    });

    await first.applyOperations([slot, language, pin]);
    await first.applyOperations([upsert]);
    await second.applyOperations([slot, pin, upsert, language]);
    const firstEntry = (await first.getCatalogSnapshot()).entries[0];
    const secondEntry = (await second.getCatalogSnapshot()).entries[0];
    expect(firstEntry).toMatchObject({
      isPinned: true,
      language: "typescript",
    });
    expect(secondEntry).toMatchObject({
      isPinned: true,
      language: "typescript",
    });

    const firstGeneration = (await first.open()).generation;
    const secondGeneration = (await second.open()).generation;
    const firstSlots = await readEnvelopeBody(
      createFileLayout(firstRoot).generation(firstGeneration).quickSlots,
    );
    const secondSlots = await readEnvelopeBody(
      createFileLayout(secondRoot).generation(secondGeneration).quickSlots,
    );
    expect(firstSlots).toEqual([{ slot: 1, itemId: "ordered" }]);
    expect(secondSlots).toEqual(firstSlots);

    const invalid = syncOperation(
      "invalid-setting",
      100,
      "shared-setting-set",
      "shared-settings",
      { historyLimit: "invalid" },
    );
    await expect(first.applyOperations([invalid])).rejects.toThrow(
      "Invalid shared setting historyLimit",
    );
    const valid = syncOperation(
      "valid-setting",
      90,
      "shared-setting-set",
      "shared-settings",
      { historyLimit: 100 },
    );
    const validCommit = await first.applyOperations([valid]);
    const settings = await readEnvelopeBody(
      createFileLayout(firstRoot).generation(validCommit.generation)
        .sharedSettings,
    );
    expect(settings.historyLimit).toBe(100);
  });

  it("lets newer upserts replace older metadata regardless of delivery", async () => {
    const first = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "metadata-profile",
      actorId: "metadata-first",
    });
    const second = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "metadata-profile",
      actorId: "metadata-second",
    });
    await first.open();
    await second.open();

    const pin = syncOperation("older-pin", 10, "pin-set", "metadata", {
      isPinned: true,
    });
    const language = syncOperation(
      "older-language",
      11,
      "language-set",
      "metadata",
      { language: "javascript" },
    );
    const upsert = syncOperation(
      "newer-upsert",
      20,
      "clip-upsert",
      "metadata",
      { item: item("metadata", { isPinned: false, language: "typescript" }) },
    );

    await first.applyOperations([pin, language]);
    await first.applyOperations([upsert]);
    await second.applyOperations([upsert]);
    await second.applyOperations([language, pin]);

    const firstEntry = (await first.getCatalogSnapshot()).entries[0];
    const secondEntry = (await second.getCatalogSnapshot()).entries[0];
    expect(firstEntry).toMatchObject({
      isPinned: false,
      language: "typescript",
    });
    expect(secondEntry).toEqual(firstEntry);
  });

  it("uses the slot clock for the pin side effect on every replica", async () => {
    const local = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "slot-clock-profile",
      actorId: "a-local",
      now: () => 20,
    });
    const remote = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "slot-clock-profile",
      actorId: "remote",
    });
    await local.open();
    await remote.open();
    await local.transact([{ type: "add", item: item("clocked-slot") }]);
    const assignment = await local.transact([
      {
        type: "assign-slot",
        slot: 1,
        itemId: "clocked-slot",
        replace: false,
      },
    ]);
    await remote.applyOperations(await local.exportOperations({}));

    const pinClock = assignment.operations.find(
      ({ kind }) => kind === "pin-set",
    )!.clock;
    const concurrent = syncOperation(
      "concurrent-unpin",
      pinClock.wallTime,
      "pin-set",
      "clocked-slot",
      { isPinned: false },
      "z-concurrent",
    );
    concurrent.clock.counter = pinClock.counter;
    await local.applyOperations([concurrent]);
    await remote.applyOperations([concurrent]);

    expect((await local.getCatalogSnapshot()).entries[0]?.isPinned).toBe(true);
    expect((await remote.getCatalogSnapshot()).entries[0]?.isPinned).toBe(true);
  });

  it("does not restore a Quick Slot tombstoned by item deletion", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "delete-slot-profile",
      actorId: "delete-slot-device",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("deleted-slot") }]);
    await repository.transact([
      {
        type: "assign-slot",
        slot: 1,
        itemId: "deleted-slot",
        replace: false,
      },
    ]);
    const deleted = await repository.transact([
      { type: "delete", ids: ["deleted-slot"] },
    ]);
    expect(deleted.operations.map(({ kind }) => kind)).toContain("slot-remove");
    const restored = await repository.transact([
      { type: "restore", undoToken: deleted.mutation.undoToken! },
    ]);
    await expect(
      readEnvelopeBody(
        createFileLayout(root).generation(restored.generation).quickSlots,
      ),
    ).resolves.toEqual([]);
  });

  it("delete-all clears clips committed after the request was issued, and Undo restores them", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "clear-profile",
      actorId: "clear-device",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("before-clear") }]);
    // A capture queued ahead of the clear, not known to the caller.
    const capture = repository.transact([{ type: "add", item: item("late-capture") }]);
    const cleared = await repository.transact([{ type: "delete", ids: [], all: true }]);
    await capture;
    expect(new Set(cleared.mutation.ids)).toEqual(new Set(["before-clear", "late-capture"]));
    await expect(repository.getCatalogSnapshot()).resolves.toMatchObject({ entries: [] });
    await repository.transact([{ type: "restore", undoToken: cleared.mutation.undoToken! }]);
    await expect(repository.getPayload("late-capture")).resolves.toBeTruthy();
    await expect(repository.getPayload("before-clear")).resolves.toBeTruthy();
  });

  it("returns the current transaction Undo token and preserves pending payloads", async () => {
    let now = 10;
    let sequence = 0;
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "undo-profile",
      actorId: "undo-device",
      now: () => now,
      createId: () => `undo-${++sequence}`,
    });
    await repository.open();
    await repository.transact([
      { type: "add", item: item("same", { content: "old" }) },
    ]);
    now = 20;
    const firstDelete = await repository.transact([
      { type: "delete", ids: ["same"] },
    ]);
    await repository.applyOperations([
      syncOperation("remote-new", 30, "clip-upsert", "same", {
        item: item("same", { content: "new" }),
      }),
    ]);
    now = 40;
    const secondDelete = await repository.transact([
      { type: "delete", ids: ["same"] },
    ]);
    expect(secondDelete.mutation.undoToken).not.toBe(
      firstDelete.mutation.undoToken,
    );
    await repository.transact([
      { type: "restore", undoToken: secondDelete.mutation.undoToken! },
    ]);
    await expect(repository.getPayload("same")).resolves.toMatchObject({
      content: "new",
    });

    await repository.transact([
      { type: "add", item: item("batch-a") },
      { type: "add", item: item("batch-b") },
    ]);
    const batchedDelete = await repository.transact([
      { type: "delete", ids: ["batch-a"] },
      { type: "delete", ids: ["batch-b"] },
    ]);
    await repository.transact([
      { type: "restore", undoToken: batchedDelete.mutation.undoToken! },
    ]);
    await expect(repository.getPayload("batch-a")).resolves.toBeTruthy();
    await expect(repository.getPayload("batch-b")).resolves.toBeTruthy();

    await repository.transact([
      { type: "add", item: item("re-added", { content: "old" }) },
    ]);
    const reAdded = await repository.transact([
      { type: "delete", ids: ["re-added"] },
      { type: "add", item: item("re-added", { content: "new" }) },
    ]);
    expect(reAdded.mutation).not.toHaveProperty("undoToken");
    await expect(repository.getPayload("re-added")).resolves.toMatchObject({
      content: "new",
    });

    const transientDelete = await repository.transact([
      { type: "add", item: item("transient") },
      { type: "delete", ids: ["transient"] },
    ]);
    await repository.transact([
      { type: "restore", undoToken: transientDelete.mutation.undoToken! },
    ]);
    await repository.close();
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "undo-device",
    });
    await reopened.open();
    await expect(reopened.getPayload("transient")).resolves.toMatchObject({
      content: "content-transient",
    });
  });
  it("reindexes the payload revision restored by an older Undo token", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "undo-search-profile",
      actorId: "undo-search-device",
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("same-search-id", { content: "older payload" }),
      },
    ]);
    const deleted = await repository.transact([
      { type: "delete", ids: ["same-search-id"] },
    ]);
    await repository.transact([
      {
        type: "add",
        item: item("same-search-id", { content: "newer payload" }),
      },
    ]);

    const restored = await repository.transact([
      { type: "restore", undoToken: deleted.mutation.undoToken! },
    ]);
    const layout = createFileLayout(root);
    const index = await readEnvelopeBody(
      layout.derivedIndex(TRIGRAM_ENGINE_VERSION, restored.generation),
    );
    expect(index.documents).toEqual([
      expect.objectContaining({
        id: "same-search-id",
        fullText: "older payload",
      }),
    ]);

    await repository.close();
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "undo-search-device",
    });
    await reopened.open();
    await expect(reopened.getPayload("same-search-id")).resolves.toMatchObject({
      content: "older payload",
    });
    const reopenedIndex = await readEnvelopeBody(
      layout.derivedIndex(TRIGRAM_ENGINE_VERSION, restored.generation),
    );
    expect(reopenedIndex.documents[0]?.fullText).toBe("older payload");
  });
  it("clears thumbnail references when Undo restores a text payload", async () => {
    const root = await createRoot();
    const thumbnailGenerator = {
      maxWidth: 32,
      maxHeight: 32,
      async generate(
        payload: { id: string; content: string },
        mediaRevision: number,
      ) {
        const dataUrl = `data:image/png;base64,${Buffer.from(
          `thumbnail:${payload.content}`,
        ).toString("base64")}`;
        return {
          id: payload.id,
          dataUrl,
          width: 1,
          height: 1,
          format: "image/png" as const,
          byteLength: Buffer.byteLength(dataUrl),
          mediaRevision,
        };
      },
    };
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "undo-thumbnail-profile",
      actorId: "undo-thumbnail-device",
      thumbnailGenerator,
    });
    await repository.open();
    await repository.transact([
      { type: "add", item: item("same-thumbnail-id", { content: "text" }) },
    ]);
    const deleted = await repository.transact([
      { type: "delete", ids: ["same-thumbnail-id"] },
    ]);
    await repository.transact([
      {
        type: "add",
        item: item("same-thumbnail-id", {
          type: "image",
          content: "data:image/png;base64,AA==",
        }),
      },
    ]);

    await repository.transact([
      { type: "restore", undoToken: deleted.mutation.undoToken! },
    ]);
    await expect(
      repository.getPayload("same-thumbnail-id"),
    ).resolves.toMatchObject({
      type: "text",
    });
    await expect(
      repository.getThumbnail("same-thumbnail-id"),
    ).resolves.toBeNull();

    await repository.close();
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "undo-thumbnail-device",
      thumbnailGenerator,
    });
    await reopened.open();
    await expect(
      reopened.getThumbnail("same-thumbnail-id"),
    ).resolves.toBeNull();
  });

  it("stores operation bodies outside catalogs for durable export", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "operation-storage-profile",
      actorId: "operation-storage-device",
    });
    await repository.open();
    const content = `private-original-${"x".repeat(600)}`;
    const commit = await repository.transact([
      { type: "add", item: item("operation-storage", { content }) },
    ]);
    await repository.close();

    const layout = createFileLayout(root);
    const catalog = await readFile(
      layout.generation(commit.generation).catalog,
      "utf8",
    );
    expect(catalog).not.toContain(content);

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "operation-storage-device",
    });
    await reopened.open();
    const exported = await reopened.exportOperations({});
    expect(exported).toHaveLength(1);
    expect(exported[0]?.encryptedBody).toEqual({
      mode: "none",
      body: { item: item("operation-storage", { content }) },
    });
  });
  it("retains only the current generation and two predecessors", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "retention-profile",
      actorId: "retention-device",
    });
    await repository.open();
    for (let index = 1; index <= 6; index += 1) {
      await repository.transact([
        { type: "add", item: item(`retained-${index}`) },
      ]);
    }
    await repository.close();

    const layout = createFileLayout(root);
    await expect(
      readdir(layout.generations).then((entries) => entries.sort()),
    ).resolves.toEqual(["generation-5", "generation-6", "generation-7"]);
    await expect(
      readdir(join(layout.derivedSearch, TRIGRAM_ENGINE_VERSION)).then((entries) =>
        entries.sort(),
      ),
    ).resolves.toEqual([
      "generation-5.envelope",
      "generation-6.envelope",
      "generation-7.envelope",
    ]);

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "retention-device",
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-7",
      revision: 6,
    });
    await expect(reopened.getPayload("retained-1")).resolves.toBeTruthy();
  });
  it("ignores an oversized non-canonical generation directory", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "large-generation-profile",
      actorId: "large-generation-device",
    });
    await repository.open();

    const layout = createFileLayout(root);
    await mkdir(join(layout.generations, `generation-${"9".repeat(200)}`));

    await expect(
      repository.transact([
        { type: "add", item: item("large-generation-item") },
      ]),
    ).resolves.toMatchObject({ generation: "generation-2", revision: 1 });
    await expect(
      repository.transact([{ type: "add", item: item("successor-item") }]),
    ).resolves.toMatchObject({ generation: "generation-3", revision: 2 });
    await repository.close();

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "large-generation-device",
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-3",
      revision: 2,
    });
    await expect(
      reopened.getPayload("large-generation-item"),
    ).resolves.toBeTruthy();
    await expect(reopened.getPayload("successor-item")).resolves.toBeTruthy();
  });
  it("preserves metadata and Quick Slot assignment when replacing a duplicate", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "dedup-metadata-profile",
      actorId: "dedup-metadata-device",
      deduplicateContent: true,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("dedup-old", {
          content: "same content",
          isPinned: true,
          language: "typescript",
          customCategory: "important",
          exclusiveCategory: "work",
          sourceContext: { domain: "example.test", pageTitle: "Example" },
        }),
      },
    ]);
    await repository.transact([
      { type: "assign-slot", slot: 1, itemId: "dedup-old", replace: false },
    ]);
    const replacement = await repository.transact([
      { type: "add", item: item("dedup-new", { content: "same content" }) },
    ]);

    expect((await repository.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({
        id: "dedup-new",
        isPinned: true,
        language: "typescript",
        customCategory: "important",
        exclusiveCategory: "work",
        sourceContext: { domain: "example.test", pageTitle: "Example" },
      }),
    ]);
    await expect(
      readEnvelopeBody(
        createFileLayout(root).generation(replacement.generation).quickSlots,
      ),
    ).resolves.toEqual([{ slot: 1, itemId: "dedup-new" }]);
  });
  it("rejects an explicitly blank profile identifier", async () => {
    const root = await createRoot();
    expect(
      () =>
        new FileDesktopHistoryRepository({
          root,
          profileId: "   ",
          actorId: "profile-validation-device",
        }),
    ).toThrow("Repository profile id is required when provided");
  });

  it("rebuilds a derived index whose document digest no longer matches", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "search-integrity-profile",
      actorId: "search-integrity-device",
    });
    await repository.open();
    const commit = await repository.transact([
      {
        type: "add",
        item: item("search-integrity", { content: "legitimate content" }),
      },
    ]);
    await repository.close();

    const layout = createFileLayout(root);
    const indexPath = layout.derivedIndex(TRIGRAM_ENGINE_VERSION, commit.generation);
    const envelope = JSON.parse(await readFile(indexPath, "utf8"));
    envelope.body.documents[0].fullText = "forged-search-token";
    await writeFile(indexPath, `${JSON.stringify(envelope)}\n`, "utf8");

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "search-integrity-device",
    });
    await reopened.open();
    const forged = await reopened.query({
      clientId: "search-integrity",
      token: 1,
      query: "forged-search-token",
      category: "all",
      filters: DEFAULT_HISTORY_FILTERS,
      offset: 0,
      limit: 10,
    });
    const legitimate = await reopened.query({
      clientId: "search-integrity",
      token: 2,
      query: "legitimate content",
      category: "all",
      filters: DEFAULT_HISTORY_FILTERS,
      offset: 0,
      limit: 10,
    });

    expect(forged.items).toEqual([]);
    expect(legitimate.items.map(({ id }) => id)).toEqual(["search-integrity"]);
  });
});

describe("FileDesktopHistoryRepository clip features", () => {
  const thumbnailGenerator: DesktopThumbnailGenerator = {
    maxWidth: 32,
    maxHeight: 32,
    async generate(payload, mediaRevision) {
      const dataUrl = `data:image/png;base64,${Buffer.from(
        `thumbnail:${payload.content}`,
      ).toString("base64")}`;
      return {
        id: payload.id,
        dataUrl,
        width: 1,
        height: 1,
        format: "image/png",
        byteLength: Buffer.byteLength(dataUrl),
        mediaRevision,
      };
    },
  };
  const image = "data:image/png;base64,AA==";

  async function featureRepository(actorId: string) {
    const repository = new FileDesktopHistoryRepository({
      root: await createRoot(),
      actorId,
      profileId: `${actorId}-profile`,
      thumbnailGenerator,
    });
    await repository.open();
    return repository;
  }

  it("stores image-file previews by clip id without putting image bytes into payloads", async () => {
    const repository = await featureRepository("file-preview");
    const files = [{ path: "C:\\foto.png", name: "foto.png", size: 10, extension: "png", preview: { kind: "image" as const } }];
    await repository.transact([{ type: "add", item: item("file-preview-1", {
      type: "file", content: files[0]!.path, files,
    }) }]);
    expect(await repository.getThumbnail("file-preview-1")).toMatchObject({ id: "file-preview-1", format: "image/png" });
    expect(await repository.getPayload("file-preview-1")).toMatchObject({ content: "C:\\foto.png", files });
    await repository.close();
  });

  function search(query: string, token: number) {
    return {
      clientId: "clip-features",
      token,
      query,
      category: "all" as const,
      filters: DEFAULT_HISTORY_FILTERS,
      offset: 0,
      limit: 20,
    };
  }

  it("stores OCR text without moving the image and makes it searchable", async () => {
    const repository = await featureRepository("ocr-device");
    await repository.transact([
      {
        type: "add",
        item: item("image-1", { type: "image", content: image, timestamp: 10 }),
      },
      { type: "add", item: item("text-2", { timestamp: 20 }) },
    ]);
    const before = (await repository.getCatalogSnapshot()).entries.map(
      ({ id, timestamp }) => [id, timestamp],
    );

    const commit = await repository.setOcrText("image-1", "Fattura numero 4471");

    expect(commit.mutation).toMatchObject({
      reason: "update-ocr",
      ids: ["image-1"],
    });
    expect(commit.operations.map(({ kind }) => kind)).toEqual(["ocr-set"]);
    const after = await repository.getCatalogSnapshot();
    expect(after.entries.map(({ id, timestamp }) => [id, timestamp])).toEqual(
      before,
    );
    expect(after.entries.find(({ id }) => id === "image-1")?.ocrText).toBe(
      "Fattura numero 4471",
    );
    const page = await repository.query(search("4471", 1));
    expect(page.items.map(({ id }) => id)).toEqual(["image-1"]);
    await expect(repository.setOcrText("text-2", "testo")).rejects.toThrow(
      "OCR text requires an image clip",
    );
    await expect(
      repository.setOcrText("image-1", "x".repeat(20_001)),
    ).rejects.toThrow("Invalid OCR text");
    await repository.close();
  });

  it("edits a clip into a content-derived id that keeps its metadata, and Undo restores it", async () => {
    const repository = await featureRepository("edit-device");
    const sourceApp = {
      name: "Editor",
      executable: "/usr/bin/editor",
      windowTitle: "notes.txt",
    };
    const takenId = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "taken");
    await repository.transact([
      {
        type: "add",
        item: item("clip-5", {
          content: "draft text",
          timestamp: 50,
          sourceApp,
          customCategory: "Lavoro",
        }),
      },
      { type: "add", item: item("clip-9", { timestamp: 90 }) },
      { type: "add", item: item(takenId, { content: "taken", timestamp: 1 }) },
    ]);
    await repository.transact([
      { type: "assign-slot", slot: 3, itemId: "clip-5", replace: false },
    ]);
    await repository.setSnippetTag("clip-5", "Firma");

    const commit = await repository.replaceItemContent("clip-5", "final text");

    const editedId = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "final text");
    expect(commit.mutation).toMatchObject({
      reason: "replace-content",
      replacement: { from: "clip-5", to: editedId },
    });
    expect(commit.mutation.ids).toEqual(
      expect.arrayContaining(["clip-5", editedId]),
    );
    // Quick Slots follow the edit through the replacement successor.
    expect(commit.operations.map(({ kind }) => kind)).toEqual(["clip-replace"]);
    const edited = await repository.getCatalogSnapshot();
    expect(edited.entries.map(({ id }) => id)).toEqual([
      editedId,
      "clip-9",
      takenId,
    ]);
    expect(edited.entries[0]).toMatchObject({
      timestamp: 50,
      isPinned: true,
      snippetTag: "firma",
      sourceApp,
      customCategory: "Lavoro",
    });
    await expect(repository.getPayload(editedId)).resolves.toMatchObject({
      content: "final text",
    });
    await expect(repository.getPayload("clip-5")).resolves.toBeNull();
    await expect(repository.getQuickSlots()).resolves.toEqual([
      { slot: 3, itemId: editedId },
    ]);
    await expect(repository.getItemBySnippetTag("FIRMA")).resolves.toMatchObject(
      { id: editedId, content: "final text" },
    );
    const unchanged = await repository.replaceItemContent(editedId, "final text");
    expect(unchanged.mutation.ids).toEqual([]);
    expect(unchanged.revision).toBe(commit.revision);
    await expect(
      repository.replaceItemContent("clip-9", "taken"),
    ).rejects.toThrow("Replacement content matches another clip");

    const undone = await repository.transact([
      { type: "restore", undoToken: commit.mutation.undoToken! },
    ]);

    expect(undone.mutation).toMatchObject({
      reason: "restore",
      replacement: { from: editedId, to: "clip-5" },
    });
    const restored = await repository.getCatalogSnapshot();
    expect(restored.entries.map(({ id }) => id)).toEqual([
      "clip-5",
      "clip-9",
      takenId,
    ]);
    expect(restored.entries[0]).toMatchObject({
      timestamp: 50,
      isPinned: true,
      snippetTag: "firma",
      sourceApp,
    });
    await expect(repository.getPayload("clip-5")).resolves.toMatchObject({
      content: "draft text",
    });
    await expect(repository.getPayload(editedId)).resolves.toBeNull();
    await expect(repository.getQuickSlots()).resolves.toEqual([
      { slot: 3, itemId: "clip-5" },
    ]);

    // A replica fed the same operation log converges on the restored clip.
    const replica = await featureRepository("edit-replica");
    await replica.applyOperations(await repository.exportOperations({}));
    const replicated = await replica.getCatalogSnapshot();
    expect(
      replicated.entries.map(({ id, snippetTag }) => [id, snippetTag]),
    ).toEqual([
      ["clip-5", "firma"],
      ["clip-9", undefined],
      [takenId, undefined],
    ]);
    await expect(replica.getQuickSlots()).resolves.toEqual([
      { slot: 3, itemId: "clip-5" },
    ]);
    await replica.close();
    await repository.close();
  });

  it("updates a same-id edit in place and restores the previous payload", async () => {
    const repository = await featureRepository("in-place-device");
    const id = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "hello world");
    await repository.transact([
      { type: "add", item: item("lineage-root", { content: "draft", timestamp: 7 }) },
    ]);
    await repository.replaceItemContent("lineage-root", "hello world");

    const commit = await repository.replaceItemContent(id, "hello world ");

    expect(commit.mutation.replacement).toEqual({ from: id, to: id });
    expect(commit.operations).toMatchObject([{ kind: "clip-replace", encryptedBody: { body: { fromId: id, lineage: { rootId: "lineage-root", generation: null } } } }]);
    await expect(repository.getPayload(id)).resolves.toMatchObject({
      content: "hello world ",
    });
    const undo = await repository.transact([
      { type: "restore", undoToken: commit.mutation.undoToken! },
    ]);
    expect(undo.operations).toMatchObject([{ kind: "clip-replace", encryptedBody: { body: { fromId: id, lineage: { rootId: "lineage-root", generation: null } } } }]);
    await expect(repository.getPayload(id)).resolves.toMatchObject({
      content: "hello world",
    });
    expect((await repository.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({ id, timestamp: 7 }),
    ]);
    await repository.close();
  });

  it("rejects whitespace-only replacement content without changing history", async () => {
    const repository = await featureRepository("blank-edit");
    await repository.transact([{ type: "add", item: item("original") }]);
    const before = await repository.getCatalogSnapshot();
    await expect(repository.replaceItemContent("original", " \r\n\t ")).rejects.toThrow("Invalid clip content");
    expect(await repository.getCatalogSnapshot()).toEqual(before);
    await repository.close();
  });

  it("keeps equal-timestamp edit position through sync, reopening and Undo, then drops it on recapture", async () => {
    const repository = await featureRepository("position-device");
    await repository.transact(["a", "b", "c"].map(id => ({ type: "add" as const, item: item(id, { timestamp: 5 }) })));
    const edit = await repository.replaceItemContent("b", "edited");
    const editedId = edit.mutation.replacement!.to;
    expect((await repository.getCatalogSnapshot()).entries.map(entry => entry.id)).toEqual(["a", editedId, "c"]);
    expect((await repository.getCatalogSnapshot()).entries[1]?.positionId).toBe("b");
    const replica = await featureRepository("position-replica");
    await replica.applyOperations(await repository.exportOperations({}));
    await replica.close();
    await replica.open();
    expect((await replica.getCatalogSnapshot()).entries.map(entry => entry.id)).toEqual(["a", editedId, "c"]);
    await repository.transact([{ type: "restore", undoToken: edit.mutation.undoToken! }]);
    expect((await repository.getCatalogSnapshot()).entries.map(entry => entry.id)).toEqual(["a", "b", "c"]);
    expect((await repository.getCatalogSnapshot()).entries[1]?.positionId).toBeUndefined();
    await replica.transact([{ type: "add", item: item(editedId, { content: "edited", timestamp: 6 }) }]);
    expect((await replica.getCatalogSnapshot()).entries[0]?.positionId).toBeUndefined();
    await replica.close();
    await repository.close();
  });

  it("validates snippet tags and keeps each one on a single clip", async () => {
    const repository = await featureRepository("snippet-device");
    await repository.transact([
      { type: "add", item: item("clip-1") },
      { type: "add", item: item("clip-2") },
      { type: "add", item: item("image-3", { type: "image", content: image }) },
    ]);

    const commit = await repository.setSnippetTag("clip-1", "Saluti-Mail");

    expect(commit.mutation).toMatchObject({
      reason: "update-snippet",
      ids: ["clip-1"],
    });
    expect(commit.operations.map(({ kind }) => kind)).toEqual(["snippet-set"]);
    await expect(
      repository.getItemBySnippetTag("saluti-mail"),
    ).resolves.toMatchObject({ id: "clip-1", snippetTag: "saluti-mail" });
    for (const invalid of [
      " saluti",
      "saluti--mail",
      "saluti_mail",
      "-saluti",
      "a".repeat(33),
      "",
    ]) {
      await expect(repository.setSnippetTag("clip-2", invalid)).rejects.toThrow(
        "Invalid snippet tag",
      );
    }
    await expect(
      repository.setSnippetTag("clip-2", "SALUTI-MAIL"),
    ).rejects.toBeInstanceOf(SnippetTagConflictError);
    await expect(
      repository.transact([
        { type: "add", item: item("clip-4", { snippetTag: "saluti-mail" }) },
      ]),
    ).rejects.toBeInstanceOf(SnippetTagConflictError);
    await expect(repository.setSnippetTag("image-3", "immagine")).rejects.toThrow(
      "Snippet tags require a text clip",
    );

    await repository.setSnippetTag("clip-1", null);
    await expect(repository.getItemBySnippetTag("saluti-mail")).resolves.toBeNull();
    await repository.setSnippetTag("clip-2", "saluti-mail");
    await expect(
      repository.getItemBySnippetTag("saluti-mail"),
    ).resolves.toMatchObject({ id: "clip-2" });
    await repository.close();
  });

  it("converges concurrent remote snippet tags on the newest writer in any order", async () => {
    const base = [
      syncOperation("up-a", 1, "clip-upsert", "clip-a", { item: item("clip-a") }),
      syncOperation("up-b", 2, "clip-upsert", "clip-b", { item: item("clip-b") }),
    ];
    const older = syncOperation(
      "tag-a",
      10,
      "snippet-set",
      "clip-a",
      { snippetTag: "firma" },
      "actor-a",
    );
    const newer = syncOperation(
      "tag-b",
      20,
      "snippet-set",
      "clip-b",
      { snippetTag: "firma" },
      "actor-b",
    );
    for (const order of [
      [older, newer],
      [newer, older],
    ]) {
      const replica = await featureRepository(`snippet-${order[0]!.operationId}`);
      await replica.applyOperations(base);
      for (const operation of order) await replica.applyOperations([operation]);

      const tags = (await replica.getCatalogSnapshot()).entries
        .map(({ id, snippetTag }) => [id, snippetTag])
        .sort();
      expect(tags).toEqual([
        ["clip-a", undefined],
        ["clip-b", "firma"],
      ]);
      // The register of the older writer survives and takes over once free.
      await replica.applyOperations([
        syncOperation(
          "untag-b",
          30,
          "snippet-set",
          "clip-b",
          { snippetTag: null },
          "actor-b",
        ),
      ]);
      await expect(replica.getItemBySnippetTag("firma")).resolves.toMatchObject({
        id: "clip-a",
      });
      await replica.close();
    }
  });
});
