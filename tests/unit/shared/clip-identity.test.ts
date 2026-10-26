// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clipIdFor, deriveClipIdKey, PLAIN_CLIP_ID_KEY } from "../../../src/shared/clip-identity";
import { mergeSharedSettings, splitUserSettings, type SharedSettings } from "../../../src/shared/desktop-settings";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";
import { NATIVE_PROTOCOL_VERSION, type NativeMessage } from "../../../src/shared/native-protocol";
import { materializeQuickSlots, mergeOperations, createSyncReplicaState } from "../../../src/shared/sync-merge";
import type { SyncOperation } from "../../../src/shared/sync-contracts";
import type { ClipboardItem } from "../../../src/shared/types";
import { BrowserHistoryRepository } from "../../../src-bex/browser-history-repository";
import { BrowserQuickSlotRepository } from "../../../src-bex/browser-quick-slot-repository";
import { createBrowserSync } from "../../../src-bex/browser-sync";
import { createBrowserClipIdentity } from "../../../src-bex/clip-identity";
import type { HistoryStorageArea } from "../../../src-bex/history-repository";
import type { NativeRequestBody } from "../../../src-bex/native-host-bridge";
import { MemoryWindowsKeyStore, ProfileCryptoService } from "../../../src-electron/crypto/profile-crypto";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function memoryArea(): HistoryStorageArea {
  const data = new Map<string, unknown>();
  return {
    async get(keys) {
      if (keys === null) return Object.fromEntries(data);
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => data.has(key)).map((key) => [key, structuredClone(data.get(key))]));
    },
    async set(values) {
      for (const [key, value] of Object.entries(values)) data.set(key, structuredClone(value));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) data.delete(key);
    },
  };
}

async function desktop(actorId = "desktop-app", deduplicateContent = true) {
  const root = await mkdtemp(join(tmpdir(), "kb-clip-identity-"));
  roots.push(root);
  const repository = new FileDesktopHistoryRepository({ root, actorId, profileId: "profile", deduplicateContent });
  await repository.open();
  return repository;
}

const text = (id: string, content: string, timestamp: number, extra: Partial<ClipboardItem> = {}): ClipboardItem => ({
  id,
  type: "text",
  content,
  timestamp,
  isPinned: false,
  source: "desktop",
  ...extra,
});

