import {
  access,
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ClipboardItem } from "../../../src/shared/types";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import { createFileLayout } from "../../../src-electron/repository/file-layout";
import type {
  DesktopThumbnailGenerator,
  RepositoryFailPoint,
} from "../../../src-electron/repository/types";
import { recordRecovery } from "../../../src-electron/repository/recovery";
import { TRIGRAM_ENGINE_VERSION } from "../../../src-bex/history-search-trigram";

const temporaryRoots: string[] = [];
const thumbnailGenerator: DesktopThumbnailGenerator = {
  maxWidth: 320,
  maxHeight: 240,
  async generate(payload, mediaRevision) {
    const derived = Buffer.from(`thumbnail:${payload.content}`, "utf8");
    const dataUrl = `data:image/png;base64,${derived.toString("base64")}`;
    return {
      id: payload.id,
      dataUrl,
      width: 16,
      height: 16,
      format: "image/png",
      byteLength: Buffer.byteLength(dataUrl),
      mediaRevision,
    };
  },
};

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "desktop-repository-recovery-"));
  temporaryRoots.push(root);
  return root;
}

function item(
  id: string,
  overrides: Partial<ClipboardItem> = {},
): ClipboardItem {
  return {
    id,
    timestamp: 1,
    type: "text",
    content: `content-${id}`,
    isPinned: false,
    source: "desktop",
    ...overrides,
  };
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("desktop repository recovery", () => {
  it("keeps recovery records immutable when timestamps and reasons collide", async () => {
    const layout = createFileLayout(await createRoot());
    const first = await recordRecovery(layout, { reason: "collision" }, 42);
    const second = await recordRecovery(layout, { reason: "collision" }, 42);

    expect(second).not.toBe(first);
    expect(await readdir(layout.recovery)).toHaveLength(2);
  });

  it.each(["after-object", "after-generation", "before-current"] as const)(
    "reopens the previous valid generation after a crash at %s",
    async (failPoint: RepositoryFailPoint) => {
      const root = await createRoot();
      const repository = new FileDesktopHistoryRepository({
        actorId: "test-actor",
        root,
        profileId: "profile-1",
        failPoint,
        now: () => 123_000,
      });
      await repository.open();

      await expect(
        repository.transact([{ type: "add", item: item("new") }]),
      ).rejects.toThrow("injected crash");

      const reopened = new FileDesktopHistoryRepository({
        actorId: "test-actor",
        root,
      });
      await expect(reopened.open()).resolves.toMatchObject({
        generation: "generation-1",
        revision: 0,
      });
      await expect(reopened.getPayload("new")).resolves.toBeNull();
      expect(await readdir(join(root, "recovery"))).not.toHaveLength(0);
    },
  );

  it("recovers a committed bootstrap interrupted before CURRENT", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "bootstrap-device",
      root,
      profileId: "bootstrap-profile",
    });
    await repository.open();
    await repository.close();

    const layout = createFileLayout(root);
    await unlink(layout.current);
    const reopened = new FileDesktopHistoryRepository({
      actorId: "bootstrap-device",
      root,
    });

    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
      revisionVector: {},
    });
    await expect(readFile(layout.current, "utf8")).resolves.toBe(
      "generation-1\n",
    );
    expect(await readdir(layout.recovery)).not.toHaveLength(0);
  });

  it("falls back when the current generation fails authentication", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      profileId: "profile-1",
      now: () => 200_000,
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("new") }]);
    await repository.close();

    const layout = createFileLayout(root);
    await writeFile(layout.generation("generation-2").catalog, "{}", "utf8");

    const reopened = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    await expect(reopened.getPayload("new")).resolves.toBeNull();
    expect(await readdir(layout.recovery)).not.toHaveLength(0);
  });

  it("repairs a stale manifest profile from the committed generation", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      profileId: "actual-profile",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("kept") }]);
    await repository.close();

    const layout = createFileLayout(root);
    const manifest = JSON.parse(await readFile(layout.manifest, "utf8"));
    manifest.profileId = "stale-profile";
    await writeFile(layout.manifest, JSON.stringify(manifest), "utf8");

    const reopened = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-2",
      revision: 1,
    });
    await expect(reopened.getPayload("kept")).resolves.toMatchObject({
      content: "content-kept",
    });
    const recoveryFiles = await readdir(layout.recovery);
    expect(recoveryFiles.some((name) => name.includes("manifest"))).toBe(true);
  });

  it("rejects object authentication metadata that does not match its path", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      profileId: "profile-1",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("authenticated") }]);
    await repository.close();

    const layout = createFileLayout(root);
    const objectPath = layout.clipObject("authenticated", "generation-2");
    const envelope = JSON.parse(await readFile(objectPath, "utf8"));
    envelope.authentication.recordId = "other";
    await writeFile(objectPath, JSON.stringify(envelope), "utf8");

    const reopened = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    await expect(reopened.getPayload("authenticated")).resolves.toBeNull();
  });

  it("falls back when an outgoing operation is missing across validation batches", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "outbox-device",
      root,
      profileId: "outbox-profile",
    });
    await repository.open();
    await repository.transact(
      Array.from({ length: 40 }, (_, index) => ({
        type: "add" as const,
        item: item(`outbox-item-${index}`),
      })),
    );
    await repository.close();

    const layout = createFileLayout(root);
    const operationFiles = await readdir(layout.mailboxOutgoing);
    expect(operationFiles).toHaveLength(40);
    await unlink(join(layout.mailboxOutgoing, operationFiles[0]!));

    const reopened = new FileDesktopHistoryRepository({
      actorId: "outbox-device",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    await expect(reopened.getPayload("outbox-item-39")).resolves.toBeNull();
    await expect(readFile(layout.current, "utf8")).resolves.toBe(
      "generation-1\n",
    );
  });

  it("never promotes a committed generation that CURRENT did not select", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      profileId: "profile-1",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("selected") }]);
    await repository.close();

    const interrupted = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      failPoint: "before-current",
    });
    await interrupted.open();
    await expect(
      interrupted.transact([
        { type: "set-pinned", id: "selected", isPinned: true },
      ]),
    ).rejects.toThrow("injected crash");

    const layout = createFileLayout(root);
    await writeFile(layout.generation("generation-2").catalog, "{}", "utf8");

    const reopened = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    await expect(reopened.getPayload("selected")).resolves.toBeNull();
  });

  it("does not promote an orphan when the current marker is unreadable", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "lineage-profile",
      actorId: "lineage-device",
      failPoint: "before-current",
      now: () => 1_000,
    });
    await repository.open();
    await expect(
      repository.transact([{ type: "add", item: item("orphan") }]),
    ).rejects.toThrow("injected crash");
    const published = await repository.transact([
      { type: "add", item: item("published") },
    ]);
    expect(published.generation).toBe("generation-3");

    const layout = createFileLayout(root);
    await writeFile(layout.generation("generation-3").commit, "{", "utf8");
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "lineage-device",
    });

    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    await expect(reopened.getPayload("orphan")).resolves.toBeNull();
    await expect(reopened.getPayload("published")).resolves.toBeNull();
  });

  it("keeps a published commit visible after a journal cleanup crash", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "journal-profile",
      actorId: "journal-device",
      failPoint: "journal-cleanup",
    });
    await repository.open();
    await expect(
      repository.transact([{ type: "add", item: item("journal-a") }]),
    ).resolves.toMatchObject({ generation: "generation-2", revision: 1 });
    const layout = createFileLayout(root);
    await expect(readdir(layout.transactions)).resolves.toHaveLength(1);
    await repository.close();

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "journal-device",
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-2",
      revision: 1,
    });
    await expect(reopened.getPayload("journal-a")).resolves.toBeTruthy();
    expect((await readdir(layout.recovery)).length).toBeGreaterThan(0);
  });

  it("reopens the published generation after a post-CURRENT failure", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "current-publication-profile",
      actorId: "current-publication-device",
      failPoint: "after-current-publication",
    });
    await repository.open();

    await expect(
      repository.transact([{ type: "add", item: item("published-current") }]),
    ).rejects.toThrow("after-current-publication");

    await expect(repository.open()).resolves.toMatchObject({
      generation: "generation-2",
      revision: 1,
    });
    await expect(
      repository.getPayload("published-current"),
    ).resolves.toBeTruthy();

    const successor = await repository.transact([
      { type: "add", item: item("successor") },
    ]);
    const marker = JSON.parse(
      await readFile(
        createFileLayout(root).generation(successor.generation).commit,
        "utf8",
      ),
    );
    expect(marker.previousGeneration).toBe("generation-2");
  });

  it("retries recovery after a repair failure without retaining partial state", async () => {
    const root = await createRoot();
    const seed = new FileDesktopHistoryRepository({
      root,
      profileId: "repair-retry-profile",
      actorId: "repair-retry-device",
    });
    await seed.open();
    await seed.close();

    const layout = createFileLayout(root);
    await writeFile(layout.manifest, "{}\n", "utf8");
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "repair-retry-device",
      failPoint: "recovery-repair",
    });

    await expect(repository.open()).rejects.toThrow("recovery-repair");
    await expect(repository.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    const repairedManifest = JSON.parse(
      await readFile(layout.manifest, "utf8"),
    );
    expect(repairedManifest).toMatchObject({
      schemaVersion: 1,
      committedGeneration: "generation-1",
    });
  });

  it("requires bounded generated thumbnails instead of storing image payloads", async () => {
    const source = "data:image/png;base64,iVBORw0KGgo=";
    const missing = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "missing-thumbnail-profile",
      actorId: "missing-thumbnail-device",
    });
    await missing.open();
    await expect(
      missing.transact([
        {
          type: "add",
          item: item("missing-thumbnail", { type: "image", content: source }),
        },
      ]),
    ).rejects.toThrow("thumbnail generator");

    const oversized = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: "oversized-thumbnail-profile",
      actorId: "oversized-thumbnail-device",
      thumbnailGenerator: {
        maxWidth: 32,
        maxHeight: 32,
        async generate(payload, mediaRevision) {
          return {
            id: payload.id,
            dataUrl: "data:image/png;base64,dGh1bWI=",
            width: 64,
            height: 16,
            format: "image/png",
            byteLength: 5,
            mediaRevision,
          };
        },
      },
    });
    await oversized.open();
    await expect(
      oversized.transact([
        {
          type: "add",
          item: item("oversized-thumbnail", { type: "image", content: source }),
        },
      ]),
    ).rejects.toThrow("Invalid derived thumbnail");
  });

  it.each([
    {
      name: "misreported",
      dataUrl: "data:image/png;base64,dGh1bWI=",
      byteLength: 1,
    },
    {
      name: "over-byte-limit",
      dataUrl: `data:image/png;base64,${"A".repeat(128)}`,
      byteLength: Buffer.byteLength(`data:image/png;base64,${"A".repeat(128)}`),
    },
  ])("rejects $name thumbnail bytes", async ({ name, dataUrl, byteLength }) => {
    const repository = new FileDesktopHistoryRepository({
      root: await createRoot(),
      profileId: `${name}-thumbnail-profile`,
      actorId: `${name}-thumbnail-device`,
      thumbnailGenerator: {
        maxWidth: 32,
        maxHeight: 32,
        maxBytes: 64,
        async generate(payload, mediaRevision) {
          return {
            id: payload.id,
            dataUrl,
            width: 16,
            height: 16,
            format: "image/png",
            byteLength,
            mediaRevision,
          };
        },
      },
    });
    await repository.open();

    await expect(
      repository.transact([
        {
          type: "add",
          item: item(`${name}-thumbnail`, {
            type: "image",
            content: "data:image/png;base64,iVBORw0KGgo=",
          }),
        },
      ]),
    ).rejects.toThrow("Invalid derived thumbnail");
  });

  it("does not roll CURRENT back when a derived thumbnail cannot rebuild", async () => {
    const root = await createRoot();
    const source = "data:image/png;base64,iVBORw0KGgo=";
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "derived-failure-profile",
      actorId: "derived-failure-device",
      thumbnailGenerator,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("derived-failure", { type: "image", content: source }),
      },
    ]);
    await repository.close();

    const layout = createFileLayout(root);
    await unlink(layout.thumbnailObject("derived-failure", "generation-2"));
    const missingGenerator = new FileDesktopHistoryRepository({
      root,
      profileId: "derived-failure-profile",
      actorId: "derived-failure-device",
    });
    await expect(missingGenerator.open()).rejects.toThrow(
      "Cannot rebuild derived thumbnail",
    );
    await expect(readFile(layout.current, "utf8")).resolves.toBe(
      "generation-2\n",
    );

    const repaired = new FileDesktopHistoryRepository({
      root,
      profileId: "derived-failure-profile",
      actorId: "derived-failure-device",
      thumbnailGenerator,
    });
    await expect(repaired.open()).resolves.toMatchObject({
      generation: "generation-2",
      revision: 1,
    });
    await expect(repaired.getPayload("derived-failure")).resolves.toBeTruthy();
  });

  it("regenerates legacy thumbnails that duplicate the image payload", async () => {
    const root = await createRoot();
    const source = "data:image/png;base64,iVBORw0KGgo=";
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "legacy-thumbnail-profile",
      actorId: "legacy-thumbnail-device",
      thumbnailGenerator,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("legacy-thumbnail", { type: "image", content: source }),
      },
    ]);
    await repository.close();

    const thumbnailPath = createFileLayout(root).thumbnailObject(
      "legacy-thumbnail",
      "generation-2",
    );
    const legacyEnvelope = JSON.parse(await readFile(thumbnailPath, "utf8"));
    legacyEnvelope.body.dataUrl = source;
    legacyEnvelope.body.width = 0;
    legacyEnvelope.body.height = 0;
    await writeFile(
      thumbnailPath,
      `${JSON.stringify(legacyEnvelope, null, 2)}\n`,
      "utf8",
    );

    const reopened = new FileDesktopHistoryRepository({
      root,
      profileId: "legacy-thumbnail-profile",
      actorId: "legacy-thumbnail-device",
      thumbnailGenerator,
    });
    await reopened.open();
    await expect(
      reopened.getThumbnail("legacy-thumbnail"),
    ).resolves.toMatchObject({
      width: 16,
      height: 16,
    });
    expect((await reopened.getThumbnail("legacy-thumbnail"))?.dataUrl).not.toBe(
      source,
    );
  });

  it("rebuilds a thumbnail with its item-scoped media revision", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "media-revision-profile",
      actorId: "media-revision-device",
      thumbnailGenerator,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("image-a", {
          type: "image",
          content: "data:image/png;base64,YQ==",
        }),
      },
    ]);
    await repository.transact([
      {
        type: "add",
        item: item("image-b", {
          type: "image",
          content: "data:image/png;base64,Yg==",
        }),
      },
    ]);
    const original = await repository.getThumbnail("image-a");
    await repository.close();

    const thumbnailPath = createFileLayout(root).thumbnailObject(
      "image-a",
      "generation-2",
    );
    await unlink(thumbnailPath);
    const reopened = new FileDesktopHistoryRepository({
      root,
      profileId: "media-revision-profile",
      actorId: "media-revision-device",
      thumbnailGenerator,
    });
    await reopened.open();
    await expect(reopened.getThumbnail("image-a")).resolves.toEqual(original);
  });

  it("rebuilds missing derived indexes and image thumbnails", async () => {
    const root = await createRoot();
    const source = "data:image/png;base64,iVBORw0KGgo=";
    const thumbnailBytes = Buffer.from(`thumbnail:${source}`, "utf8");
    const expectedDataUrl = `data:image/png;base64,${thumbnailBytes.toString("base64")}`;
    const repository = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      profileId: "profile-1",
      thumbnailGenerator,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: item("image-1", {
          type: "image",
          content: source,
        }),
      },
    ]);
    const originalThumbnail = await repository.getThumbnail("image-1");
    expect(originalThumbnail).toMatchObject({
      dataUrl: expectedDataUrl,
      width: 16,
      height: 16,
      byteLength: Buffer.byteLength(expectedDataUrl),
    });
    expect(originalThumbnail?.dataUrl).not.toBe(source);
    await repository.close();

    const layout = createFileLayout(root);
    const derived = layout.derivedIndex(TRIGRAM_ENGINE_VERSION, "generation-2");
    const thumbnail = layout.thumbnailObject("image-1", "generation-2");
    await unlink(derived);
    await unlink(thumbnail);

    const reopened = new FileDesktopHistoryRepository({
      actorId: "test-actor",
      root,
      thumbnailGenerator,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-2",
      revision: 1,
    });
    await expect(reopened.getPayload("image-1")).resolves.toMatchObject({
      content: source,
    });
    await expect(reopened.getThumbnail("image-1")).resolves.toEqual(
      originalThumbnail,
    );
    await expect(access(derived)).resolves.toBeUndefined();
    await expect(access(thumbnail)).resolves.toBeUndefined();
  });
  it("restarts an empty bootstrap interrupted before COMMITTED", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "partial-bootstrap-profile",
      actorId: "partial-bootstrap-device",
    });
    await repository.open();
    await repository.close();

    const layout = createFileLayout(root);
    await unlink(layout.current);
    await unlink(layout.generation("generation-1").commit);

    const reopened = new FileDesktopHistoryRepository({
      root,
      profileId: "partial-bootstrap-profile",
      actorId: "partial-bootstrap-device",
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
      revisionVector: {},
    });
    await expect(readFile(layout.current, "utf8")).resolves.toBe(
      "generation-1\n",
    );
    await expect(
      access(layout.generation("generation-1").commit),
    ).resolves.toBeUndefined();
  });
  it("falls back through manifest lineage when CURRENT is malformed", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "torn-current-profile",
      actorId: "torn-current-device",
    });
    await repository.open();
    await repository.transact([{ type: "add", item: item("published") }]);
    await repository.close();

    const layout = createFileLayout(root);
    await writeFile(layout.current, "torn-current\n", "utf8");
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "torn-current-device",
    });

    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    await expect(reopened.getPayload("published")).resolves.toBeNull();
    await expect(readFile(layout.current, "utf8")).resolves.toBe(
      "generation-1\n",
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not roll CURRENT back for an operational filesystem error",
    async () => {
      const root = await createRoot();
      const repository = new FileDesktopHistoryRepository({
        root,
        profileId: "permission-profile",
        actorId: "permission-device",
      });
      await repository.open();
      const commit = await repository.transact([
        { type: "add", item: item("latest") },
      ]);
      await repository.close();

      const layout = createFileLayout(root);
      const marker = layout.generation(commit.generation).commit;
      await chmod(marker, 0o000);
      try {
        const reopened = new FileDesktopHistoryRepository({
          root,
          actorId: "permission-device",
        });
        await expect(reopened.open()).rejects.toMatchObject({ code: "EACCES" });
        await expect(readFile(layout.current, "utf8")).resolves.toBe(
          `${commit.generation}\n`,
        );
      } finally {
        await chmod(marker, 0o600);
      }

      const readable = new FileDesktopHistoryRepository({
        root,
        actorId: "permission-device",
      });
      await readable.open();
      await expect(readable.getPayload("latest")).resolves.toMatchObject({
        content: "content-latest",
      });
    },
  );

  it("rejects a predecessor marker that points at an unpublished orphan", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "lineage-profile",
      actorId: "lineage-device",
    });
    await repository.open();
    const published = await repository.transact([
      { type: "add", item: item("published") },
    ]);
    await repository.close();

    const interrupted = new FileDesktopHistoryRepository({
      root,
      actorId: "lineage-device",
      failPoint: "before-current",
    });
    await interrupted.open();
    await expect(
      interrupted.transact([{ type: "add", item: item("orphan") }]),
    ).rejects.toThrow("injected crash");
    await interrupted.close();

    const layout = createFileLayout(root);
    const markerPath = layout.generation(published.generation).commit;
    const marker = JSON.parse(await readFile(markerPath, "utf8"));
    marker.previousGeneration = "generation-3";
    await writeFile(markerPath, `${JSON.stringify(marker)}\n`, "utf8");

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "lineage-device",
    });
    await expect(reopened.open()).rejects.toThrow(
      "No valid repository generation",
    );
    await expect(readFile(layout.current, "utf8")).resolves.toBe(
      `${published.generation}\n`,
    );
  });

  it("quarantines manifests containing fields outside the public allowlist", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      profileId: "manifest-profile",
      actorId: "manifest-device",
    });
    await repository.open();
    await repository.close();

    const layout = createFileLayout(root);
    const manifest = JSON.parse(await readFile(layout.manifest, "utf8"));
    manifest.clipPreview = "sensitive-preview";
    manifest.masterKey = "plaintext-key";
    await writeFile(layout.manifest, `${JSON.stringify(manifest)}\n`, "utf8");

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "manifest-device",
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-1",
      revision: 0,
    });
    const repaired = JSON.parse(await readFile(layout.manifest, "utf8"));
    expect(repaired).not.toHaveProperty("clipPreview");
    expect(repaired).not.toHaveProperty("masterKey");
  });
});
