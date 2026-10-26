import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncOperation } from "../../../src/shared/sync-contracts";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import { createFileLayout } from "../../../src-electron/repository/file-layout";
import {
  createMailboxWriter,
  drainMailbox,
  listIncomingRecords,
  MailboxFullError,
  type MailboxDrainDependencies,
} from "../../../src-electron/sync/mailbox";
import { deriveMailboxSealingKeys, openMailboxRecord } from "../../../src-electron/sync/mailbox-seal";

const roots: string[] = [];
async function root(): Promise<string> {
  const created = await mkdtemp(join(tmpdir(), "kb-mailbox-"));
  roots.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((entry) => rm(entry, { recursive: true, force: true })));
});

function upsert(operationId: string, wallTime: number, actorId = "actor-a", content = `clip ${operationId}`): SyncOperation {
  const id = `item-${operationId}`;
  return {
    schemaVersion: 1,
    operationId,
    actorId,
    clock: { wallTime, counter: 0, actorId },
    kind: "clip-upsert",
    targetId: id,
    encryptedBody: {
      mode: "none",
      body: { item: { id, type: "text", content, timestamp: wallTime, isPinned: false, source: "extension" } },
    },
  };
}

const plainDecode: Pick<MailboxDrainDependencies, "decodeEnvelope" | "openSealed"> = {
  decodeEnvelope: async (bytes) => JSON.parse(new TextDecoder().decode(bytes)),
  openSealed: async () => {
    throw new Error("plain profile");
  },
};

describe("mailbox writer", () => {
  it("stores one immutable file per operation for a plain profile", async () => {
    const profileRoot = await root();
    const writer = createMailboxWriter({ profileRoot, profileId: "p", mode: "plain", quotaBytes: 1 << 20 });
    const operation = upsert("op-1", 10);
    await writer.write([operation]);
    await writer.write([{ ...operation, encryptedBody: { mode: "none", body: { tampered: true } } }]);
    const records = await listIncomingRecords(profileRoot);
    expect(records.map((record) => record.name)).toEqual(["actor-a/op-1.json"]);
    expect(JSON.parse(await readFile(records[0]!.file, "utf8"))).toEqual(operation);
  });

  it("seals encrypted-profile records so only the mailbox key holder can read them", async () => {
    const profileRoot = await root();
    const keys = deriveMailboxSealingKeys(new Uint8Array(32).fill(7));
    const writer = createMailboxWriter({
      profileRoot,
      profileId: "profile-enc",
      mode: "encrypted",
      publicKey: keys.publicKey,
      quotaBytes: 1 << 20,
    });
    const operation = upsert("secret-op-id", 10, "secret-actor", "secret clipboard text");
    await writer.write([operation]);
    const [record] = await listIncomingRecords(profileRoot);
    expect(record!.name).toMatch(/^[A-Za-z0-9_-]{43}\.sealed$/);
    const bytes = new Uint8Array(await readFile(record!.file));
    const text = new TextDecoder().decode(bytes);
    for (const secret of ["secret-op-id", "secret-actor", "secret clipboard text", "item-secret-op-id"]) {
      expect(text).not.toContain(secret);
    }
    const opened = openMailboxRecord({ profileId: "profile-enc", keys, bytes });
    expect(JSON.parse(new TextDecoder().decode(opened))).toEqual(operation);
    expect(() => openMailboxRecord({ profileId: "other-profile", keys, bytes })).toThrow();
    const otherKeys = deriveMailboxSealingKeys(new Uint8Array(32).fill(8));
    expect(() => openMailboxRecord({ profileId: "profile-enc", keys: otherKeys, bytes })).toThrow();
    const tampered = new Uint8Array(bytes);
    tampered[tampered.length - 5] ^= 1;
    expect(() => openMailboxRecord({ profileId: "profile-enc", keys, bytes: tampered })).toThrow();
  });

  it("makes an encrypted re-send idempotent without revealing ids in the file name", async () => {
    const profileRoot = await root();
    const keys = deriveMailboxSealingKeys(new Uint8Array(32).fill(7));
    const writer = createMailboxWriter({
      profileRoot,
      profileId: "profile-enc",
      mode: "encrypted",
      publicKey: keys.publicKey,
      quotaBytes: 1 << 20,
    });
    const operation = upsert("secret-op-id", 10, "secret-actor");
    await writer.write([operation]);
    await writer.write([operation]);
    const records = await listIncomingRecords(profileRoot);
    expect(records).toHaveLength(1);
    expect(records[0]!.name).not.toMatch(/secret/);
  });

  it("admits against current usage: all-or-nothing batches, free resends, space freed by a drain", async () => {
    const profileRoot = await root();
    const writer = createMailboxWriter({ profileRoot, profileId: "p", mode: "plain", quotaBytes: 900 });
    await writer.write([upsert("op-1", 10)]);
    await expect(writer.write([upsert("op-2", 20), upsert("op-3", 30)])).rejects.toBeInstanceOf(MailboxFullError);
    expect((await listIncomingRecords(profileRoot)).map((record) => record.name)).toEqual(["actor-a/op-1.json"]);
    await writer.write([upsert("op-2", 20)]);
    // At capacity, resending an already published record writes nothing and succeeds.
    await expect(writer.write([upsert("op-3", 30)])).rejects.toBeInstanceOf(MailboxFullError);
    await writer.write([upsert("op-1", 10)]);
    // The desktop drains: the same (long-lived) writer sees the freed space.
    for (const record of await listIncomingRecords(profileRoot)) await rm(record.file);
    await writer.write([upsert("op-3", 30)]);
    expect((await listIncomingRecords(profileRoot)).map((record) => record.name)).toEqual(["actor-a/op-3.json"]);
  });

  it("keeps the quota when two host processes write at the same time", async () => {
    const profileRoot = await root();
    const size = new TextEncoder().encode(JSON.stringify(upsert("op-a1", 10, "actor-a"))).byteLength;
    const options = { profileRoot, profileId: "p", mode: "plain" as const, quotaBytes: size * 3 };
    const chrome = createMailboxWriter(options);
    const firefox = createMailboxWriter(options);
    const results = await Promise.allSettled([
      chrome.write([upsert("op-a1", 10, "actor-a"), upsert("op-a2", 11, "actor-a")]),
      firefox.write([upsert("op-b1", 12, "actor-b"), upsert("op-b2", 13, "actor-b")]),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: expect.any(MailboxFullError) });
    expect(await listIncomingRecords(profileRoot)).toHaveLength(2);
  });
});

