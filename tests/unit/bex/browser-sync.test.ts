// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mergeSharedSettings, splitUserSettings, type SharedSettings } from "../../../src/shared/desktop-settings";
import { createDefaultUserSettings } from "../../../src/shared/data-contracts";
import { NATIVE_PROTOCOL_VERSION, type NativeMessage } from "../../../src/shared/native-protocol";
import { compareHybridLogicalClock, type SyncOperation } from "../../../src/shared/sync-contracts";
import { createSyncReplicaState, mergeOperations } from "../../../src/shared/sync-merge";
import type { ClipboardItem } from "../../../src/shared/types";
import { BrowserHistoryRepository } from "../../../src-bex/browser-history-repository";
import { BrowserQuickSlotRepository } from "../../../src-bex/browser-quick-slot-repository";
import { createBrowserSync, OUTBOX_KEY, SYNC_STATE_KEY, type BrowserSync } from "../../../src-bex/browser-sync";
import type { HistoryStorageArea } from "../../../src-bex/history-repository";
import type { NativeBridgeStatus, NativeRequestBody } from "../../../src-bex/native-host-bridge";
import { MemoryWindowsKeyStore, ProfileCryptoService } from "../../../src-electron/crypto/profile-crypto";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function memoryArea(): HistoryStorageArea & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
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

let ids = 0;
const reply = (body: object) =>
  ({ protocolVersion: NATIVE_PROTOCOL_VERSION, id: `rep-${String(++ids).padStart(6, "0")}`, ...body }) as NativeMessage;

import { thumbnailGenerator } from "../../fixtures/thumbnail-generator";

async function desktopReplica(options: { crypto?: ProfileCryptoService } = {}) {
  const root = await mkdtemp(join(tmpdir(), "kb-browser-sync-"));
  roots.push(root);
  const repository = new FileDesktopHistoryRepository({
    root,
    actorId: "desktop-app",
    thumbnailGenerator,
    ...(options.crypto ? { cryptoProfile: options.crypto } : {}),
  });
  await repository.open();
  return repository;
}

/** A browser whose bridge talks straight to a desktop repository. */
function browserReplica(
  desktop: FileDesktopHistoryRepository,
  options: {
    storage?: ReturnType<typeof memoryArea>;
    link?: () => NativeBridgeStatus;
    key?: () => Uint8Array | null;
    profileId?: string | null;
    now?: () => number;
    /** Content-derived ids, as the background configures them. */
    identify?: (item: Pick<ClipboardItem, "type" | "content">) => Promise<string>;
  } = {},
) {
  const storage = options.storage ?? memoryArea();
  const history = new BrowserHistoryRepository(storage, options.identify ? { identify: options.identify } : {});
  const slots = new BrowserQuickSlotRepository(storage);
  let shared: SharedSettings = splitUserSettings(createDefaultUserSettings()).shared;
  const pushed: string[] = [];
  const request = async (body: NativeRequestBody): Promise<NativeMessage> => {
    if (body.type === "PUSH_OPERATIONS") {
      pushed.push(...body.operations.map((operation) => operation.operationId));
      await desktop.applyOperations(body.operations);
      return reply({
        type: "ACK",
        ack: { actorId: "desktop-app", vector: {}, operationIds: body.operations.map((operation) => operation.operationId) },
      });
    }
    if (body.type === "PULL_OPERATIONS") {
      return reply({ type: "PUSH_OPERATIONS", operations: await desktop.exportOperations(body.since, body.limit) });
    }
    return reply({ type: "STATUS", status: { hostVersion: "x", desktop: "live", mailbox: "available", profile: "plain" } });
  };
  const sync = createBrowserSync({
    storage,
    history,
    slots,
    settings: {
      getShared: async () => structuredClone(shared),
      applyShared: async (patch) => {
        shared = mergeSharedSettings(shared, patch);
      },
    },
    bridge: {
      status: options.link ?? (() => ({ sync: "live", desktop: "live", mailbox: "available", profile: "plain" })),
      request,
    },
    keys: { sessionKey: options.key ?? (() => null), profileId: async () => options.profileId ?? null },
    ...(options.now ? { now: options.now } : {}),
  });
  return { storage, history, slots, sync, pushed, shared: () => shared, setShared: (next: SharedSettings) => (shared = next) };
}

