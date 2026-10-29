// @vitest-environment node
import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SyncOperation } from "../../../src/shared/sync-contracts";
import {
  MemoryWindowsKeyStore,
  ProfileCryptoService,
} from "../../../src-electron/crypto/profile-crypto";
import {
  FileDesktopHistoryRepository,
  loadCryptoProfileMetadataFromManifest,
} from "../../../src-electron/repository/desktop-history-repository";
import {
  createMailboxWriter,
  drainMailbox,
  listIncomingRecords,
} from "../../../src-electron/sync/mailbox";
import { createSecretProtector } from "../../../src-electron/sync/desktop-endpoint";
import { createDesktopSyncService } from "../../../src-electron/sync/desktop-sync-service";
import { createNativeHostClient } from "../../helpers/native-host-client";
import { recoverEncryptionMigration } from "../../../src-electron/repository/encryption-migration";

const points = [
  "after-journal",
  "after-operations",
  "after-object",
  "after-generation",
  "before-current",
  "after-current-publication",
  "journal-cleanup",
  "after-journal-cleanup",
  "before-retention",
  "after-retention",
  "mailbox-after-apply",
  "mailbox-after-ack",
  "mailbox-mid-batch",
  "encrypted-mailbox-after-apply",
  "encrypted-mailbox-after-ack",
  "rotation-before-wrap",
  "rotation-manifest",
  "rotation-after-manifest",
  "sync-before-ack",
] as const;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

function operation(index: number): SyncOperation {
  const id = `crash-item-${index}`;
  return {
    schemaVersion: 1,
    operationId: `crash-operation-${index}`,
    actorId: "browser-crash",
    clock: { wallTime: 100 + index, counter: 0, actorId: "browser-crash" },
    kind: "clip-upsert",
    targetId: id,
    encryptedBody: {
      mode: "none",
      body: {
        item: {
          id,
          timestamp: 100 + index,
          type: "text",
          content: `crash-content-${index}`,
          isPinned: false,
          source: "extension",
        },
      },
    },
  };
}

async function killAt(base: string, point: string): Promise<void> {
  const marker = join(base, "killed-at");
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      join(import.meta.dirname, "crash-child.ts"),
      base,
      point,
      marker,
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CLIPBOARD_NATIVE_HOST_CONFIG_DIR: join(base, "config"),
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let errors = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    errors += chunk;
  });
  const exit = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  // Windows reports TerminateProcess as exit code 1 with no signal name;
  // POSIX reports the terminating signal directly.
  const expectedExit =
    process.platform === "win32"
      ? { code: 1, signal: null }
      : { code: null, signal: "SIGKILL" };
  expect(exit, errors).toEqual(expectedExit);
  expect(errors).toBe("");
  expect(await readFile(marker, "utf8")).toBe(point);
}

async function assertGeneration(
  repository: FileDesktopHistoryRepository,
  root: string,
): Promise<void> {
  const snapshot = await repository.open();
  const current = (await readFile(join(root, "CURRENT"), "utf8")).trim();
  expect(current).toBe(snapshot.generation);
  expect(
    JSON.parse(
      await readFile(join(root, "generations", current, "COMMITTED"), "utf8"),
    ),
  ).toBeTruthy();
  expect(await repository.getPayload("baseline")).toMatchObject({
    content: "baseline-readable",
  });
}

async function assertExactlyOnce(
  repository: FileDesktopHistoryRepository,
  count: number,
): Promise<void> {
  const initial = await repository.open();
  const before = await repository.exportOperations({});
  for (let index = 1; index <= count; index++) {
    const id = `crash-operation-${index}`;
    expect(before.filter((entry) => entry.operationId === id)).toHaveLength(1);
    expect(await repository.getPayload(`crash-item-${index}`)).toMatchObject({
      content: `crash-content-${index}`,
    });
  }
  expect(initial.revisionVector["browser-crash"]).toEqual({
    wallTime: 100 + count,
    counter: 0,
  });
  expect((await repository.getCatalogSnapshot()).entries).toHaveLength(
    count + 1,
  );
  await repository.applyOperations(
    Array.from({ length: count }, (_, index) => operation(index + 1)),
  );
  expect((await repository.open()).revision).toBe(initial.revision);
  expect((await repository.open()).revisionVector).toEqual(
    initial.revisionVector,
  );
  expect(
    (await repository.exportOperations({})).map((entry) => entry.operationId),
  ).toEqual(before.map((entry) => entry.operationId));
}

