// @vitest-environment node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createNativeHostClient, type HostMessage } from "../../helpers/native-host-client";
import type { SyncOperation } from "../../../src/shared/sync-contracts";
import { MemoryWindowsKeyStore, ProfileCryptoService } from "../../../src-electron/crypto/profile-crypto";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import { createSecretProtector, readDesktopEndpoint, writeDesktopEndpoint } from "../../../src-electron/sync/desktop-endpoint";
import { createDesktopSyncService, type DesktopSyncService } from "../../../src-electron/sync/desktop-sync-service";
import { listIncomingRecords } from "../../../src-electron/sync/mailbox";

/**
 * Plan Task 12 integration: the bundled native host writes one immutable
 * mailbox record per operation while Electron is closed; Electron applies it
 * exactly once at startup; with Electron running the same host relays live.
 */

let base: string;
let profileRoot: string;
let configDir: string;
let repository: FileDesktopHistoryRepository;
const applied: string[] = [];

const operation: SyncOperation = {
  schemaVersion: 1,
  operationId: "op-offline-1",
  actorId: "actor-a",
  clock: { wallTime: 1_000, counter: 0, actorId: "actor-a" },
  kind: "clip-upsert",
  targetId: "item-offline-1",
  encryptedBody: {
    mode: "none",
    body: {
      item: { id: "item-offline-1", type: "text", content: "written offline", timestamp: 1_000, isPinned: false, source: "extension" },
    },
  },
};

function desktop(): DesktopSyncService {
  return createDesktopSyncService({
    profileRoot,
    configDir,
    platform: process.platform,
    protector: createSecretProtector(process.platform),
    actorId: "desktop-app",
    profileId: () => "desktop",
    repository: () => repository,
    crypto: () => null,
    isLocked: () => false,
    applyRemote: async (operations) => {
      const commit = await repository.applyOperations(operations);
      applied.push(...commit.operations.map((entry) => entry.operationId));
    },
    drainIntervalMs: 60_000,
  });
}

/** Runs the native executable like a browser, keeping replies separate from events. */
async function host(
  messages: HostMessage[],
  options: {
    configDir?: string;
    afterFirstHello?: () => Promise<void>;
    requireLiveStatusEvent?: boolean;
  } = {},
): Promise<{ replies: HostMessage[]; events: HostMessage[] }> {
  const client = await createNativeHostClient(options.configDir ?? configDir, { hello: false });
  const replies: HostMessage[] = [];
  try {
    for (const [index, message] of messages.entries()) {
      replies.push(await client.forward(message));
      if (index === 0 && message.type === "HELLO") {
        await options.afterFirstHello?.();
        if (options.requireLiveStatusEvent && replies[0]?.status?.desktop !== "live") {
          await client.waitFor(
            (candidate) => candidate.replyTo === undefined && candidate.type === "STATUS" && candidate.status.desktop === "live",
            "the live STATUS event after HELLO",
            { timeoutMs: 10_000 },
          );
        }
      }
    }
  } finally {
    const exit = await client.close();
    expect(exit).toEqual({ code: 0, signal: null });
    expect(Buffer.concat(client.stderr).toString("utf8")).toBe("");
  }
  return { replies, events: client.messages.filter((message) => message.replyTo === undefined) };
}

async function waitForDesktopStatus(
  service: DesktopSyncService,
  expected: "offline" | "connecting" | "live" | "error",
): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if ((await service.getStatus()) === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`desktop sync did not reach ${expected}`);
}

const hello = { protocolVersion: 1, id: "hello-0001", type: "HELLO", client: { kind: "chrome" } };
const push = (id: string, operations: SyncOperation[]) => ({
  protocolVersion: 1,
  id,
  type: "PUSH_OPERATIONS",
  operations,
});