const clip = (id: string, content: string, timestamp: number, extra: Partial<ClipboardItem> = {}): ClipboardItem => ({
  id,
  type: "text",
  content,
  timestamp,
  isPinned: false,
  source: "extension",
  ...extra,
});

async function desktopView(desktop: FileDesktopHistoryRepository) {
  const snapshot = await desktop.getCatalogSnapshot();
  return Promise.all(
    snapshot.entries.map(async (entry) => ({
      id: entry.id,
      content: (await desktop.getPayload(entry.id))?.content,
      isPinned: entry.isPinned,
      language: entry.language,
    })),
  ).then((items) => items.sort((a, b) => a.id.localeCompare(b.id)));
}

async function browserView(history: BrowserHistoryRepository) {
  const snapshot = await history.getCatalogSnapshot();
  return Promise.all(
    snapshot.entries.map(async (entry) => ({
      id: entry.id,
      content: (await history.getPayload(entry.id))?.content,
      isPinned: entry.isPinned,
      language: entry.language,
    })),
  ).then((items) => items.sort((a, b) => a.id.localeCompare(b.id)));
}

/** Both sides linked: the first pull done and the post-link settings bootstrap relayed. */
async function linked({ sync }: { sync: BrowserSync }) {
  for (let pass = 0; pass < 2; pass++) {
    await sync.reconcileLocal();
    await sync.sync();
  }
}

/** What the background does after every history mutation: Quick Slots follow renamed clips. */
async function followRenames({ history, slots }: { history: BrowserHistoryRepository; slots: BrowserQuickSlotRepository }) {
  const renames = await history.pendingRenames();
  await slots.rename(renames);
  await history.clearPendingRenames(renames);
}

/** Content-derived ids as `clipIdFor` names them: blind to surrounding whitespace and line endings. */
const contentId = async ({ type, content }: Pick<ClipboardItem, "type" | "content">) =>
  `${type}:${content.replace(/\r\n/g, "\n").trim()}`;

const outboxKinds = (storage: { data: Map<string, unknown> }) =>
  ((storage.data.get(OUTBOX_KEY) as SyncOperation[] | undefined) ?? []).map(({ kind }) => kind);

const LEGACY_DENSITY_OPERATION: SyncOperation = {
  schemaVersion: 1,
  operationId: "legacy-detailed-density",
  actorId: "browser-old",
  clock: { wallTime: 300, counter: 0, actorId: "browser-old" },
  kind: "shared-setting-set",
  targetId: "shared-settings",
  encryptedBody: { mode: "none", body: { historyViewDensity: "detailed" } },
};

/** A browser upgraded while a legacy density operation it wrote was still in its outbox. */
function legacyDensityStorage() {
  const storage = memoryArea();
  storage.data.set(SYNC_STATE_KEY, {
    schemaVersion: 1,
    actorId: "browser-old",
    replica: {
      items: {},
      registers: {
        clocks: { "setting:historyViewDensity": LEGACY_DENSITY_OPERATION.clock },
        values: { "setting:historyViewDensity": "detailed" },
      },
      sharedSettings: { historyViewDensity: "detailed" },
      vector: { "browser-old": { wallTime: 300, counter: 0 } },
    },
    pullCheckpoint: {},
    pulledOnce: true,
    recent: [],
  });
  storage.data.set(OUTBOX_KEY, [structuredClone(LEGACY_DENSITY_OPERATION)]);
  return storage;
}

interface PersistedSync {
  replica: {
    registers: { clocks: Record<string, unknown>; values: Record<string, unknown> };
    sharedSettings: Record<string, unknown>;
  };
}

