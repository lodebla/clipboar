import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  CryptoProfileMetadata,
  SyncOperation,
} from "../../../src/shared/sync-contracts";
import { DEFAULT_HISTORY_FILTERS } from "../../../src/shared/history-view";
import {
  createSyncReplicaState,
  mergeOperations,
} from "../../../src/shared/sync-merge";
import {
  FileDesktopHistoryRepository,
  loadCryptoProfileMetadataFromManifest,
} from "../../../src-electron/repository/desktop-history-repository";
import {
  MemoryWindowsKeyStore,
  ProfileCryptoService,
} from "../../../src-electron/crypto/profile-crypto";
import { createFileLayout } from "../../../src-electron/repository/file-layout";
import { TRIGRAM_ENGINE_VERSION } from "../../../src-bex/history-search-trigram";

const roots: string[] = [];

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "desktop-repository-crypto-"));
  roots.push(root);
  return root;
}

async function loadProfileMetadataFromDisk(
  root: string,
): Promise<CryptoProfileMetadata> {
  const manifestValue = JSON.parse(
    await readFile(join(root, "manifest.json"), "utf8"),
  );
  const metadata = loadCryptoProfileMetadataFromManifest(manifestValue);
  if (!metadata)
    throw new Error("failed to load profile metadata from manifest");
  return metadata;
}

async function countMailboxFiles(directory: string): Promise<number> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

async function scanProfileFiles(root: string): Promise<string> {
  const chunks: string[] = [];
  async function visit(path: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child);
      else chunks.push(await readFile(child, "utf8"));
    }
  }
  await visit(root);
  return chunks.join("\n");
}
/**
 * Recursive at-rest scan that covers both file bytes and every relative path
 * component, so sentinel leakage through directory or file names (for example
 * objects/clips/<record-id>/) is detected as well as payload bytes.
 */
async function scanProfileSurfaces(
  root: string,
): Promise<{ bytes: string; paths: string }> {
  const bytes: string[] = [];
  const paths: string[] = [];
  async function visit(path: string, prefix: string): Promise<void> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      paths.push(relative);
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child, relative);
      else bytes.push(await readFile(child, "utf8"));
    }
  }
  await visit(root, "");
  return { bytes: bytes.join("\n"), paths: paths.join("\n") };
}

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

function operation(): SyncOperation {
  return {
    schemaVersion: 1,
    operationId: "mailbox-operation-secret",
    actorId: "mailbox-actor",
    clock: { wallTime: 10, counter: 0, actorId: "mailbox-actor" },
    kind: "clip-upsert",
    targetId: "secret-record-id",
    encryptedBody: {
      mode: "none",
      body: {
        item: {
          id: "secret-record-id",
          timestamp: 10,
          type: "text",
          content: "secret-payload-sentinel",
          isPinned: false,
          source: "desktop",
        },
      },
    },
  };
}

async function rewriteEncryptedLegacyDensityGeneration(
  root: string,
  generation: string,
  profileId: string,
  crypto: ProfileCryptoService,
): Promise<void> {
  const generationLayout = createFileLayout(root).generation(generation);
  const catalogRecord = await crypto.decode<Record<string, any>>(
    await readFile(generationLayout.catalog),
    {
      profileId,
      recordType: "catalog",
      recordId: "catalog",
      objectRevision: generation,
      keyVersion: crypto.keyVersion,
    },
  );
  const settingsRecord = await crypto.decode<Record<string, any>>(
    await readFile(generationLayout.sharedSettings),
    {
      profileId,
      recordType: "shared-settings",
      recordId: "shared-settings",
      objectRevision: generation,
      keyVersion: crypto.keyVersion,
    },
  );
  const catalog = catalogRecord.body;
  const settings = settingsRecord.body;
  const tooltipKey = "setting:tooltipDensity";
  const legacyKey = "setting:historyViewDensity";
  const tooltipClock = catalog.fieldClocks[tooltipKey];
  if (!tooltipClock) throw new Error("expected a persisted tooltip density clock");

  catalog.fieldClocks[legacyKey] = tooltipClock;
  catalog.fieldValues[legacyKey] = catalog.fieldValues[tooltipKey];
  delete catalog.fieldClocks[tooltipKey];
  delete catalog.fieldValues[tooltipKey];
  settings.historyViewDensity = settings.tooltipDensity;
  delete settings.tooltipDensity;

  const catalogBytes = await crypto.encode({
    recordType: "catalog",
    recordId: "catalog",
    objectRevision: generation,
    body: catalog,
  });
  const settingsBytes = await crypto.encode({
    recordType: "shared-settings",
    recordId: "shared-settings",
    objectRevision: generation,
    body: settings,
  });
  await writeFile(generationLayout.catalog, catalogBytes);
  await writeFile(generationLayout.sharedSettings, settingsBytes);

  const marker = JSON.parse(await readFile(generationLayout.commit, "utf8"));
  marker.files.catalog = {
    sha256: createHash("sha256").update(catalogBytes).digest("hex"),
    byteLength: catalogBytes.byteLength,
  };
  marker.files.sharedSettings = {
    sha256: createHash("sha256").update(settingsBytes).digest("hex"),
    byteLength: settingsBytes.byteLength,
  };
  await writeFile(
    generationLayout.commit,
    `${JSON.stringify(marker, null, 2)}\n`,
    "utf8",
  );
}

