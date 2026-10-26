// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SurfaceSyncStatus } from "../../../src/shared/surface-client";
import { SYNC_RECORD_TYPE_BY_KIND, type SyncOperation } from "../../../src/shared/sync-contracts";
import { createLocalDesktopRelay } from "../../../native-host/local-desktop-client";
import type { DesktopRelay } from "../../../native-host/host-runtime";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import {
  createSecretProtector,
  readDesktopEndpoint,
  readLinkSecret,
} from "../../../src-electron/sync/desktop-endpoint";
import { LinkConnection, linkProof, type LinkMessage } from "../../../src-electron/sync/desktop-link";
import { createDesktopSyncService, type DesktopSyncService } from "../../../src-electron/sync/desktop-sync-service";
import { listIncomingRecords } from "../../../src-electron/sync/mailbox";
import { deriveMailboxSealingKeys } from "../../../src-electron/sync/mailbox-seal";
import type { ProfileCryptoService } from "../../../src-electron/crypto/profile-crypto";

const cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** Real I/O under load (fsync, sockets) can outlast vi.waitFor's 1 s default. */
const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 50 });

const protector = createSecretProtector("linux");

function upsert(operationId: string, wallTime: number): SyncOperation {
  const id = `item-${operationId}`;
  return {
    schemaVersion: 1,
    operationId,
    actorId: "browser-a",
    clock: { wallTime, counter: 0, actorId: "browser-a" },
    kind: "clip-upsert",
    targetId: id,
    encryptedBody: {
      mode: "none",
      body: { item: { id, type: "text", content: `clip ${operationId}`, timestamp: wallTime, isPinned: false, source: "extension" } },
    },
  };
}