const mailbox = {
  readIncoming: async () =>
    Promise.all(
      (await listIncomingRecords(profileRoot)).map(async (record) => JSON.parse(await readFile(record.file, "utf8"))),
    ),
  readIncomingFiles: async () => (await listIncomingRecords(profileRoot)).map((record) => record.name),
};

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "kb-offline-sync-"));
  profileRoot = join(base, "profile");
  configDir = join(base, "native-host");
  repository = new FileDesktopHistoryRepository({ root: profileRoot, actorId: "desktop-app" });
  await repository.open();
  // Electron ran once (publishing its endpoint), then quit.
  const first = desktop();
  await first.start();
  await first.stop();
}, 60_000);

afterAll(async () => {
  await repository.close();
  await rm(base, { recursive: true, force: true });
});

describe("native host offline mailbox and live relay", () => {
  it("stores one immutable operation when Electron is offline", async () => {
    const { replies } = await host([hello, push("push-00001", [operation]), push("push-00002", [operation])]);
    expect(replies[0]).toMatchObject({
      type: "STATUS",
      status: { desktop: "offline", mailbox: "available", profile: "plain" },
    });
    expect(replies[1]).toMatchObject({ type: "ACK", replyTo: "push-00001", ack: { operationIds: [operation.operationId] } });
    expect(replies[2]).toMatchObject({ type: "ACK", replyTo: "push-00002" });
    expect(await mailbox.readIncoming()).toEqual([operation]);
    expect(await mailbox.readIncomingFiles()).toEqual([`actor-a/${operation.operationId}.json`]);
  });

  it("applies mailbox records exactly once when Electron starts, including after a restart", async () => {
    const service = desktop();
    await service.start();
    await service.drain();
    await service.stop();
    expect(applied).toEqual([operation.operationId]);
    await expect(repository.getPayload("item-offline-1")).resolves.toMatchObject({ content: "written offline" });
    expect(await mailbox.readIncomingFiles()).toEqual([]);

    const restarted = desktop();
    await restarted.start();
    await restarted.drain();
    await restarted.stop();
    expect(applied).toEqual([operation.operationId]);
  });

  it("relays live to a running Electron instead of writing the mailbox", async () => {
    const service = desktop();
    await service.start();
    try {
      const live = { ...operation, operationId: "op-live-1", clock: { ...operation.clock, wallTime: 2_000 } };
      const { replies, events } = await host(
        [hello, push("push-00003", [live])],
        {
          afterFirstHello: () => waitForDesktopStatus(service, "live"),
          requireLiveStatusEvent: true,
        },
      );
      expect(
        [...replies, ...events].some(
          (reply) => reply.type === "STATUS" && reply.status?.desktop === "live",
        ),
      ).toBe(true);
      expect(replies[1]).toMatchObject({ type: "ACK", ack: { actorId: "desktop-app", operationIds: ["op-live-1"] } });
      expect(applied).toEqual([operation.operationId, "op-live-1"]);
      expect(await mailbox.readIncomingFiles()).toEqual([]);
    } finally {
      await service.stop();
    }
  });

  it("rejects an offline mailbox write over quota and reports full status without persisting it", async () => {
    const quotaConfig = join(base, "quota-config");
    const quotaProfile = join(base, "quota-profile");
    const descriptor = (await readDesktopEndpoint(configDir))!;
    await writeDesktopEndpoint(quotaConfig, { ...descriptor, profileRoot: quotaProfile, mailboxQuotaBytes: 1 });
    const { replies } = await host([
      hello,
      push("push-quota", [{ ...operation, operationId: "op-over-quota" }]),
      { ...hello, id: "hello-quota" },
      { protocolVersion: 1, id: "diag-quota", type: "DIAGNOSTICS" },
    ], { configDir: quotaConfig });
    expect(replies[1]).toMatchObject({
      type: "ERROR", replyTo: "push-quota",
      error: { code: "MAILBOX_FULL", message: "The offline mailbox is full", retryable: false },
    });
    expect(replies[2]).toMatchObject({ type: "STATUS", status: { desktop: "offline", mailbox: "full", profile: "plain" } });
    expect(replies[3]).toMatchObject({ type: "DIAGNOSTICS", diagnostics: { mailbox: "full", errors: 1, lastErrorCode: "MAILBOX_FULL" } });
    expect(await listIncomingRecords(quotaProfile)).toEqual([]);
  });
});