describe("content-derived clip identity", () => {
  it("preserves every file path byte in identity and separates file and text clips", async () => {
    const path = "/tmp/report  final.txt ";
    const id = await clipIdFor(PLAIN_CLIP_ID_KEY, "file", path);
    expect(await clipIdFor(PLAIN_CLIP_ID_KEY, "file", path.trim())).not.toBe(id);
    expect(await clipIdFor(PLAIN_CLIP_ID_KEY, "file", path.replace("  ", " "))).not.toBe(id);
    expect(await clipIdFor(PLAIN_CLIP_ID_KEY, "text", path)).not.toBe(id);
  });

  it("keeps distinct browser file paths while recapturing the exact reference", async () => {
    const history = new BrowserHistoryRepository(memoryArea());
    for (const [id, path] of [["spaced", "/tmp/report.txt "], ["plain", "/tmp/report.txt"], ["recapture", "/tmp/report.txt "]] as const) {
      await history.put(text(id, path, 1, { type: "file", files: [{ path, name: "report.txt", size: 1, extension: "txt" }] }));
    }
    expect((await history.getCatalogSnapshot()).entries.map(entry => entry.id).sort()).toEqual(["plain", "spaced"]);
    expect((await history.getPayload("spaced"))?.content).toBe("/tmp/report.txt ");
  });

  it("deduplicates desktop file references only when their paths match exactly", async () => {
    const repository = await desktop();
    for (const [id, path] of [["spaced", "/tmp/report.txt "], ["plain", "/tmp/report.txt"], ["recapture", "/tmp/report.txt "]] as const) {
      await repository.transact([{ type: "add", item: text(id, path, 1, { type: "file", files: [{ path, name: "report.txt", size: 1, extension: "txt" }] }) }]);
    }
    expect((await repository.getCatalogSnapshot()).entries.map(entry => entry.id).sort()).toEqual(["plain", "recapture"]);
    expect((await repository.getPayload("recapture"))?.content).toBe("/tmp/report.txt ");
    await repository.close();
  });

  it("names equal content equally on every surface, keyed per profile", async () => {
    const plain = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "hello world");
    expect(plain).toMatch(/^c-[A-Za-z0-9_-]{22}$/);
    expect(await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "  hello world\r\n")).toBe(plain);
    expect(await clipIdFor(PLAIN_CLIP_ID_KEY, "code", "hello world")).not.toBe(plain);
    expect(await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "hello world!")).not.toBe(plain);

    // The encrypted profile's key: same on desktop and on a browser holding the master key.
    const crypto = new ProfileCryptoService({ keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(3)) });
    await crypto.createEncryptedProfile({ profileId: "enc", passphrase: "correct horse battery staple" });
    const desktopKey = await crypto.clipIdKey();
    const browserKey = await deriveClipIdKey(crypto.exportMasterKeyForHandoff());
    expect(browserKey).toEqual(desktopKey);
    const keyed = await clipIdFor(desktopKey, "text", "hello world");
    expect(keyed).not.toBe(plain); // the relay cannot name content without the key
  });

  it("the same content copied on the browser and on the desktop is one clip after sync", async () => {
    const repository = await desktop();
    const storage = memoryArea();
    const identify = (item: Pick<ClipboardItem, "type" | "content">) => clipIdFor(PLAIN_CLIP_ID_KEY, item.type, item.content);
    const history = new BrowserHistoryRepository(storage, { identify });
    const slots = new BrowserQuickSlotRepository(storage);
    let shared: SharedSettings = splitUserSettings(createDefaultUserSettings()).shared;
    let n = 0;
    const reply = (body: object) => ({ protocolVersion: NATIVE_PROTOCOL_VERSION, id: `rep-${String(++n).padStart(6, "0")}`, ...body }) as NativeMessage;
    const sync = createBrowserSync({
      storage,
      history,
      slots,
      settings: { getShared: async () => shared, applyShared: async (patch) => void (shared = mergeSharedSettings(shared, patch)) },
      bridge: {
        status: () => ({ sync: "live", desktop: "live", mailbox: "available", profile: "plain" }),
        request: async (body: NativeRequestBody) => {
          if (body.type === "PUSH_OPERATIONS") {
            await repository.applyOperations(body.operations);
            return reply({ type: "ACK", ack: { actorId: "desktop-app", vector: {}, operationIds: body.operations.map((op) => op.operationId) } });
          }
          if (body.type === "PULL_OPERATIONS") {
            return reply({ type: "PUSH_OPERATIONS", operations: await repository.exportOperations(body.since, body.limit) });
          }
          return reply({ type: "STATUS", status: { hostVersion: "x", desktop: "live", mailbox: "available", profile: "plain" } });
        },
      },
      keys: { sessionKey: () => null, profileId: async () => null },
    });

    // Desktop runtime names its capture by content (identifyAddedItems)…
    const id = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "copied everywhere");
    await repository.transact([{ type: "add", item: text(id, "copied everywhere", 1_000) }]);
    // …and the browser captures the same text with a random id.
    await history.put(text("random-browser-id", "copied everywhere", 2_000, { source: "extension" }));
    await sync.reconcileLocal();
    await sync.sync();
    await sync.reconcileLocal();
    await sync.sync();

    const desktopEntries = (await repository.getCatalogSnapshot()).entries;
    const browserEntries = (await history.getCatalogSnapshot()).entries;
    expect(desktopEntries.map((entry) => entry.id)).toEqual([id]);
    expect(browserEntries.map((entry) => entry.id)).toEqual([id]);
    expect(desktopEntries[0]!.timestamp).toBe(2_000); // the newer capture's clock won
    await repository.close();
  });

  it("renames existing browser clips when the key changes, merging duplicates and moving slots", async () => {
    const storage = memoryArea();
    const slots = new BrowserQuickSlotRepository(storage);
    // One repository, named through the identity it reports key changes to.
    const identity = createBrowserClipIdentity({
      storage,
      onKeyChanged: async (identify) => {
        await history.rekey(identify);
        const renames = await history.pendingRenames();
        await slots.rename(renames);
        await history.clearPendingRenames(renames);
      },
    });
    const history = new BrowserHistoryRepository(storage, { identify: identity.identify });
    await history.replace([
      text("old-a", "shared text", 1_000, { source: "extension" }),
      text("old-b", "shared text ", 2_000, { source: "extension", isPinned: true }),
      text("old-c", "other", 3_000, { source: "extension" }),
    ]);
    // Both duplicates are slotted: the surviving (newer) clip keeps its own slot.
    await slots.assign(2, "old-a");
    await slots.assign(5, "old-b");
    // Deleted before the key change: Undo brings it back under the new id.
    const deleted = await history.delete(["old-c"]);
    const master = new Uint8Array(32).fill(9);
    await identity.adopt({ profileId: "enc", masterKey: master });
    const key = await deriveClipIdKey(master);
    const shared = await clipIdFor(key, "text", "shared text");
    const other = await clipIdFor(key, "text", "other");
    expect((await history.getCatalogSnapshot()).entries.map((entry) => entry.id)).toEqual([shared]);
    expect(await slots.list()).toEqual([{ slot: 5, itemId: shared }]);
    expect(await history.pendingRenames()).toEqual([]);
    const withIdentify = history;
    await withIdentify.restore(deleted.undoToken!);
    const entries = (await withIdentify.getCatalogSnapshot()).entries;
    expect(entries.map((entry) => entry.id).sort()).toEqual([shared, other].sort());
    expect(entries.find((entry) => entry.id === shared)).toMatchObject({ isPinned: true, timestamp: 2_000 });
    await expect(withIdentify.getPayload(shared)).resolves.toMatchObject({ content: "shared text " });
    await expect(withIdentify.getPayload("old-a")).resolves.toBeNull();
    // New captures use the adopted key; unpairing returns to the plain key.
    expect(await identity.identify({ type: "text", content: "other" })).toBe(other);
    await identity.adopt(null);
    expect((await withIdentify.getCatalogSnapshot()).entries.map((entry) => entry.id).sort()).toEqual(
      [await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "shared text"), await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "other")].sort(),
    );
  });

  it("recapturing a legacy browser clip moves it to the content id, keeping its slot", async () => {
    const storage = memoryArea();
    const identify = (item: Pick<ClipboardItem, "type" | "content">) => clipIdFor(PLAIN_CLIP_ID_KEY, item.type, item.content);
    const legacy = new BrowserHistoryRepository(storage);
    await legacy.put(text("legacy-1", "old text", 1_000, { source: "extension", language: "sql" }));
    const slots = new BrowserQuickSlotRepository(storage);
    await slots.assign(3, "legacy-1");
    const history = new BrowserHistoryRepository(storage, { identify });
    await history.put(text("random", "old text", 2_000, { source: "extension" }));
    const id = await identify({ type: "text", content: "old text" });
    expect((await history.getCatalogSnapshot()).entries).toEqual([expect.objectContaining({ id, language: "sql" })]);
    const renames = await history.pendingRenames();
    expect(renames).toEqual([{ from: "legacy-1", to: id }]);
    await slots.rename(renames);
    expect(await slots.list()).toEqual([{ slot: 3, itemId: id }]);
  });

  it("retries a failed rename on the next adoption instead of losing it", async () => {
    const storage = memoryArea();
    let fail = true;
    const seen: number[] = [];
    const identity = createBrowserClipIdentity({
      storage,
      onKeyChanged: async () => {
        seen.push(seen.length);
        if (fail) throw new Error("storage quota");
      },
    });
    const session = { profileId: "enc", masterKey: new Uint8Array(32).fill(1) };
    await expect(identity.adopt(session)).rejects.toThrow();
    // Not adopted: new captures keep the plain key until the rename succeeds.
    expect(await identity.identify({ type: "text", content: "x" })).toBe(await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "x"));
    fail = false;
    await identity.adopt(session);
    expect(seen).toEqual([0, 1]);
    await identity.adopt(session); // same key: nothing to do
    expect(seen).toEqual([0, 1]);
  });

  it("converges a same-ID recapture racing a cross-ID duplicate and a Quick Slot move, in both orders", async () => {
    const id = await clipIdFor(PLAIN_CLIP_ID_KEY, "text", "same content");
    const a = await desktop("actor-a");
    const b = await desktop("actor-b");
    const seed = await a.transact([
      { type: "add", item: text(id, "same content", 1_000) },
      { type: "assign-slot", slot: 2, itemId: id, replace: false },
    ]);
    await b.applyOperations(seed.operations);
    // Concurrently: A recaptures by content id (same-ID); B, a legacy client, captures
    // the same content under another id (cross-ID duplicate) and moves it to slot 7.
    const onA = await a.transact([{ type: "add", item: text(id, "same content", 2_000) }]);
    const onB = await b.transact([
      { type: "add", item: text("legacy-9", "same content", 2_001) },
      { type: "assign-slot", slot: 7, itemId: "legacy-9", replace: true },
    ]);
    const kinds = (commit: typeof onA) => commit.operations.map((operation) => `${operation.kind}:${operation.targetId}`);
    // Same-ID recapture: content only, no slot operation.
    expect(kinds(onA)).toEqual([`clip-upsert:${id}`]);
    // Cross-ID: the unslotted survivor takes the slot (transfer), then the explicit move.
    expect(kinds(onB).filter((kind) => kind.startsWith("slot-")).sort()).toEqual(
      ["slot-assign:2", "slot-assign:7", "slot-remove:2"].sort(),
    );

    // Deliver in both orders to fresh replicas as well as to each other.
    const c = await desktop("actor-c");
    const d = await desktop("actor-d");
    await c.applyOperations([...seed.operations, ...onA.operations, ...onB.operations]);
    await d.applyOperations([...onB.operations, ...onA.operations]);
    await d.applyOperations(seed.operations);
    await a.applyOperations(onB.operations);
    await b.applyOperations(onA.operations);
    const view = async (repo: FileDesktopHistoryRepository) => ({
      entries: (await repo.getCatalogSnapshot()).entries.map(({ id: entryId, isPinned }) => ({ id: entryId, isPinned })),
      slots: await repo.getQuickSlots(),
      // Each replica's vector also counts its own actor; compare the shared actors.
      vector: Object.fromEntries(
        Object.entries((await repo.open()).revisionVector).filter(([actor]) => actor === "actor-a" || actor === "actor-b"),
      ),
    });
    const reference = await view(a);
    for (const replica of [b, c, d]) expect(await view(replica)).toEqual(reference);
    expect(reference.slots).toEqual([{ slot: 7, itemId: "legacy-9" }]);

    const all: SyncOperation[] = [...seed.operations, ...onA.operations, ...onB.operations];
    for (const order of [all, [...all].reverse()]) {
      const state = mergeOperations(createSyncReplicaState(), order).state;
      expect(materializeQuickSlots(state)).toEqual(reference.slots);
      expect(Object.keys(state.items).sort()).toEqual(reference.entries.map((entry) => entry.id).sort());
    }
    for (const repo of [a, b, c, d]) await repo.close();
  });
});