describe("mailbox drain", () => {
  it("applies in clock order once, acknowledges per actor, and dead-letters bad records", async () => {
    const profileRoot = await root();
    const repository = new FileDesktopHistoryRepository({ root: profileRoot, actorId: "desktop-app" });
    await repository.open();
    const writer = createMailboxWriter({ profileRoot, profileId: "p", mode: "plain", quotaBytes: 1 << 20 });
    await writer.write([upsert("op-late", 30, "actor-a"), upsert("op-early", 10, "actor-b"), upsert("op-mid", 20, "actor-a")]);
    const incoming = createFileLayout(profileRoot).mailboxIncoming;
    await mkdir(join(incoming, "actor-c"), { recursive: true });
    await writeFile(join(incoming, "actor-c", "broken.json"), "{");
    await writeFile(join(incoming, "actor-c", "future.json"), JSON.stringify({ ...upsert("op-future", 40), schemaVersion: 2 }));
    await writeFile(join(incoming, "actor-c", "invalid.json"), JSON.stringify({ ...upsert("op-bad", 50), kind: "nope" }));
    await writeFile(join(incoming, "half-written.json.1234.tmp"), "{");

    const applied: string[][] = [];
    const acks: Array<[string, unknown]> = [];
    const reasons: string[] = [];
    const result = await drainMailbox({
      profileRoot,
      ...plainDecode,
      apply: async (operations) => {
        applied.push(operations.map((operation) => operation.operationId));
        await repository.applyOperations(operations);
      },
      acknowledge: async (actorId, vector) => {
        acks.push([actorId, vector]);
      },
      onDeadLetter: (reason) => reasons.push(reason),
    });

    expect(result).toEqual({ applied: 3, deadLettered: 3, deferred: 0 });
    expect(applied).toEqual([["op-early", "op-mid", "op-late"]]);
    expect(new Map(acks)).toEqual(
      new Map([
        ["actor-a", { "actor-a": { wallTime: 30, counter: 0 } }],
        ["actor-b", { "actor-b": { wallTime: 10, counter: 0 } }],
      ]),
    );
    expect(reasons.sort()).toEqual(["INVALID_OPERATION", "UNREADABLE", "UNSUPPORTED_SCHEMA"]);
    expect(await listIncomingRecords(profileRoot)).toEqual([]);
    const deadLetters = await readdir(createFileLayout(profileRoot).mailboxDeadLetter);
    expect(deadLetters).toHaveLength(3);
    expect(deadLetters.join(" ")).not.toMatch(/broken|future|invalid/);
    await expect(repository.getPayload("item-op-mid")).resolves.toMatchObject({ content: "clip op-mid" });
    await repository.close();
  });

  it("keeps records it cannot decode yet (key store unavailable) instead of dead-lettering them", async () => {
    const profileRoot = await root();
    const keys = deriveMailboxSealingKeys(new Uint8Array(32).fill(7));
    const writer = createMailboxWriter({
      profileRoot,
      profileId: "profile-enc",
      mode: "encrypted",
      publicKey: keys.publicKey,
      quotaBytes: 1 << 20,
    });
    await writer.write([upsert("op-1", 10)]);
    const apply = vi.fn();
    const result = await drainMailbox({
      profileRoot,
      decodeEnvelope: vi.fn(),
      openSealed: async () => {
        throw Object.assign(new Error("key store"), { code: "WINDOWS_KEY_STORE_UNAVAILABLE" });
      },
      isRecordFailure: (error) => (error as { code?: string }).code === "AUTHENTICATION_FAILED",
      apply,
      acknowledge: vi.fn(),
    });
    expect(result).toEqual({ applied: 0, deadLettered: 0, deferred: 1 });
    expect(apply).not.toHaveBeenCalled();
    expect(await listIncomingRecords(profileRoot)).toHaveLength(1);
  });

  it("leaves records in place when applying fails and replays them as no-ops after a crash", async () => {
    const profileRoot = await root();
    const repository = new FileDesktopHistoryRepository({ root: profileRoot, actorId: "desktop-app" });
    await repository.open();
    const writer = createMailboxWriter({ profileRoot, profileId: "p", mode: "plain", quotaBytes: 1 << 20 });
    const operation = upsert("op-1", 10);
    await writer.write([operation]);

    const locked = await drainMailbox({
      profileRoot,
      ...plainDecode,
      apply: async () => {
        throw Object.assign(new Error("locked"), { code: "PROFILE_LOCKED" });
      },
      acknowledge: vi.fn(),
    });
    expect(locked).toEqual({ applied: 0, deadLettered: 0, deferred: 1 });
    expect(await listIncomingRecords(profileRoot)).toHaveLength(1);

    // Applied, but the acknowledgement could not be stored: the record stays for replay.
    const unacknowledged = await drainMailbox({
      profileRoot,
      ...plainDecode,
      apply: async (operations) => {
        await repository.applyOperations(operations);
      },
      acknowledge: async () => {
        throw new Error("disk full");
      },
    });
    expect(unacknowledged).toEqual({ applied: 0, deadLettered: 0, deferred: 1 });
    expect(await listIncomingRecords(profileRoot)).toHaveLength(1);

    // The replay applies nothing new: the commit above already holds it.
    const revision = (await repository.open()).revision;
    const commits: number[] = [];
    await drainMailbox({
      profileRoot,
      ...plainDecode,
      apply: async (operations) => {
        commits.push((await repository.applyOperations(operations)).revision);
      },
      acknowledge: vi.fn(),
    });
    expect(commits).toEqual([revision]);
    expect(await listIncomingRecords(profileRoot)).toEqual([]);
    await repository.close();
  });
});