async function setup(options: { locked?: () => boolean } = {}) {
  const base = await mkdtemp(join(tmpdir(), "kb-sync-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  const profileRoot = join(base, "profile");
  const configDir = join(base, "cfg");
  const repository = new FileDesktopHistoryRepository({ root: profileRoot, actorId: "desktop-app" });
  await repository.open();
  cleanup.push(() => repository.close());
  const statuses: SurfaceSyncStatus[] = [];
  const applied: string[] = [];
  const service = createDesktopSyncService({
    profileRoot,
    configDir,
    platform: process.platform,
    protector,
    actorId: "desktop-app",
    profileId: () => "desktop",
    repository: () => repository,
    crypto: () => null,
    isLocked: options.locked ?? (() => false),
    applyRemote: async (operations) => {
      applied.push(...operations.map((operation) => operation.operationId));
      await repository.applyOperations(operations);
    },
    onStatus: (status) => statuses.push(status),
    drainIntervalMs: 60_000,
  });
  cleanup.push(() => service.stop());
  return { base, profileRoot, configDir, repository, service, statuses, applied };
}

async function relayFor(configDir: string): Promise<DesktopRelay> {
  const relay = await createLocalDesktopRelay({ configDir, protector, retryMs: 100 });
  cleanup.push(() => relay.close());
  return relay;
}

const request = <T extends object>(type: string, id: string, body: T) =>
  ({ protocolVersion: 1, id, type, ...body }) as never;

describe("desktop sync service", () => {
  it("serves an authenticated host live: push applies, pull exports, status follows the session", async () => {
    const { configDir, service, statuses, repository } = await setup();
    await service.start();
    const relay = await relayFor(configDir);
    expect(relay.state()).toBe("live");
    expect(relay.profileMode()).toBe("plain");
    await waitFor(async () => expect(await service.getStatus()).toBe("live"));

    const ack = (await relay.forward(
      request("PUSH_OPERATIONS", "push-00001", { operations: [upsert("op-1", 10)] }),
    )) as { type: string; ack: { actorId: string; operationIds: string[]; vector: Record<string, unknown> } };
    expect(ack).toMatchObject({ type: "ACK", ack: { actorId: "desktop-app", operationIds: ["op-1"] } });
    expect(ack.ack.vector).toHaveProperty("browser-a");
    await expect(repository.getPayload("item-op-1")).resolves.toMatchObject({ content: "clip op-1" });

    const pulled = (await relay.forward(
      request("PULL_OPERATIONS", "pull-00001", { since: {}, limit: 10 }),
    )) as { type: string; operations: SyncOperation[] };
    expect(pulled.type).toBe("PUSH_OPERATIONS");
    expect(pulled.operations.map((operation) => operation.operationId)).toContain("op-1");

    relay.close();
    await waitFor(async () => expect(await service.getStatus()).toBe("offline"));
    expect(statuses).toEqual(["live", "offline"]);
  });

  it("rejects a peer that cannot prove the link secret and answers expired requests with TIMEOUT", async () => {
    const { configDir, service } = await setup();
    await service.start();
    const descriptor = (await readDesktopEndpoint(configDir))!;
    const secret = (await readLinkSecret(configDir, protector))!;

    const talk = (proofSecret: Uint8Array, after: (connection: LinkConnection) => void) =>
      new Promise<LinkMessage[]>((resolve) => {
        const received: LinkMessage[] = [];
        const connection: LinkConnection = new LinkConnection(
          createConnection(descriptor.endpoint),
          (message) => {
            received.push(message);
            if (message.type === "challenge") {
              const clientNonce = "c".repeat(43);
              connection.send({
                link: 1,
                type: "auth",
                clientNonce,
                proof: linkProof(proofSecret, "client", message.nonce, clientNonce),
              });
            } else if (message.type === "ready") {
              after(connection);
            } else if (message.type === "response") {
              connection.close();
            }
          },
          () => resolve(received),
        );
      });

    const impostor = await talk(new Uint8Array(32).fill(1), () => undefined);
    expect(impostor.map((message) => message.type)).toEqual(["challenge"]);
    expect(await service.getStatus()).toBe("offline");

    const expired = await talk(secret, (connection) =>
      connection.send({
        link: 1,
        type: "request",
        requestId: "req-000001",
        deadline: Date.now() - 1,
        message: request("PULL_OPERATIONS", "pull-00001", { since: {}, limit: 1 }),
      }),
    );
    expect(expired.at(-1)).toMatchObject({ type: "response", message: { type: "ERROR", error: { code: "TIMEOUT" } } });
  });

  it("queues pushes while locked, notifies the host, and applies them on unlock", async () => {
    let locked = true;
    const { configDir, profileRoot, service, applied } = await setup({ locked: () => locked });
    await service.start();
    const relay = await relayFor(configDir);
    const events: unknown[] = [];
    relay.onEvent((event) => events.push(event));

    const ack = await relay.forward(request("PUSH_OPERATIONS", "push-00001", { operations: [upsert("op-locked", 10)] }));
    expect(ack).toMatchObject({ type: "ACK", ack: { operationIds: ["op-locked"] } });
    expect(applied).toEqual([]);
    expect(await listIncomingRecords(profileRoot)).toHaveLength(1);
    await expect(relay.forward(request("PULL_OPERATIONS", "pull-00001", { since: {}, limit: 1 }))).resolves.toMatchObject({
      type: "ERROR",
      error: { code: "PROFILE_LOCKED" },
    });

    service.notifyLockChanged(true);
    await waitFor(() => expect(events).toContainEqual(expect.objectContaining({ type: "LOCK", reason: "desktop-locked" })));

    locked = false;
    service.notifyLockChanged(false);
    await waitFor(() => expect(applied).toEqual(["op-locked"]));
    await waitFor(async () => expect(await listIncomingRecords(profileRoot)).toEqual([]));
  });

  it("serves an encrypted profile's operations only on a link bound by a handoff, and closes it on revoke", async () => {
    const base = await mkdtemp(join(tmpdir(), "kb-sync-bound-"));
    cleanup.push(() => rm(base, { recursive: true, force: true }));
    const configDir = join(base, "cfg");
    const repository = new FileDesktopHistoryRepository({ root: join(base, "profile"), actorId: "desktop-app" });
    await repository.open();
    cleanup.push(() => repository.close());
    const crypto = {
      mode: "encrypted",
      locked: false,
      mailboxSealingPublicKey: async () => deriveMailboxSealingKeys(new Uint8Array(32).fill(1)).publicKey,
    } as unknown as ProfileCryptoService;
    const paired = new Set(["pairing-0001"]);
    const applied: string[] = [];
    const service: DesktopSyncService = createDesktopSyncService({
      profileRoot: join(base, "profile"),
      configDir,
      platform: process.platform,
      protector,
      actorId: "desktop-app",
      profileId: () => "profile-1",
      repository: () => repository,
      crypto: () => crypto,
      isLocked: () => false,
      applyRemote: async (operations) => {
        applied.push(...operations.map((operation) => operation.operationId));
      },
      pairing: {
        handlePairRequest: async () => ({ status: "rejected" }),
        handleKeySession: async (request) =>
          paired.has(request.pairingId)
            ? { ok: true, reply: { desktopEphemeralKey: "REVTSw", wrappedKey: "V1JBUA", signature: "U0lH", expiresAt: Date.now() + 60_000 } }
            : { ok: false, code: "NOT_PAIRED" },
        isPaired: async (pairingId) => paired.has(pairingId),
      },
      drainIntervalMs: 60_000,
    });
    cleanup.push(() => service.stop());
    await service.start();
    const relay = await relayFor(configDir);
    const encrypted: SyncOperation = {
      schemaVersion: 1,
      operationId: "op-enc",
      actorId: "browser-a",
      clock: { wallTime: 1, counter: 0, actorId: "browser-a" },
      kind: "pin-set",
      targetId: "clip-1",
      encryptedBody: {
        mode: "aes-256-gcm",
        keyVersion: 1,
        nonce: "AAAAAAAAAAAAAAAA",
        ciphertext: "AAAAAAAAAAAAAAAAAAAAAAAA",
        aad: { profileId: "profile-1", recordType: SYNC_RECORD_TYPE_BY_KIND["pin-set"], recordId: "clip-1", schemaVersion: 1 },
      },
    };
    const pushEncrypted = (id: string) => relay.forward(request("PUSH_OPERATIONS", id, { operations: [encrypted] }));
    const handoff = () =>
      relay.forward(
        request("OPEN_KEY_SESSION", "key-000001", {
          session: {
            profileId: "profile-1",
            pairingId: "pairing-0001",
            browserEphemeralKey: "QkVQSw",
            nonce: "Tk9OQ0U",
            browserSignature: "U0lHTg",
          },
        }),
      );

    await expect(pushEncrypted("push-00001")).resolves.toMatchObject({ type: "ERROR", error: { code: "NOT_PAIRED" } });
    await expect(handoff()).resolves.toMatchObject({ type: "OPEN_KEY_SESSION" });
    await expect(pushEncrypted("push-00002")).resolves.toMatchObject({ type: "ACK" });
    expect(applied).toEqual(["op-enc"]);

    paired.delete("pairing-0001");
    service.notifyPairingRevoked("pairing-0001");
    await waitFor(() => expect(relay.state()).toBe("offline"));
    await waitFor(() => expect(relay.state()).toBe("live"));
    await expect(pushEncrypted("push-00003")).resolves.toMatchObject({ type: "ERROR", error: { code: "NOT_PAIRED" } });
    expect(applied).toEqual(["op-enc"]);
  });
});