function sharedDensityOperation(wallTime: number, density: "compact" | "detailed"): SyncOperation {
  return {
    schemaVersion: 1,
    operationId: `shared-density-${wallTime}`,
    actorId: "density-sync-actor",
    clock: { wallTime, counter: 0, actorId: "density-sync-actor" },
    kind: "shared-setting-set",
    targetId: "shared-settings",
    encryptedBody: {
      mode: "none",
      body: { tooltipDensity: density },
    },
  };
}

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("encrypted desktop repository lifecycle", () => {
  it("commits encrypted data, reopens it, and keeps the next commit encrypted", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "secret-profile",
      passphrase: "correct horse battery staple",
      recoveryKey: "recovery-secret",
    });
    const first = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });

    await first.open();
    await first.transact([
      {
        type: "add",
        item: {
          id: "secret-record-id",
          timestamp: 10,
          type: "text",
          content: "secret-payload-sentinel",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await first.persistMailboxOperation(operation(), "incoming");
    await first.persistMailboxOperation(operation(), "dead-letter");
    await first.persistMailboxAcknowledgement("mailbox-actor", {
      mailbox: { wallTime: 10, counter: 0 },
    });
    await first.close();
    const reopenedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: await loadProfileMetadataFromDisk(root),
    });
    await expect(
      reopenedCrypto.unlockWithPassphrase("correct horse battery staple"),
    ).resolves.toMatchObject({ success: true });
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: reopenedCrypto,
    });
    await expect(reopened.open()).resolves.toMatchObject({ revision: 1 });
    await expect(
      reopened.getPayload("secret-record-id"),
    ).resolves.toMatchObject({
      content: "secret-payload-sentinel",
    });
    await reopened.transact([
      { type: "set-language", id: "secret-record-id", language: "text" },
    ]);
    await reopened.close();

    const files = await scanProfileFiles(root);
    expect(files).not.toContain("secret-payload-sentinel");
    expect(files).not.toContain("secret-record-id");
    expect(files).not.toContain("mailbox-operation-secret");
  });
  it("resets a sealed legacy density winner with an encrypted compact operation", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const profileId = "sealed-legacy-density-profile";
    const passphrase = "correct horse battery staple";
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({ profileId, passphrase });

    const original = new FileDesktopHistoryRepository({
      root,
      actorId: "sealed-legacy-density-desktop",
      cryptoProfile: crypto,
    });
    await original.open();
    const operation = sharedDensityOperation(200, "detailed");
    operation.encryptedBody = await crypto.encryptSyncBody({
      kind: operation.kind,
      targetId: operation.targetId,
      body: { historyViewDensity: "detailed" },
    });
    const originalCommit = await original.applyOperations([operation]);
    await original.close();
    await rewriteEncryptedLegacyDensityGeneration(
      root,
      originalCommit.generation,
      profileId,
      crypto,
    );

    const reopenedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: await loadProfileMetadataFromDisk(root),
    });
    await expect(
      reopenedCrypto.unlockWithPassphrase(passphrase),
    ).resolves.toMatchObject({ success: true });
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "sealed-legacy-density-desktop",
      cryptoProfile: reopenedCrypto,
      now: () => 50,
    });
    await expect(reopened.open()).resolves.toMatchObject({
      generation: "generation-3",
    });
    expect(await reopened.getSharedSettings()).toMatchObject({
      tooltipDensity: "compact",
    });

    // Both operations stay sealed; replaying them lands where the desktop is.
    const exported = await reopened.exportOperations({});
    expect(exported.map(({ encryptedBody }) => encryptedBody.mode)).toEqual([
      "aes-256-gcm",
      "aes-256-gcm",
    ]);
    expect(exported[1]!.clock).toEqual({
      wallTime: 200,
      counter: 1,
      actorId: "sealed-legacy-density-desktop",
    });
    const plain = await Promise.all(
      exported.map(async (entry) => ({
        ...entry,
        encryptedBody: {
          mode: "none" as const,
          body: await reopenedCrypto.decryptSyncBody(entry),
        },
      })),
    );
    expect(plain[0]!.encryptedBody.body).toEqual({
      historyViewDensity: "detailed",
    });
    expect(plain[1]!.encryptedBody.body).toEqual({ tooltipDensity: "compact" });
    const replica = mergeOperations(createSyncReplicaState(), plain).state;
    expect(replica.sharedSettings.tooltipDensity).toBe(
      (await reopened.getSharedSettings()).tooltipDensity,
    );
    await reopened.close();
  });
  it("keeps encrypted payloads distinct for Unicode-colliding identifiers", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "surrogate-collision-profile",
      passphrase: "surrogate-collision-passphrase",
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });

    const items = [
      {
        id: "\ud800",
        content: "unpaired-surrogate-payload",
      },
      {
        id: "\ud801",
        content: "second-unpaired-surrogate-payload",
      },
      {
        id: "\ufffd",
        content: "replacement-character-payload",
      },
    ];
    await repository.open();
    await repository.transact(
      items.map(({ id, content }, index) => ({
        type: "add" as const,
        item: {
          id,
          timestamp: index + 1,
          type: "text" as const,
          content,
          isPinned: false,
          source: "desktop" as const,
        },
      })),
    );
    await repository.close();

    const reopenedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: await loadProfileMetadataFromDisk(root),
    });
    await expect(
      reopenedCrypto.unlockWithPassphrase("surrogate-collision-passphrase"),
    ).resolves.toMatchObject({ success: true });
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: reopenedCrypto,
    });
    await expect(reopened.open()).resolves.toMatchObject({ revision: 1 });

    for (const item of items) {
      await expect(reopened.getPayload(item.id)).resolves.toMatchObject({
        id: item.id,
        content: item.content,
      });
    }
  });

  it("keeps encrypted journals and recovery artifacts free of record data", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "journal-profile",
      passphrase: "journal-passphrase",
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "journal-actor",
      cryptoProfile: crypto,
      failPoint: "journal-cleanup",
    });
    await repository.open();
    await expect(
      repository.transact([
        {
          type: "add",
          item: {
            id: "journal-sensitive-id",
            timestamp: 1,
            type: "text",
            content: "journal-sensitive-payload",
            isPinned: false,
            source: "desktop",
          },
        },
      ]),
    ).resolves.toMatchObject({ revision: 1 });
    await repository.close();

    const filesBeforeRecovery = await scanProfileFiles(root);
    expect(filesBeforeRecovery).not.toContain("journal-sensitive-id");
    expect(filesBeforeRecovery).not.toContain("journal-sensitive-payload");
    const reopenedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: await loadProfileMetadataFromDisk(root),
    });
    await expect(
      reopenedCrypto.unlockWithPassphrase("journal-passphrase"),
    ).resolves.toMatchObject({ success: true });
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "journal-actor",
      cryptoProfile: reopenedCrypto,
    });
    await expect(reopened.open()).resolves.toMatchObject({ revision: 1 });
    const filesAfterRecovery = await scanProfileFiles(root);
    expect(filesAfterRecovery).not.toContain("journal-sensitive-id");
    expect(filesAfterRecovery).not.toContain("journal-sensitive-payload");
  });

  it("fails closed while locked but can persist encrypted mailbox operations", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const creator = new ProfileCryptoService({ keyStore });
    await creator.createEncryptedProfile({
      profileId: "locked-profile",
      passphrase: "passphrase",
    });
    const unlocked = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: creator,
    });
    await unlocked.open();
    await unlocked.close();

    const lockedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: await loadProfileMetadataFromDisk(root),
    });
    const locked = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: lockedCrypto,
    });
    await expect(locked.open()).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });
    await expect(locked.getPayload("secret-record-id")).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });
    await expect(
      locked.persistMailboxOperation(operation(), "outgoing"),
    ).resolves.toEqual(expect.any(String));

    const files = await scanProfileFiles(root);
    expect(files).not.toContain("secret-payload-sentinel");
    expect(files).not.toContain("secret-record-id");
    expect(files).not.toContain("mailbox-operation-secret");
  });

  it("applies encrypted sync operations only after authenticated decryption", async () => {
    const keyStore = new MemoryWindowsKeyStore();
    const sourceCrypto = new ProfileCryptoService({ keyStore });
    const metadata = await sourceCrypto.createEncryptedProfile({
      profileId: "shared-profile",
      passphrase: "shared-passphrase",
    });
    const source = new FileDesktopHistoryRepository({
      root: await createRoot(),
      actorId: "source-actor",
      cryptoProfile: sourceCrypto,
    });
    await source.open();
    const commit = await source.transact([
      {
        type: "add",
        item: {
          id: "remote-secret-id",
          timestamp: 2,
          type: "text",
          content: "remote-secret-payload",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);

    const targetCrypto = new ProfileCryptoService({
      keyStore,
      metadata,
    });
    await expect(
      targetCrypto.unlockWithPassphrase("shared-passphrase"),
    ).resolves.toMatchObject({ success: true });
    const target = new FileDesktopHistoryRepository({
      root: await createRoot(),
      actorId: "target-actor",
      cryptoProfile: targetCrypto,
    });
    await target.open();
    await expect(
      target.applyOperations(commit.operations),
    ).resolves.toMatchObject({
      revision: 1,
    });
    await expect(target.getPayload("remote-secret-id")).resolves.toMatchObject({
      content: "remote-secret-payload",
    });
  });

  it("rejects a repository opened with a different profile", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const creator = new ProfileCryptoService({ keyStore });
    await creator.createEncryptedProfile({
      profileId: "actual-profile",
      passphrase: "actual-passphrase",
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: creator,
    });
    await repository.open();
    await repository.close();

    const wrong = new ProfileCryptoService({ keyStore });
    await wrong.createEncryptedProfile({
      profileId: "wrong-profile",
      passphrase: "wrong-passphrase",
    });
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: wrong,
    });
    await expect(reopened.open()).rejects.toThrow(/profile/i);
  });

  it("rejects repository manifest crypto metadata tampering before materialization", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "tampered-profile",
      passphrase: "tampered-passphrase",
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });
    await repository.open();
    await repository.close();

    const manifestPath = join(root, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.keyVersion += 1;
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });
    await expect(reopened.open()).rejects.toMatchObject({
      code: "PROFILE_MISMATCH",
    });
  });

  it("keeps plain repositories compatible with legacy manifests", async () => {
    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "plain-actor",
      profileId: "plain-profile",
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: {
          id: "plain-id",
          timestamp: 1,
          type: "text",
          content: "plain-content",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await repository.close();
    const manifest = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    await writeFile(
      join(root, "manifest.json"),
      `${JSON.stringify({
        schemaVersion: manifest.schemaVersion,
        profileId: manifest.profileId,
        committedGeneration: manifest.committedGeneration,
        revisionVector: manifest.revisionVector,
      })}\n`,
      "utf8",
    );
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "plain-actor",
    });
    await expect(reopened.open()).resolves.toMatchObject({
      revision: 1,
    });
    await expect(reopened.getPayload("plain-id")).resolves.toMatchObject({
      content: "plain-content",
    });
  });
});