describe("real SIGKILL desktop recovery", () => {
  it.each(points)(
    "recovers exactly once after %s",
    async (point) => {
      const base = await mkdtemp(join(tmpdir(), "kb-crash-gate-"));
      roots.push(base);
      const root = join(base, "profile");
      await killAt(base, point);
      if (point === "before-retention" || point === "after-retention") {
        const generations = await readdir(join(root, "generations"));
        expect(generations).toContain("generation-3");
        expect(generations).toContain("generation-4");
        expect(generations).toContain("generation-5");
        expect(generations.includes("generation-2")).toBe(
          point === "before-retention",
        );
      }
      const rotation = point.startsWith("rotation-");
      const encryptedMailbox = point.startsWith("encrypted-mailbox-");
      let crypto: ProfileCryptoService | undefined;
      if (encryptedMailbox) {
        const metadata = loadCryptoProfileMetadataFromManifest(
          JSON.parse(await readFile(join(root, "manifest.json"), "utf8")),
        );
        crypto = new ProfileCryptoService({
          metadata: metadata!,
          keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(91)),
        });
        expect(
          await crypto.unlockWithPassphrase("old-passphrase"),
        ).toMatchObject({ success: true });
      }
      if (rotation) {
        const metadata = loadCryptoProfileMetadataFromManifest(
          JSON.parse(await readFile(join(root, "manifest.json"), "utf8")),
        );
        expect(metadata).not.toBeNull();
        crypto = new ProfileCryptoService({
          metadata: metadata!,
          keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(91)),
        });
        const passphrase =
          point === "rotation-after-manifest"
            ? "new-passphrase"
            : "old-passphrase";
        expect(await crypto.unlockWithPassphrase(passphrase)).toMatchObject({
          success: true,
        });
        expect(
          await crypto.unlockWithPassphrase(
            passphrase === "new-passphrase"
              ? "old-passphrase"
              : "new-passphrase",
          ),
        ).toMatchObject({ success: false });
      }
      const repository = new FileDesktopHistoryRepository({
        root,
        actorId: "desktop-crash",
        cryptoProfile: crypto,
      });
      await assertGeneration(repository, root);
      if (rotation) {
        expect(await repository.getPayload("baseline")).toMatchObject({
          content: "baseline-readable",
        });
        expect((await repository.getCatalogSnapshot()).entries).toHaveLength(1);
        expect(
          (await readdir(join(root, "generations"))).filter((entry) =>
            entry.startsWith("generation-"),
          ),
        ).toHaveLength(2);
      } else if (encryptedMailbox && crypto) {
        const unlocked = crypto;
        await drainMailbox({
          profileRoot: root,
          batchSize: 1,
          decodeEnvelope: (bytes, id) =>
            unlocked.decodeMailbox(bytes, "mailbox-operation", id),
          openSealed: (bytes) => unlocked.openSealedMailbox(bytes),
          apply: async (operations) => {
            await repository.applyOperations(operations);
          },
          acknowledge: async (actorId, vector) => {
            await repository.persistMailboxAcknowledgement(actorId, vector);
          },
        });
        expect(await listIncomingRecords(root)).toEqual([]);
        await assertExactlyOnce(repository, 3);
        expect(await repository.getPayload("crash-item-2")).toMatchObject({
          content: "crash-content-2",
        });
      } else if (point.startsWith("mailbox-")) {
        await drainMailbox({
          profileRoot: root,
          batchSize: 1,
          decodeEnvelope: async (bytes) =>
            JSON.parse(new TextDecoder().decode(bytes)),
          openSealed: async () => {
            throw new Error("Unexpected sealed record");
          },
          apply: async (operations) => {
            await repository.applyOperations(operations);
          },
          acknowledge: async (actorId, vector) => {
            await repository.persistMailboxAcknowledgement(actorId, vector);
          },
        });
        expect(await listIncomingRecords(root)).toEqual([]);
        await assertExactlyOnce(repository, 3);
      } else if (point === "sync-before-ack") {
        const configDir = join(base, "config");
        const protector = createSecretProtector(process.platform);
        const service = createDesktopSyncService({
          profileRoot: root,
          configDir,
          platform: process.platform,
          protector,
          actorId: "desktop-crash",
          profileId: () => "crash-profile",
          repository: () => repository,
          crypto: () => null,
          isLocked: () => false,
          drainIntervalMs: 60_000,
          applyRemote: async (operations) => {
            await repository.applyOperations(operations);
          },
        });
        await service.start();
        const relay = await createNativeHostClient(configDir);
        try {
          await relay.waitFor((message) => message.type === "STATUS" && message.status.desktop === "live", "live recovery link", { timeoutMs: 10_000 });
          const reply = await relay.forward({
            protocolVersion: 1,
            id: "retry-push",
            type: "PUSH_OPERATIONS",
            operations: [operation(1)],
          });
          expect(reply).toMatchObject({
            type: "ACK",
            ack: { operationIds: ["crash-operation-1"] },
          });
        } finally {
          await relay.close();
          await service.stop();
        }
        await assertExactlyOnce(repository, 1);
      } else {
        const published = [
          "after-current-publication",
          "journal-cleanup",
          "after-journal-cleanup",
          "before-retention",
          "after-retention",
        ].includes(point);
        if (published) await assertExactlyOnce(repository, 1);
        else {
          expect(await repository.getPayload("crash-item-1")).toBeNull();
          expect((await repository.getCatalogSnapshot()).entries).toHaveLength(
            1,
          );
          await repository.applyOperations([operation(1)]);
          await assertExactlyOnce(repository, 1);
        }
      }
      await assertGeneration(repository, root);
      await repository.close();
    },
    30_000,
  );
});