describe("encrypted profile offline mailbox", () => {
  it("seals host-written records, rejects plaintext, and applies them once after Electron starts", { timeout: 60_000 }, async () => {
    const root = join(base, "encrypted");
    const encryptedProfile = join(root, "profile");
    const encryptedConfig = join(root, "native-host");
    const crypto = new ProfileCryptoService({ keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(3)) });
    await crypto.createEncryptedProfile({ profileId: "enc-profile", passphrase: "correct horse battery staple" });
    const encryptedRepository = new FileDesktopHistoryRepository({
      root: encryptedProfile,
      actorId: "desktop-app",
      cryptoProfile: crypto,
    });
    await encryptedRepository.open();
    const appliedHere: string[] = [];
    const service = () =>
      createDesktopSyncService({
        profileRoot: encryptedProfile,
        configDir: encryptedConfig,
        platform: process.platform,
        protector: createSecretProtector(process.platform),
        actorId: "desktop-app",
        profileId: () => crypto.profileId,
        repository: () => encryptedRepository,
        crypto: () => crypto,
        isLocked: () => crypto.locked,
        applyRemote: async (operations) => {
          const commit = await encryptedRepository.applyOperations(operations);
          appliedHere.push(...commit.operations.map((entry) => entry.operationId));
        },
        drainIntervalMs: 60_000,
      });
    const first = service();
    await first.start();
    await first.stop();

    const secretText = "sealed offline secret";
    const item = { id: "item-enc-1", type: "text", content: secretText, timestamp: 3_000, isPinned: false, source: "extension" };
    const encrypted: SyncOperation = {
      schemaVersion: 1,
      operationId: "op-enc-1",
      actorId: "actor-e",
      clock: { wallTime: 3_000, counter: 0, actorId: "actor-e" },
      kind: "clip-upsert",
      targetId: item.id,
      encryptedBody: await crypto.encryptSyncBody({ kind: "clip-upsert", targetId: item.id, body: { item } }),
    };
    const plaintext = { ...operation, operationId: "op-plain-in-encrypted" };
    const previousConfig = configDir;
    configDir = encryptedConfig;
    try {
      const { replies } = await host([hello, push("push-e0001", [encrypted]), push("push-e0002", [plaintext]), push("push-e0003", [encrypted])]);
      expect(replies[0]).toMatchObject({ type: "STATUS", status: { desktop: "offline", profile: "encrypted" } });
      expect(replies[1]).toMatchObject({ type: "ACK", ack: { operationIds: ["op-enc-1"] } });
      expect(replies[2]).toMatchObject({ type: "ERROR", error: { code: "PLAINTEXT_IN_ENCRYPTED_PROFILE" } });
      expect(replies[3]).toMatchObject({ type: "ACK", ack: { operationIds: ["op-enc-1"] } });
    } finally {
      configDir = previousConfig;
    }
    const records = await listIncomingRecords(encryptedProfile);
    expect(records).toHaveLength(1);
    expect(records[0]!.kind).toBe("sealed");
    const onDisk = await readFile(records[0]!.file, "utf8");
    for (const secret of [secretText, "op-enc-1", "actor-e", "item-enc-1"]) expect(onDisk).not.toContain(secret);

    const started = service();
    await started.start();
    await started.drain();
    await started.stop();
    expect(appliedHere).toEqual(["op-enc-1"]);
    await expect(encryptedRepository.getPayload("item-enc-1")).resolves.toMatchObject({ content: secretText });
    expect(await listIncomingRecords(encryptedProfile)).toEqual([]);
    await encryptedRepository.close();
  });
});