describe("encrypted path opacity and locked fail-closed behavior", () => {
  it("keeps sensitive identifiers out of every encrypted path component and still reopens", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "path-opacity-profile",
      passphrase: "path-opacity-passphrase",
    });
    const first = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
      thumbnailGenerator,
    });
    await first.open();
    const linkPreviewTitle = "secret-link-preview-title-sentinel";
    await first.transact([
      {
        type: "add",
        item: {
          id: "secret-record-id",
          timestamp: 10,
          type: "text",
          content: "secret-payload-sentinel",
          isPinned: false,
          source: "desktop",
        },
      },
      {
        type: "add",
        item: {
          id: "secret-image-id",
          timestamp: 11,
          type: "image",
          content: "data:image/png;base64,AA==",
          isPinned: false,
          source: "desktop",
        },
      },
      {
        type: "add",
        item: {
          id: "secret-link-id",
          timestamp: 12,
          type: "link",
          content: "https://example.com/",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await first.saveLinkPreview("secret-link-id", {
      url: "https://example.com/",
      title: linkPreviewTitle,
    });
    await first.persistMailboxOperation(operation(), "incoming");
    await first.close();

    const reopenedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: await loadProfileMetadataFromDisk(root),
    });
    await expect(
      reopenedCrypto.unlockWithPassphrase("path-opacity-passphrase"),
    ).resolves.toMatchObject({ success: true });
    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: reopenedCrypto,
      thumbnailGenerator,
    });
    await expect(reopened.open()).resolves.toMatchObject({ revision: 1 });
    await expect(
      reopened.getPayload("secret-record-id"),
    ).resolves.toMatchObject({ content: "secret-payload-sentinel" });
    await expect(
      reopened.getThumbnail("secret-image-id"),
    ).resolves.toMatchObject({ id: "secret-image-id" });
    await expect(reopened.getLinkPreview("secret-link-id")).resolves.toEqual({
      url: "https://example.com/",
      title: linkPreviewTitle,
    });
    await reopened.transact([
      { type: "set-language", id: "secret-record-id", language: "text" },
    ]);
    reopenedCrypto.lock();
    await expect(reopened.getLinkPreview("secret-link-id")).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });
    await reopened.close();

    const surfaces = await scanProfileSurfaces(root);
    for (const surface of [surfaces.bytes, surfaces.paths]) {
      expect(surface).not.toContain("secret-payload-sentinel");
      expect(surface).not.toContain("secret-record-id");
      expect(surface).not.toContain("secret-image-id");
      expect(surface).not.toContain("mailbox-operation-secret");
      expect(surface).not.toContain(linkPreviewTitle);
    }
  });

  it("fails closed with PROFILE_LOCKED after materialization while mailbox persistence stays available", async () => {
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "locked-materialized-profile",
      passphrase: "locked-passphrase",
    });
    const source = new FileDesktopHistoryRepository({
      root: await createRoot(),
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });
    await source.open();
    const commit = await source.transact([
      {
        type: "add",
        item: {
          id: "remote-secret-id",
          timestamp: 2,
          type: "text",
          content: "remote-secret-payload",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await source.close();

    const root = await createRoot();
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: {
          id: "secret-record-id",
          timestamp: 10,
          type: "text",
          content: "secret-payload-sentinel",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    crypto.lock();

    await expect(repository.open()).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });
    await expect(
      repository.query({
        clientId: "locked-after-materialize",
        token: 1,
        query: "",
        category: "all",
        filters: DEFAULT_HISTORY_FILTERS,
        offset: 0,
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
    await expect(repository.getCatalogSnapshot()).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });
    await expect(
      repository.getPayload("secret-record-id"),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
    await expect(
      repository.getThumbnail("secret-record-id"),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
    await expect(
      repository.getDerivedIndex(TRIGRAM_ENGINE_VERSION),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
    await expect(
      repository.exportOperations({
        "desktop-actor": { wallTime: 0, counter: 0 },
      }),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
    const streamed: { id: string; text: string }[] = [];
    await expect(
      (async () => {
        for await (const entry of repository.streamTextPayloads()) {
          streamed.push(entry);
        }
      })(),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
    expect(streamed).toEqual([]);
    await expect(
      repository.transact([
        { type: "set-language", id: "secret-record-id", language: "text" },
      ]),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
    await expect(
      repository.applyOperations(commit.operations),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });

    await expect(
      repository.persistMailboxOperation(operation(), "incoming"),
    ).resolves.toEqual(expect.any(String));
    await expect(
      repository.persistMailboxAcknowledgement("mailbox-actor", {
        mailbox: { wallTime: 10, counter: 0 },
      }),
    ).resolves.toEqual(expect.any(String));

    const surfaces = await scanProfileSurfaces(root);
    for (const surface of [surfaces.bytes, surfaces.paths]) {
      expect(surface).not.toContain("secret-payload-sentinel");
      expect(surface).not.toContain("secret-record-id");
      expect(surface).not.toContain("mailbox-operation-secret");
      expect(surface).not.toContain("remote-secret-payload");
      expect(surface).not.toContain("remote-secret-id");
    }
  });
});

describe("disk-backed passphrase rotation and full mailbox identity (RED addendum)", () => {
  it("resets a locked profile without rewriting history and persists the new credentials across restart", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "reset-profile",
      passphrase: "old-passphrase",
      recoveryKey: "recovery-key",
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: {
          id: "reset-id",
          timestamp: 1,
          type: "text",
          content: "reset-payload",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await repository.close();

    const metadataBefore = await loadProfileMetadataFromDisk(root);
    const manifestBefore = await readFile(join(root, "manifest.json"), "utf8");
    const generationsBefore = await readdir(join(root, "generations"));
    const lockedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: metadataBefore,
    });
    const lockedRepository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: lockedCrypto,
    });
    expect(lockedCrypto.locked).toBe(true);
    await expect(
      lockedRepository.resetPassphrase("wrong-recovery-key", "new-passphrase"),
    ).rejects.toMatchObject({ code: "WRONG_RECOVERY_KEY" });
    await expect(
      lockedRepository.resetPassphrase("recovery-key", "short"),
    ).rejects.toMatchObject({ code: "PASSPHRASE_INVALID" });
    expect(lockedCrypto.locked).toBe(true);
    expect(lockedCrypto.metadata).toEqual(metadataBefore);
    expect(await readFile(join(root, "manifest.json"), "utf8")).toBe(
      manifestBefore,
    );

    await lockedRepository.resetPassphrase("recovery-key", "new-passphrase");
    expect(lockedCrypto.locked).toBe(false);
    await expect(lockedRepository.getPayload("reset-id")).resolves.toMatchObject({
      content: "reset-payload",
    });
    const metadataAfter = await loadProfileMetadataFromDisk(root);
    expect(lockedCrypto.metadata).toEqual(metadataAfter);
    expect(metadataAfter.keyVersion).toBe(metadataBefore.keyVersion);
    expect(metadataAfter.mailboxKey).toEqual(metadataBefore.mailboxKey);
    expect(
      metadataAfter.wrappingSlots.filter(({ kind }) => kind !== "passphrase"),
    ).toEqual(
      metadataBefore.wrappingSlots.filter(({ kind }) => kind !== "passphrase"),
    );
    const manifestAfter = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    expect(manifestAfter.committedGeneration).toBe(
      JSON.parse(manifestBefore).committedGeneration,
    );
    expect(await readdir(join(root, "generations"))).toEqual(generationsBefore);
    await lockedRepository.close();

    const restartedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: await loadProfileMetadataFromDisk(root),
    });
    await expect(
      restartedCrypto.unlockWithPassphrase("old-passphrase"),
    ).resolves.toMatchObject({ success: false, error: "WRONG_PASSPHRASE" });
    expect(restartedCrypto.locked).toBe(true);
    await expect(
      restartedCrypto.unlockWithPassphrase("new-passphrase"),
    ).resolves.toMatchObject({ success: true });
    const restarted = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: restartedCrypto,
    });
    await expect(restarted.open()).resolves.toMatchObject({ revision: 1 });
    await expect(restarted.getPayload("reset-id")).resolves.toMatchObject({
      content: "reset-payload",
    });
    await restarted.close();
    restartedCrypto.lock();
    await expect(
      restartedCrypto.unlockWithRecoveryKey("recovery-key"),
    ).resolves.toMatchObject({ success: true });
    const recovered = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: restartedCrypto,
    });
    await expect(recovered.open()).resolves.toMatchObject({ revision: 1 });
    await expect(recovered.getPayload("reset-id")).resolves.toMatchObject({
      content: "reset-payload",
    });
    await recovered.close();
  });

  it("persists passphrase rotation to the manifest without a data commit and rejects the old passphrase after reopen", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "rotation-profile",
      passphrase: "old-passphrase",
      recoveryKey: "recovery-key",
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: {
          id: "rotation-id",
          timestamp: 1,
          type: "text",
          content: "rotation-payload",
          isPinned: false,
          source: "desktop",
        },
      },
      {
        type: "add",
        item: {
          id: "rotation-link",
          timestamp: 2,
          type: "link",
          content: "https://example.com/story",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await repository.saveLinkPreview("rotation-link", {
      url: "https://example.com/story",
      title: "rotation-saved-preview",
    });

    const metadataBefore = crypto.metadata;
    if (!metadataBefore) throw new Error("metadata missing");
    const slotBefore = metadataBefore.wrappingSlots.find(
      ({ kind }) => kind === "passphrase",
    );
    if (!slotBefore) throw new Error("passphrase slot missing");
    const manifestBefore = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    const generationsBefore = (await readdir(join(root, "generations")))
      .filter((name) => /^generation-/.test(name))
      .sort();

    await repository.rotatePassphrase("old-passphrase", "new-passphrase");

    // rotation rewrote the manifest in place without creating a data commit
    const manifestAfter = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    expect(manifestAfter.committedGeneration).toBe(
      manifestBefore.committedGeneration,
    );
    const slotAfter = manifestAfter.wrappingSlots.find(
      ({ kind }: CryptoProfileMetadata["wrappingSlots"][number]) => kind === "passphrase",
    );
    if (!slotAfter) throw new Error("passphrase slot missing");
    expect(slotAfter.id).not.toBe(slotBefore.id);
    expect(slotAfter.wrappedKey).not.toBe(slotBefore.wrappedKey);
    expect(
      (await readdir(join(root, "generations")))
        .filter((name) => /^generation-/.test(name))
        .sort(),
    ).toEqual(generationsBefore);
    await repository.close();

    // restart bootstraps the profile from the disk manifest; no data commit happened
    const loaded = await loadProfileMetadataFromDisk(root);
    const reopenedCrypto = new ProfileCryptoService({
      keyStore,
      metadata: loaded,
    });
    await expect(
      reopenedCrypto.unlockWithPassphrase("new-passphrase"),
    ).resolves.toMatchObject({ success: true });
    reopenedCrypto.lock();
    await expect(
      reopenedCrypto.unlockWithPassphrase("old-passphrase"),
    ).resolves.toMatchObject({ success: false, error: "WRONG_PASSPHRASE" });
    await expect(
      reopenedCrypto.unlockWithRecoveryKey("recovery-key"),
    ).resolves.toMatchObject({ success: true });

    const reopened = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: reopenedCrypto,
    });
    await expect(reopened.open()).resolves.toMatchObject({ revision: 1 });
    await expect(reopened.getPayload("rotation-id")).resolves.toMatchObject({
      content: "rotation-payload",
    });
    await expect(reopened.getLinkPreview("rotation-link")).resolves.toEqual({
      url: "https://example.com/story",
      title: "rotation-saved-preview",
    });
    await reopened.close();
  });

  it("keeps the old wrapping slot installed when rotation manifest publication fails", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "rotation-failure-profile",
      passphrase: "old-passphrase",
      recoveryKey: "recovery-key",
    });
    const repository = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: crypto,
      failPoint: "rotation-manifest",
    });
    await repository.open();
    await repository.transact([
      {
        type: "add",
        item: {
          id: "rotation-failure-id",
          timestamp: 1,
          type: "text",
          content: "rotation-failure-payload",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);

    const manifestBytesBefore = await readFile(
      join(root, "manifest.json"),
      "utf8",
    );
    const metadataBefore = crypto.metadata;
    if (!metadataBefore) throw new Error("metadata missing");
    const slotBefore = metadataBefore.wrappingSlots.find(
      ({ kind }) => kind === "passphrase",
    );
    if (!slotBefore) throw new Error("passphrase slot missing");

    await expect(
      repository.rotatePassphrase("old-passphrase", "new-passphrase"),
    ).rejects.toThrow(/injected crash at rotation-manifest/);

    // in-memory metadata stayed on the old slot
    expect(crypto.metadata).toEqual(metadataBefore);
    crypto.lock();
    await expect(
      crypto.unlockWithPassphrase("old-passphrase"),
    ).resolves.toMatchObject({ success: true });
    crypto.lock();
    await expect(
      crypto.unlockWithPassphrase("new-passphrase"),
    ).resolves.toMatchObject({ success: false, error: "WRONG_PASSPHRASE" });

    // the disk manifest was not touched
    expect(await readFile(join(root, "manifest.json"), "utf8")).toBe(
      manifestBytesBefore,
    );

    // the injected crash is one-shot: a retry publishes and installs the new slot
    await repository.rotatePassphrase("old-passphrase", "new-passphrase");
    const manifestAfter = JSON.parse(
      await readFile(join(root, "manifest.json"), "utf8"),
    );
    const slotAfter = manifestAfter.wrappingSlots.find(
      ({ kind }: CryptoProfileMetadata["wrappingSlots"][number]) => kind === "passphrase",
    );
    if (!slotAfter) throw new Error("passphrase slot missing");
    expect(slotAfter.id).not.toBe(slotBefore.id);
    await repository.close();
  });

  it("rejects a locked mailbox write when wrapping metadata diverges from the committed manifest, without creating a file", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const canonical = new ProfileCryptoService({ keyStore });
    await canonical.createEncryptedProfile({
      profileId: "mailbox-identity-profile",
      passphrase: "canonical-passphrase",
      recoveryKey: "recovery-key",
    });
    const committed = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: canonical,
    });
    await committed.open();
    await committed.transact([
      {
        type: "add",
        item: {
          id: "canonical-item",
          timestamp: 1,
          type: "text",
          content: "canonical-payload",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await committed.close();

    // Same profileId and mode, but independently generated wrapping slots and
    // mailbox key; the writer stays locked (never unlocked).
    const divergent = new ProfileCryptoService({ keyStore });
    await divergent.createEncryptedProfile({
      profileId: "mailbox-identity-profile",
      passphrase: "divergent-passphrase",
    });
    const writer = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: divergent,
    });

    const outgoing = writer.layout.mailboxOutgoing;
    const filesBefore = await countMailboxFiles(outgoing);
    await expect(
      writer.persistMailboxOperation(operation(), "outgoing"),
    ).rejects.toMatchObject({ code: "PROFILE_MISMATCH" });
    expect(await countMailboxFiles(outgoing)).toBe(filesBefore);
  });

  it("rejects a locked mailbox write when only the mailbox key diverges from the committed manifest, without creating a file", async () => {
    const root = await createRoot();
    const keyStore = new MemoryWindowsKeyStore();
    const canonical = new ProfileCryptoService({ keyStore });
    await canonical.createEncryptedProfile({
      profileId: "mailbox-key-identity-profile",
      passphrase: "canonical-passphrase",
      recoveryKey: "recovery-key",
    });
    const committed = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: canonical,
    });
    await committed.open();
    await committed.transact([
      {
        type: "add",
        item: {
          id: "canonical-item",
          timestamp: 1,
          type: "text",
          content: "canonical-payload",
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await committed.close();

    const other = new ProfileCryptoService({ keyStore });
    await other.createEncryptedProfile({
      profileId: "other-profile",
      passphrase: "other-passphrase",
    });
    const canonicalMetadata = canonical.metadata;
    const otherMetadata = other.metadata;
    if (!canonicalMetadata || !otherMetadata)
      throw new Error("metadata missing");
    if (!otherMetadata.mailboxKey) throw new Error("mailbox key missing");
    // Same profileId, mode, keyVersion, kdf, and wrapping slots as the committed
    // manifest; only the mailbox key diverges. The writer stays locked.
    const divergentMailbox = new ProfileCryptoService({
      keyStore,
      metadata: {
        ...canonicalMetadata,
        mailboxKey: otherMetadata.mailboxKey,
      },
    });
    const writer = new FileDesktopHistoryRepository({
      root,
      actorId: "desktop-actor",
      cryptoProfile: divergentMailbox,
    });

    const outgoing = writer.layout.mailboxOutgoing;
    const filesBefore = await countMailboxFiles(outgoing);
    await expect(
      writer.persistMailboxOperation(operation(), "outgoing"),
    ).rejects.toMatchObject({ code: "PROFILE_MISMATCH" });
    expect(await countMailboxFiles(outgoing)).toBe(filesBefore);
  });
});