describe("real SIGKILL encryption migration", () => {
  it.each(["encryption-after-stage", "encryption-before-manifest", "encryption-after-manifest", "encryption-after-cleanup"])("recovers a complete profile after %s", async point => {
    const base = await mkdtemp(join(tmpdir(), "kb-encryption-crash-"));
    roots.push(base);
    const root = join(base, "profile");
    await killAt(base, point);
    await recoverEncryptionMigration(root);
    const metadata = loadCryptoProfileMetadataFromManifest(JSON.parse(await readFile(join(root, "manifest.json"), "utf8")));
    expect(metadata).not.toBeNull();
    const crypto = metadata!.mode === "plain"
      ? ProfileCryptoService.createPlain(metadata!.profileId)
      : new ProfileCryptoService({ metadata: metadata!, keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(91)) });
    if (crypto.mode === "encrypted") expect(await crypto.unlockWithPassphrase("new-passphrase")).toMatchObject({ success: true });
    const repository = new FileDesktopHistoryRepository({ root, actorId: "desktop-crash", cryptoProfile: crypto });
    await assertGeneration(repository, root);
    expect((await repository.getCatalogSnapshot()).entries).toHaveLength(1);
    await repository.close();
  }, 15000);
});

describe("real SIGKILL recovery-key passphrase reset", () => {
  it.each(["reset-before-wrap", "reset-manifest", "reset-after-manifest"])("retains valid credentials after %s", async point => {
    const base = await mkdtemp(join(tmpdir(), "kb-reset-crash-"));
    roots.push(base);
    const root = join(base, "profile");
    await killAt(base, point);
    const metadata = loadCryptoProfileMetadataFromManifest(JSON.parse(await readFile(join(root, "manifest.json"), "utf8")));
    const crypto = new ProfileCryptoService({ metadata: metadata!, keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(91)) });
    const committed = point === "reset-after-manifest";
    expect(await crypto.unlockWithPassphrase(committed ? "new-passphrase" : "old-passphrase")).toMatchObject({ success: true });
    expect(await crypto.unlockWithPassphrase(committed ? "old-passphrase" : "new-passphrase")).toMatchObject({ success: false, error: "WRONG_PASSPHRASE" });
    crypto.lock();
    expect(await crypto.unlockWithRecoveryKey("abcdefghijklmnopqrst")).toMatchObject({ success: true });
    const repository = new FileDesktopHistoryRepository({ root, actorId: "desktop-crash", cryptoProfile: crypto });
    await assertGeneration(repository, root);
    await repository.close();
  }, 15000);
});