describe("browser history sync", () => {
  it("bootstraps existing browser history once and converges with the desktop", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-1", "first", 1_000));
    await browser.history.put(clip("b-2", "second", 2_000, { language: "sql", type: "code" }));
    // As the Quick Armory handler does: pin, then assign.
    await browser.history.setPinned("b-2", true);
    await browser.slots.assign(3, "b-2");
    browser.setShared({
      ...browser.shared(),
      historyLimit: 42,
      armorySize: "large",
      dateFormat: "absolute",
      showAbsoluteDateInDetail: false,
      linkPreviews: true,
    });

    // Before the first pull only clips go out: slots and settings wait so the
    // desktop's win at first link.
    expect(await browser.sync.reconcileLocal()).toBe(2);
    await browser.sync.sync();
    expect(await browser.sync.reconcileLocal()).toBe(2); // the slot and the (fresh desktop's missing) settings
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await browser.sync.sync();

    expect(await browser.sync.outboxSize()).toBe(0);
    expect(await desktopView(desktop)).toEqual(await browserView(browser.history));
    expect(await desktop.getQuickSlots()).toEqual([{ slot: 3, itemId: "b-2" }]);
    expect(await desktop.getSharedSettings()).toMatchObject({
      historyLimit: 42,
      armorySize: "large",
      dateFormat: "absolute",
      showAbsoluteDateInDetail: false,
      linkPreviews: true,
    });
    await desktop.close();
  });

  it("maps a legacy incoming density setting to synchronized Tooltip density", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);

    await browser.sync.receive([{
      schemaVersion: 1,
      operationId: "legacy-tooltip-density",
      actorId: "legacy-desktop",
      clock: { wallTime: 1_000, counter: 0, actorId: "legacy-desktop" },
      kind: "shared-setting-set",
      targetId: "shared-settings",
      encryptedBody: {
        mode: "none",
        body: { historyViewDensity: "detailed" },
      },
    }]);

    expect(browser.shared().tooltipDensity).toBe("detailed");
    expect("historyViewDensity" in browser.shared()).toBe(false);
    await desktop.close();
  });

  it("queues a newer compact reset for a legacy density register and leaves its operations intact", async () => {
    const desktop = await desktopReplica();
    const storage = legacyDensityStorage();
    const browser = browserReplica(desktop, { storage, now: () => 50 });

    // The first merge runs the upgrade; a stale legacy operation then loses to the reset.
    await browser.sync.receive([{
      ...LEGACY_DENSITY_OPERATION,
      operationId: "stale-legacy-density",
      actorId: "legacy-desktop",
      clock: { wallTime: 100, counter: 0, actorId: "legacy-desktop" },
    }]);

    // The wall clock lags the register, so the reset still has to outrank it.
    const resetClock = { wallTime: 300, counter: 1, actorId: "browser-old" };
    const persisted = storage.data.get(SYNC_STATE_KEY) as PersistedSync;
    expect(persisted.replica.sharedSettings).toEqual({ tooltipDensity: "compact" });
    expect(persisted.replica.registers.clocks["setting:tooltipDensity"]).toEqual(resetClock);
    expect(persisted.replica.registers.values["setting:tooltipDensity"]).toBe("compact");
    expect(persisted.replica.registers.clocks["setting:historyViewDensity"]).toBeUndefined();
    expect(persisted.replica.registers.values["setting:historyViewDensity"]).toBeUndefined();
    expect(browser.shared().tooltipDensity).toBe("compact");

    const outbox = storage.data.get(OUTBOX_KEY) as SyncOperation[];
    expect(outbox).toHaveLength(2);
    expect(outbox[0]).toEqual(LEGACY_DENSITY_OPERATION);
    expect(outbox[1]).toMatchObject({
      kind: "shared-setting-set",
      clock: resetClock,
      encryptedBody: { mode: "none", body: { tooltipDensity: "compact" } },
    });
    expect(compareHybridLogicalClock(outbox[1]!.clock, LEGACY_DENSITY_OPERATION.clock)).toBeGreaterThan(0);

    // A restarted worker finds the upgraded replica and queues nothing more.
    const restarted = browserReplica(desktop, { storage, now: () => 50 });
    await restarted.sync.forgetLocally(["unrelated"]);
    expect(storage.data.get(OUTBOX_KEY)).toEqual(outbox);
    await desktop.close();
  });

  it("converges with the desktop when a legacy density operation leaves the outbox with its reset", async () => {
    const desktop = await desktopReplica();
    const storage = legacyDensityStorage();
    const browser = browserReplica(desktop, { storage, now: () => 50 });

    await browser.sync.sync();

    expect(await browser.sync.outboxSize()).toBe(0);
    expect((await desktop.getSharedSettings()).tooltipDensity).toBe("compact");
    // A replica linked later replays the desktop's log to the same value.
    const replayed = mergeOperations(createSyncReplicaState(), await desktop.exportOperations({})).state;
    expect(replayed.sharedSettings.tooltipDensity).toBe("compact");
    // The echo of both operations left the browser where the desktop is.
    const persisted = storage.data.get(SYNC_STATE_KEY) as PersistedSync;
    expect(persisted.replica.sharedSettings).toEqual({ tooltipDensity: "compact" });
    expect(browser.shared().tooltipDensity).toBe("compact");

    await browser.sync.sync();
    expect((await desktop.getSharedSettings()).tooltipDensity).toBe("compact");
    expect(await browser.sync.outboxSize()).toBe(0);
    await desktop.close();
  });

  it("lets a Tooltip density chosen after the upgrade outrank the reset", async () => {
    const desktop = await desktopReplica();
    const storage = legacyDensityStorage();
    const browser = browserReplica(desktop, { storage, now: () => 50 });
    browser.setShared({ ...browser.shared(), tooltipDensity: "detailed" });

    await browser.sync.reconcileLocal();

    const [, reset, ...later] = storage.data.get(OUTBOX_KEY) as SyncOperation[];
    const choice = later.find(({ kind }) => kind === "shared-setting-set");
    expect(choice?.encryptedBody).toMatchObject({ mode: "none", body: { tooltipDensity: "detailed" } });
    expect(compareHybridLogicalClock(choice!.clock, reset!.clock)).toBeGreaterThan(0);
    await desktop.close();
  });

  it("emits local pins, language, deletes, and recaptures, and applies desktop changes without echoing them", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-1", "alpha", 1_000));
    await browser.history.put(clip("b-2", "beta", 2_000, { type: "code" }));
    await browser.sync.reconcileLocal();
    await browser.sync.sync();

    await browser.history.setPinned("b-1", true);
    await browser.history.updateLanguage("b-2", "typescript");
    await browser.history.put(clip("recaptured", "alpha", 3_000)); // same content → same id, newer
    await browser.sync.reconcileLocal();
    await browser.history.delete(["b-2"]);
    await browser.sync.reconcileLocal();
    await browser.sync.sync();
    expect(await desktopView(desktop)).toEqual(await browserView(browser.history));

    // Desktop-side changes flow back and are not re-emitted.
    await desktop.transact([{ type: "add", item: clip("d-1", "from desktop", 4_000, { source: "desktop" }) }]);
    await desktop.transact([{ type: "set-pinned", id: "b-1", isPinned: false }]);
    await desktop.transact([{ type: "assign-slot", slot: 1, itemId: "d-1", replace: false }]);
    const pushedBefore = browser.pushed.length;
    await browser.sync.sync();
    expect(await browserView(browser.history)).toEqual(await desktopView(desktop));
    expect(await browser.slots.list()).toEqual([{ slot: 1, itemId: "d-1" }]);
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await browser.sync.sync();
    expect(browser.pushed.length).toBe(pushedBefore);
    await desktop.close();
  });

  it("keeps the outbox across a restart and delivers it exactly once after reconnecting", async () => {
    const desktop = await desktopReplica();
    let live = false;
    const link = (): NativeBridgeStatus =>
      live
        ? { sync: "live", desktop: "live", mailbox: "available", profile: "plain" }
        : { sync: "offline", lastError: "HOST_UNAVAILABLE" };
    const first = browserReplica(desktop, { link });
    await first.history.put(clip("b-1", "queued while offline", 1_000));
    await first.sync.reconcileLocal();
    await first.sync.sync(); // offline: nothing leaves
    expect(await first.sync.outboxSize()).toBe(1);

    // Browser restarts: a new coordinator over the same storage.
    live = true;
    const restarted = browserReplica(desktop, { storage: first.storage, link });
    await restarted.sync.sync();
    await restarted.sync.sync();
    expect(restarted.pushed).toHaveLength(1);
    expect(await restarted.sync.outboxSize()).toBe(0);
    expect((await desktopView(desktop)).map((item) => item.id)).toEqual(["b-1"]);
    expect(first.storage.data.get(OUTBOX_KEY)).toEqual([]);
    await desktop.close();
  });

  it("encrypts bodies for an encrypted profile and waits for the handed-off key", async () => {
    const crypto = new ProfileCryptoService({ keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(6)) });
    await crypto.createEncryptedProfile({ profileId: "enc-profile", passphrase: "correct horse battery staple" });
    const desktop = await desktopReplica({ crypto });
    let key: Uint8Array | null = null;
    const browser = browserReplica(desktop, {
      link: () => ({ sync: "live", desktop: "live", mailbox: "available", profile: "encrypted" }),
      key: () => (key ? new Uint8Array(key) : null),
      profileId: "enc-profile",
    });
    await browser.history.put(clip("b-1", "encrypted clip", 1_000));
    await browser.sync.reconcileLocal();
    await browser.sync.sync();
    expect(browser.pushed).toEqual([]); // never plaintext to an encrypted profile

    key = crypto.exportMasterKeyForHandoff();
    await browser.sync.sync();
    expect(browser.pushed).toHaveLength(1);
    await expect(desktop.getPayload("b-1")).resolves.toMatchObject({ content: "encrypted clip" });

    await desktop.transact([{ type: "add", item: clip("d-1", "desktop secret", 2_000, { source: "desktop" }) }]);
    await browser.sync.sync();
    await expect(browser.history.getPayload("d-1")).resolves.toMatchObject({ content: "desktop secret" });
    await desktop.close();
  });

  it("never lets a live operation hide an earlier one from the pull", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await desktop.transact([{ type: "add", item: clip("d-early", "early", 1_000, { source: "desktop" }) }]);
    await desktop.transact([{ type: "add", item: clip("d-late", "late", 2_000, { source: "desktop" }) }]);
    const [, late] = await desktop.exportOperations({});
    // The later operation arrives live first…
    await browser.sync.receive([late!]);
    expect((await browserView(browser.history)).map((item) => item.id)).toEqual(["d-late"]);
    // …and the pull still delivers the earlier one.
    await browser.sync.sync();
    expect((await browserView(browser.history)).map((item) => item.id)).toEqual(["d-early", "d-late"]);
    await desktop.close();
  });

  it("adopts the desktop's customized shared settings at first link instead of pushing browser defaults", async () => {
    const desktop = await desktopReplica();
    await desktop.applyOperations([
      {
        schemaVersion: 1,
        operationId: "desktop-setting-1",
        actorId: "desktop-app",
        clock: { wallTime: 500, counter: 0, actorId: "desktop-app" },
        kind: "shared-setting-set",
        targetId: "shared-settings",
        encryptedBody: { mode: "none", body: { historyLimit: 7, themeName: "nord" } },
      },
    ]);
    const browser = browserReplica(desktop);
    await browser.sync.reconcileLocal();
    await browser.sync.sync();
    expect(browser.shared()).toMatchObject({ historyLimit: 7, themeName: "nord" });
    await browser.sync.reconcileLocal();
    await browser.sync.sync();
    expect(await desktop.getSharedSettings()).toMatchObject({ historyLimit: 7, themeName: "nord" });
    await desktop.close();
  });

  it("does not turn clips dropped by local retention into deletions", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-1", "kept on the desktop", 1_000));
    await browser.sync.reconcileLocal();
    await browser.sync.sync();
    await browser.sync.reconcileLocal(); // post-link settings bootstrap
    await browser.sync.sync();
    // Local retention drops it here (as a prune would).
    const mutation = await browser.history.delete(["b-1"]);
    await browser.sync.forgetLocally(mutation.ids);
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await browser.sync.sync();
    expect((await desktopView(desktop)).map((item) => item.id)).toEqual(["b-1"]);
    await desktop.close();
  });

  it("syncs OCR text on its own clock: a concurrent desktop pin and the browser OCR both survive", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-img", "data:image/png;base64,SCAN", 1_000, { type: "image" }));
    await linked(browser);

    await desktop.transact([{ type: "set-pinned", id: "b-img", isPinned: true }]);
    await browser.history.setOcrText("b-img", "Fattura 42");
    expect(await browser.sync.reconcileLocal()).toBe(1);
    expect(outboxKinds(browser.storage)).toEqual(["ocr-set"]);
    await browser.sync.sync();

    const expected = { id: "b-img", timestamp: 1_000, isPinned: true, ocrText: "Fattura 42" };
    expect((await desktop.getCatalogSnapshot()).entries).toEqual([expect.objectContaining(expected)]);
    expect((await browser.history.getCatalogSnapshot()).entries).toEqual([expect.objectContaining(expected)]);

    // A later desktop OCR result arrives as metadata and is not sent back.
    await desktop.setOcrText("b-img", "Fattura 43");
    await browser.sync.sync();
    expect((await browser.history.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({ ...expected, ocrText: "Fattura 43" }),
    ]);
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("sends a content edit as one replacement and its Undo back, keeping tag and slot", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-1", "bozza", 1_000));
    await browser.history.put(clip("b-2", "altro", 2_000));
    await browser.history.setSnippetTag("b-1", "firma");
    await browser.history.setPinned("b-1", true);
    await browser.slots.assign(4, "b-1");
    await linked(browser);

    const edit = await browser.history.replaceItemContent("b-1", "versione finale");
    const final = edit.replacement!.to;
    await followRenames(browser);
    await browser.sync.reconcileLocal();
    expect(outboxKinds(browser.storage)).toContain("clip-replace");
    expect(outboxKinds(browser.storage)).not.toContain("clip-delete");
    await browser.sync.sync();

    expect(await desktopView(desktop)).toEqual(await browserView(browser.history));
    expect((await desktopView(desktop)).map(({ id }) => id)).toEqual([final, "b-2"].sort());
    expect(await desktop.getQuickSlots()).toEqual([{ slot: 4, itemId: final }]);
    expect((await desktop.getCatalogSnapshot()).entries.find(({ id }) => id === final)).toMatchObject({
      positionId: "b-1",
      timestamp: 1_000,
    });
    await expect(desktop.getItemBySnippetTag("firma")).resolves.toMatchObject({
      id: final,
      content: "versione finale",
      timestamp: 1_000,
    });

    await browser.history.restore(edit.undoToken!);
    await followRenames(browser);
    await browser.sync.reconcileLocal();
    expect(outboxKinds(browser.storage)).toContain("clip-replace");
    expect(outboxKinds(browser.storage)).not.toContain("clip-delete");
    await browser.sync.sync();

    expect(await desktopView(desktop)).toEqual(await browserView(browser.history));
    expect((await desktopView(desktop)).map(({ id }) => id)).toEqual(["b-1", "b-2"]);
    expect(await desktop.getQuickSlots()).toEqual([{ slot: 4, itemId: "b-1" }]);
    await expect(desktop.getItemBySnippetTag("firma")).resolves.toMatchObject({ id: "b-1", content: "bozza" });
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("applies a desktop content edit as a replacement that keeps the snippet tag", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await desktop.transact([{ type: "add", item: clip("d-1", "testo", 1_000, { source: "desktop" }) }]);
    await desktop.setSnippetTag("d-1", "saluto");
    await linked(browser);
    await expect(browser.history.getItemBySnippetTag("saluto")).resolves.toMatchObject({ id: "d-1" });

    const commit = await desktop.replaceItemContent("d-1", "testo nuovo");
    await browser.sync.sync();

    expect(await browserView(browser.history)).toEqual(await desktopView(desktop));
    await expect(browser.history.getItemBySnippetTag("saluto")).resolves.toMatchObject({
      id: commit.mutation.replacement!.to,
      content: "testo nuovo",
      timestamp: 1_000,
    });
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("sends an edit the content id does not see as a same-id replacement", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-1", "riga", 1_000));
    await linked(browser);

    await browser.history.replaceItemContent("b-1", "riga\r\n");
    await browser.sync.reconcileLocal();
    expect(outboxKinds(browser.storage)).toEqual(["clip-replace"]);
    await browser.sync.sync();

    await expect(desktop.getPayload("b-1")).resolves.toMatchObject({ content: "riga\r\n" });
    expect(await desktopView(desktop)).toEqual(await browserView(browser.history));
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("sends a recapture of edited content as a capture and deletes the edited clip", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-1", "bozza", 1_000));
    await linked(browser);

    const edit = await browser.history.replaceItemContent("b-1", "finale");
    const final = edit.replacement!.to;
    await browser.history.put(clip("recapture", "finale", 5_000));
    await browser.sync.reconcileLocal();

    const outbox = ((browser.storage.data.get(OUTBOX_KEY) as SyncOperation[] | undefined) ?? []).map(
      ({ kind, targetId }) => [kind, targetId],
    );
    expect(outbox).toEqual(expect.arrayContaining([["clip-upsert", final], ["clip-delete", "b-1"]]));
    expect(outboxKinds(browser.storage)).not.toContain("clip-replace");
    await browser.sync.sync();

    expect(await desktopView(desktop)).toEqual(await browserView(browser.history));
    expect((await desktop.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({ id: final, timestamp: 5_000 }),
    ]);
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("sends edits that lead back to a synced clip's id as an in-place edit", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop, { identify: contentId });
    await browser.history.put(clip("x", "foo", 1_000));
    await linked(browser);

    await browser.history.replaceItemContent("text:foo", "bar");
    await browser.history.replaceItemContent("text:bar", "foo ");
    await browser.sync.reconcileLocal();
    expect(outboxKinds(browser.storage)).toEqual(["clip-replace"]);
    await browser.sync.sync();

    await expect(desktop.getPayload("text:foo")).resolves.toMatchObject({ content: "foo " });
    expect(await desktopView(desktop)).toEqual(await browserView(browser.history));
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("syncs an edit recorded while a sync pass ran, even one equal to an edit that pass read", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop, { identify: contentId });
    await browser.history.put(clip("x", "riga", 1_000));
    await linked(browser);

    await browser.history.replaceItemContent("text:riga", "riga\n");
    const pass = await browser.history.syncView();
    // While that pass runs: the content is captured again and edited the same way.
    await browser.history.put(clip("x", "riga", 2_000));
    await browser.history.replaceItemContent("text:riga", "riga\n");
    await browser.history.clearSyncEdits(pass.edits);

    await browser.sync.reconcileLocal();
    expect(outboxKinds(browser.storage)).toEqual(["clip-replace"]);
    await browser.sync.sync();
    await expect(desktop.getPayload("text:riga")).resolves.toMatchObject({ content: "riga\n" });
    expect((await desktop.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({ id: "text:riga", timestamp: 2_000 }),
    ]);
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("keeps an edit's ancestry when an intermediate edit's content is captured again", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop, { identify: contentId });
    await browser.history.put(clip("x", "x", 1_000));
    await linked(browser);

    // The desktop edits X into Z while the browser edits X into Y into W and
    // then captures Y's content again (W stays).
    const remote = await desktop.replaceItemContent("text:x", "z");
    await browser.history.replaceItemContent("text:x", "y");
    await browser.history.replaceItemContent("text:y", "w");
    await browser.history.put(clip("x", "y", 5_000));
    await browser.sync.reconcileLocal();

    const outbox = ((browser.storage.data.get(OUTBOX_KEY) as SyncOperation[] | undefined) ?? []).map(
      ({ kind, targetId }) => [kind, targetId],
    );
    expect(outbox).toEqual(expect.arrayContaining([["clip-replace", "text:w"], ["clip-upsert", "text:y"]]));
    expect(outbox).not.toContainEqual(["clip-delete", "text:x"]);
    await linked(browser);

    const ids = (await desktopView(desktop)).map(({ id }) => id);
    expect(ids).toContain("text:y");
    expect(ids.filter((id) => id === "text:w" || id === remote.mutation.replacement!.to)).toHaveLength(1);
    expect(ids).not.toContain("text:x");
    expect(await browserView(browser.history)).toEqual(await desktopView(desktop));
    await desktop.close();
  });

  it("sends a synced id reached only from an independent capture as a capture, not an edit of the old clip", async () => {
    const desktop = await desktopReplica();
    // Browser operations always carry a newer clock than the desktop's edit.
    const browser = browserReplica(desktop, { identify: contentId, now: () => Date.now() + 60_000 });
    await browser.history.put(clip("x", "foo", 1_000));
    await linked(browser);

    // The desktop edits X into Z (older clock). Meanwhile the browser edits X
    // into Y, captures Y's content again, and edits that capture back into
    // X's id: its X is a new capture, not an edit in X's old lineage.
    const remote = await desktop.replaceItemContent("text:foo", "zeta");
    await browser.history.replaceItemContent("text:foo", "bar");
    await browser.history.put(clip("x", "bar", 5_000));
    await browser.history.replaceItemContent("text:bar", "foo ");
    await browser.sync.reconcileLocal();

    const outbox = (browser.storage.data.get(OUTBOX_KEY) as SyncOperation[] | undefined) ?? [];
    expect(outbox.map(({ kind, targetId }) => [kind, targetId])).toEqual([["clip-upsert", "text:foo"]]);
    expect(outbox[0]!.encryptedBody).toMatchObject({
      mode: "none",
      body: { item: { id: "text:foo", content: "foo ", timestamp: 5_000 } },
    });
    await linked(browser);

    // The newer capture of X lives next to the desktop's edit Z.
    const view = await desktopView(desktop);
    expect(view.map(({ id }) => id)).toEqual(["text:foo", remote.mutation.replacement!.to].sort());
    expect(view.find(({ id }) => id === "text:foo")).toMatchObject({ content: "foo " });
    expect(await browserView(browser.history)).toEqual(view);
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("resolves a browser edit and a concurrent desktop edit of the same clip to one clip", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    await browser.history.put(clip("b-1", "originale", 1_000));
    await linked(browser);

    await desktop.replaceItemContent("b-1", "versione desktop");
    await browser.history.replaceItemContent("b-1", "versione browser");
    await linked(browser);

    const view = await desktopView(desktop);
    expect(view).toHaveLength(1);
    expect(["versione desktop", "versione browser"]).toContain(view[0]!.content);
    expect(await browserView(browser.history)).toEqual(view);
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });

  it("keeps desktop file references and source app through sync without echoing them", async () => {
    const desktop = await desktopReplica();
    const browser = browserReplica(desktop);
    const files = [
      {
        path: "C:/Documenti/report.pdf",
        name: "report.pdf",
        size: 2_048,
        extension: "pdf",
        modifiedAt: 500,
        preview: { kind: "none" as const },
      },
    ];
    const sourceApp = { name: "Esplora risorse", executable: "explorer.exe", windowTitle: "Documenti" };
    await desktop.transact([
      { type: "add", item: clip("d-file", files[0]!.path, 1_000, { type: "file", source: "desktop", files, sourceApp }) },
    ]);

    await linked(browser);

    expect((await browser.history.getCatalogSnapshot()).entries).toEqual([
      expect.objectContaining({ id: "d-file", type: "file", files, sourceApp }),
    ]);
    await expect(browser.history.getPayload("d-file")).resolves.toMatchObject({ content: files[0]!.path, files });
    expect(await browser.sync.reconcileLocal()).toBe(0);
    await desktop.close();
  });
});
