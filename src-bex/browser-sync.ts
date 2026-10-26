import { migratePersistedSharedDensity, type SharedSettings } from "../src/shared/desktop-settings";
import type {
  HistoryCatalogSnapshot,
  HistoryMutation,
  HistoryPayload,
} from "../src/shared/history-repository";
import {
  MAX_OPERATIONS_PER_MESSAGE,
  MAX_PULL_LIMIT,
  type NativeMessage,
} from "../src/shared/native-protocol";
import type { QuickSlot } from "../src/shared/quick-slots";
import {
  decryptSyncBody,
  encryptSyncBody,
} from "../src/shared/sync-body-crypto";
import type {
  RevisionVector,
  SyncOperation,
  SyncOperationKind,
} from "../src/shared/sync-contracts";
import {
  createSyncReplicaState,
  effectiveReplacementLineage,
  isOperationAfter,
  materializeQuickSlots,
  mergeOperations,
  nextLocalClock,
  type ReplacementLineage,
  type SyncReplicaState,
} from "../src/shared/sync-merge";
import type { ClipboardItem } from "../src/shared/types";
import type { RemoteClipMetadata, SyncEdit } from "./browser-history-repository";
import type { HistoryStorageArea } from "./history-repository";
import type {
  NativeBridgeStatus,
  NativeRequestBody,
} from "./native-host-bridge";

/**
 * Browser side of history sync.
 *
 * The browser keeps a replica of the sync registers (`sync:v1:state`) next to
 * its History v2 catalog. Local changes are found by diffing the catalog,
 * Quick Slots, and shared settings against that replica — so recapture
 * merges, retention drops, and every other path emit operations — and are
 * appended to a durable outbox (`operations-outbox`) before any relay. The
 * first diff against an empty replica is the one-time bootstrap of the
 * existing history. Pin, language, OCR text, and snippet tag each go out on
 * their own register; a content edit the repository recorded goes out as a
 * `clip-replace` of the synced clip it took over, never as delete + upsert.
 * Remote operations go through the shared deterministic reducer and are
 * applied with reason "native-sync" (never re-emitted), as is a local
 * outcome the merge settled differently (a competing replacement won).
 * Bodies are encrypted with the handed-off key for an encrypted profile and
 * never leave in plaintext there.
 */

export const SYNC_STATE_KEY = "sync:v1:state";
export const OUTBOX_KEY = "operations-outbox";

interface StoredSyncState {
  schemaVersion: 1;
  actorId: string;
  replica: SyncReplicaState;
  /**
   * What PULL has delivered contiguously (desktop export pages are in clock
   * order). Live events update the replica but never this checkpoint, so an
   * operation pushed out of order cannot hide an earlier one from the pull.
   */
  pullCheckpoint: RevisionVector;
  /** Until the first pull, slots and shared settings are not emitted (the desktop's win at first link). */
  pulledOnce: boolean;
  /** Recent remote operation ids by actor clock: exact replays and clock reuse are refused. */
  recent: string[];
}

const RECENT_LIMIT = 4_000;

export interface BrowserSyncPorts {
  storage: HistoryStorageArea;
  history: {
    /** The catalog and the local edits not yet emitted, read together. */
    syncView(): Promise<{ snapshot: HistoryCatalogSnapshot; edits: SyncEdit[] }>;
    clearSyncEdits(handled: readonly SyncEdit[]): Promise<void>;
    getPayload(id: string): Promise<HistoryPayload | null>;
    applyRemoteChanges(changes: {
      upserts: readonly ClipboardItem[];
      deletes: readonly string[];
      metadata: readonly RemoteClipMetadata[];
    }): Promise<HistoryMutation | null>;
  };
  slots: {
    list(): Promise<QuickSlot[]>;
    replaceAll(slots: readonly QuickSlot[]): Promise<boolean>;
  };
  settings: {
    getShared(): Promise<SharedSettings>;
    applyShared(patch: Partial<SharedSettings>): Promise<void>;
  };
  bridge: {
    status(): NativeBridgeStatus;
    request(body: NativeRequestBody): Promise<NativeMessage>;
  };
  /** Handed-off profile key and the paired profile id (encrypted profiles). */
  keys: {
    sessionKey(): Uint8Array | null;
    profileId(): Promise<string | null>;
  };
  /** Remote changes landed: invalidate open surfaces. */
  onRemoteApplied?(result: {
    mutation: HistoryMutation | null;
    slotsChanged: boolean;
    settingsChanged: boolean;
  }): void;
  now?: () => number;
  newId?: () => string;
}

export interface BrowserSync {
  /** Diffs local state against the replica and queues the resulting operations. */
  reconcileLocal(): Promise<number>;
  /** Merges remote operations (pulled or pushed live by the desktop). */
  receive(operations: readonly SyncOperation[]): Promise<boolean>;
  /** Clips dropped by local retention: forgotten here, never sent as deletes. */
  forgetLocally(ids: readonly string[]): Promise<void>;
  /** Pushes the outbox, pulls what the desktop has, and acknowledges it. */
  sync(): Promise<void>;
  outboxSize(): Promise<number>;
}

const SHARED_FIELDS: ReadonlyArray<keyof SharedSettings> = [
  "historyLimit",
  "retentionDays",
  "tooltipDensity",
  "themeName",
  "categoryRules",
  "armoryMode",
  "armoryHistoryLimit",
  "armorySize",
  "dateFormat",
  "showAbsoluteDateInDetail",
  "linkPreviews",
  "ocrEnabled",
  "colorCategory",
  "multiPasteSeparator",
];

export function createBrowserSync(ports: BrowserSyncPorts): BrowserSync {
  const now = ports.now ?? Date.now;
  const newId = ports.newId ?? (() => globalThis.crypto.randomUUID());
  let loaded: StoredSyncState | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const readKey = async <T>(key: string): Promise<T | undefined> =>
    (await ports.storage.get(key))[key] as T | undefined;

  /** Content lives in the history payloads; the replica keeps metadata only. */
  const withoutContent = (replica: SyncReplicaState): SyncReplicaState => {
    const items: Record<string, ClipboardItem> = {};
    for (const [id, item] of Object.entries(replica.items)) {
      Object.defineProperty(items, id, {
        value: { ...item, content: "" },
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { ...replica, items };
  };

  /** The merged metadata of clip `id` the local catalog applies. */
  const metadataOf = (id: string, item: ClipboardItem): RemoteClipMetadata => ({
    id,
    isPinned: Boolean(item.isPinned),
    ...(item.language ? { language: item.language } : {}),
    ...(item.ocrText !== undefined ? { ocrText: item.ocrText } : {}),
    ...(item.snippetTag ? { snippetTag: item.snippetTag } : {}),
  });

  const persist = async (
    state: StoredSyncState,
    appended: readonly SyncOperation[] = [],
  ): Promise<void> => {
    const values: Record<string, unknown> = { [SYNC_STATE_KEY]: state };
    if (appended.length > 0) {
      values[OUTBOX_KEY] = [
        ...((await readKey<SyncOperation[]>(OUTBOX_KEY)) ?? []),
        ...appended,
      ];
    }
    // One set: the replica and the operations derived from it land together.
    await ports.storage.set(values);
    loaded = state;
  };

  const operation = (
    actorId: string,
    vector: RevisionVector,
    kind: SyncOperationKind,
    targetId: string,
    body: unknown,
  ): SyncOperation => {
    const clock = nextLocalClock(vector, actorId, now());
    Object.defineProperty(vector, actorId, {
      value: { wallTime: clock.wallTime, counter: clock.counter },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    return {
      schemaVersion: 1,
      operationId: newId(),
      actorId,
      clock,
      kind,
      targetId,
      encryptedBody: { mode: "none", body },
    };
  };

  const readState = async (): Promise<StoredSyncState> => {
    const stored = await readKey<StoredSyncState>(SYNC_STATE_KEY);
    if (stored?.schemaVersion !== 1 || typeof stored.actorId !== "string") {
      return (loaded = {
        schemaVersion: 1,
        actorId: `browser-${newId()}`,
        replica: createSyncReplicaState(),
        pullCheckpoint: {},
        pulledOnce: false,
        recent: [],
      });
    }
    const state: StoredSyncState = {
      ...stored,
      pullCheckpoint: stored.pullCheckpoint ?? {},
      pulledOnce: stored.pulledOnce ?? false,
      recent: stored.recent ?? [],
    };
    const density = migratePersistedSharedDensity(
      state.replica.sharedSettings,
      state.replica.registers.clocks,
      state.replica.registers.values,
    );
    if (!density.changed) return (loaded = state);

    // Legacy operations keep their meaning: same register, same clock. The
    // compact reset is a newer operation, queued with the upgraded replica in
    // one write so the legacy keys never disappear without it.
    let replica: SyncReplicaState = {
      ...state.replica,
      sharedSettings:
        density.sharedSettings as SyncReplicaState["sharedSettings"],
      registers: {
        ...state.replica.registers,
        clocks: density.clocks as SyncReplicaState["registers"]["clocks"],
        values: density.values as SyncReplicaState["registers"]["values"],
      },
    };
    const appended: SyncOperation[] = [];
    if (density.reset) {
      const { floor } = density.reset;
      const observed = structuredClone(replica.vector);
      if (isOperationAfter(observed, floor)) {
        Object.defineProperty(observed, floor.actorId, {
          value: { wallTime: floor.wallTime, counter: floor.counter },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      const reset = operation(
        state.actorId,
        observed,
        "shared-setting-set",
        "shared-settings",
        { tooltipDensity: density.reset.density },
      );
      replica = mergeOperations(replica, [reset]).state;
      appended.push(reset);
    }
    const upgraded: StoredSyncState = {
      ...state,
      replica: withoutContent(replica),
    };
    await persist(upgraded, appended);
    return upgraded;
  };

  const load = async (): Promise<StoredSyncState> =>
    loaded ?? (await readState());

  const reconcileLocal = () =>
    serialized(async () => {
      const state = await load();
      const replica = state.replica;
      const vector = structuredClone(replica.vector);
      const created: SyncOperation[] = [];
      const add = (kind: SyncOperationKind, targetId: string, body: unknown) =>
        created.push(operation(state.actorId, vector, kind, targetId, body));

      const { snapshot: catalog, edits } = await ports.history.syncView();
      const present = new Set(catalog.entries.map(({ id }) => id));
      // In edit order: the ids each clip's content was edited from, nearest
      // first, as they were when the edit happened (a later capture of an
      // intermediate id does not cut the chain of edits made from it; an
      // in-place edit lists the clip itself). A capture of the content again
      // starts over: from then on it is a capture.
      const ancestors = new Map<string, string[]>();
      for (const { from, to } of edits) {
        if (from === null) ancestors.delete(to);
        else ancestors.set(to, [from, ...(ancestors.get(from) ?? [])]);
      }
      /** Synced clips a replacement takes over: never sent as deletions. */
      const consumed = new Set<string>();
      for (const entry of catalog.entries) {
        const known = Object.prototype.hasOwnProperty.call(
          replica.items,
          entry.id,
        )
          ? replica.items[entry.id]
          : undefined;
        const replaced =
          !known ||
          ancestors.has(entry.id) ||
          known.timestamp !== entry.timestamp ||
          (known.positionId ?? null) !== (entry.positionId ?? null) ||
          known.type !== entry.type ||
          (known.source ?? "extension") !== (entry.source ?? "extension") ||
          (known.customCategory ?? null) !== (entry.customCategory ?? null) ||
          (known.exclusiveCategory ?? null) !==
            (entry.exclusiveCategory ?? null) ||
          JSON.stringify(known.sourceContext ?? null) !==
            JSON.stringify(entry.sourceContext ?? null) ||
          JSON.stringify(known.files ?? null) !== JSON.stringify(entry.files ?? null) ||
          JSON.stringify(known.sourceApp ?? null) !== JSON.stringify(entry.sourceApp ?? null);
        if (replaced) {
          const payload = await ports.history.getPayload(entry.id);
          if (!payload) continue;
          const files = payload.files ?? entry.files;
          const item: ClipboardItem = {
            id: entry.id,
            ...(entry.positionId ? { positionId: entry.positionId } : {}),
            type: entry.type,
            content: payload.content,
            timestamp: entry.timestamp,
            isPinned: entry.isPinned,
            source: entry.source,
            ...(entry.language ? { language: entry.language } : {}),
            ...(entry.customCategory
              ? { customCategory: entry.customCategory }
              : {}),
            ...(entry.exclusiveCategory
              ? { exclusiveCategory: entry.exclusiveCategory }
              : {}),
            ...(entry.sourceContext
              ? { sourceContext: { ...entry.sourceContext } }
              : {}),
            ...(entry.ocrText !== undefined ? { ocrText: entry.ocrText } : {}),
            ...(files ? { files: structuredClone(files) } : {}),
            ...(entry.sourceApp ? { sourceApp: { ...entry.sourceApp } } : {}),
            ...(entry.snippetTag ? { snippetTag: entry.snippetTag } : {}),
          };
          // An edit goes out as a replacement within the lineage of the synced
          // clip it took over, so a competing edit elsewhere resolves to one
          // clip: in place for a synced clip, else from its nearest synced
          // ancestor that is neither live nor taken over by another edit.
          let fromId: string | undefined;
          let lineage: ReplacementLineage | null = null;
          const chain = ancestors.get(entry.id) ?? [];
          // Its own synced content among the ancestors: an edit of that clip.
          if (known && chain.includes(entry.id)) {
            lineage = effectiveReplacementLineage(replica.registers, entry.id);
            if (lineage) fromId = entry.id;
          }
          for (const candidate of fromId ? [] : chain) {
            if (candidate === entry.id || present.has(candidate) || consumed.has(candidate)) continue;
            lineage = effectiveReplacementLineage(replica.registers, candidate);
            if (lineage) {
              fromId = candidate;
              break;
            }
          }
          if (fromId && lineage) {
            consumed.add(fromId);
            add("clip-replace", entry.id, { fromId, lineage, item });
          } else {
            add("clip-upsert", entry.id, { item });
          }
          continue;
        }
        if (Boolean(known.isPinned) !== Boolean(entry.isPinned))
          add("pin-set", entry.id, { isPinned: Boolean(entry.isPinned) });
        // An empty language clears it.
        if ((entry.language ?? "") !== (known.language ?? ""))
          add("language-set", entry.id, { language: entry.language ?? "" });
        // OCR has its own clock: a late result never rewrites the clip.
        if (entry.ocrText !== undefined && entry.ocrText !== known.ocrText)
          add("ocr-set", entry.id, { ocrText: entry.ocrText });
        if ((entry.snippetTag ?? null) !== (known.snippetTag ?? null))
          add("snippet-set", entry.id, { snippetTag: entry.snippetTag ?? null });
      }
      for (const id of Object.keys(replica.items))
        if (!present.has(id) && !consumed.has(id))
          add("clip-delete", id, { deleted: true });

      // Slots and shared settings wait for the first pull: at first link the desktop's win.
      if (state.pulledOnce) {
        const desired = new Map(
          (await ports.slots.list()).map(({ slot, itemId }) => [slot, itemId]),
        );
        const current = new Map(
          materializeQuickSlots(replica).map(({ slot, itemId }) => [
            slot,
            itemId,
          ]),
        );
        for (const [slot, itemId] of desired) {
          if (current.get(slot) !== itemId)
            add("slot-assign", String(slot), { slot, itemId });
        }
        for (const slot of current.keys())
          if (!desired.has(slot)) add("slot-remove", String(slot), { slot });

        const shared = await ports.settings.getShared();
        const changed: Record<string, unknown> = {};
        for (const field of SHARED_FIELDS) {
          if (
            JSON.stringify(shared[field]) !==
            JSON.stringify(replica.sharedSettings[field])
          )
            changed[field] = shared[field];
        }
        if (Object.keys(changed).length > 0)
          add("shared-setting-set", "shared-settings", changed);
      }

      if (created.length === 0) {
        if (!loaded || loaded !== state) await persist(state);
        if (edits.length > 0) await ports.history.clearSyncEdits(edits);
        return 0;
      }
      const { state: merged, changedItemIds } = mergeOperations(replica, created);
      // The merge can settle against local intent (a competing replacement
      // won, a snippet tag stays with another clip): the catalog follows it.
      const entries = new Map(catalog.entries.map((entry) => [entry.id, entry]));
      const deletes: string[] = [];
      const metadata: RemoteClipMetadata[] = [];
      for (const id of changedItemIds) {
        const entry = entries.get(id);
        if (!entry) continue;
        const next = Object.prototype.hasOwnProperty.call(merged.items, id)
          ? merged.items[id]
          : undefined;
        if (!next) deletes.push(id);
        else if (
          Boolean(next.isPinned) !== entry.isPinned ||
          (next.language ?? "") !== (entry.language ?? "") ||
          (next.ocrText ?? null) !== (entry.ocrText ?? null) ||
          (next.snippetTag ?? null) !== (entry.snippetTag ?? null)
        )
          metadata.push(metadataOf(id, next));
      }
      const mutation =
        deletes.length > 0 || metadata.length > 0
          ? await ports.history.applyRemoteChanges({ upserts: [], deletes, metadata })
          : null;
      // A superseded clip's slot moved to the surviving one in the merge.
      const slotsChanged =
        state.pulledOnce && deletes.length > 0
          ? await ports.slots.replaceAll(materializeQuickSlots(merged))
          : false;
      const nextReplica = withoutContent(merged);
      for (const id of mutation?.retentionDroppedIds ?? []) delete nextReplica.items[id];
      await persist({ ...state, replica: nextReplica }, created);
      if (edits.length > 0) await ports.history.clearSyncEdits(edits);
      if (mutation || slotsChanged)
        ports.onRemoteApplied?.({ mutation, slotsChanged, settingsChanged: false });
      return created.length;
    });

  /** Plain copies of remote operations, or null when one cannot be read yet. */
  const readable = async (
    operations: readonly SyncOperation[],
  ): Promise<SyncOperation[] | null> => {
    const encrypted = operations.some(
      (entry) => entry.encryptedBody.mode !== "none",
    );
    if (!encrypted) return [...operations];
    const key = ports.keys.sessionKey();
    const profileId = await ports.keys.profileId();
    if (!key || !profileId) return null;
    try {
      const plain: SyncOperation[] = [];
      for (const entry of operations) {
        plain.push(
          entry.encryptedBody.mode === "none"
            ? entry
            : {
                ...entry,
                encryptedBody: {
                  mode: "none",
                  body: await decryptSyncBody({
                    key,
                    profileId,
                    operation: entry,
                  }),
                },
              },
        );
      }
      return plain;
    } finally {
      key.fill(0);
    }
  };

  const recentKey = (entry: SyncOperation) =>
    `${entry.actorId}|${entry.clock.wallTime}|${entry.clock.counter}|${entry.operationId}`;

  /** Refuses exact replays and a different operation reusing an actor clock (as the desktop does). */
  const fresh = (
    state: StoredSyncState,
    operations: readonly SyncOperation[],
  ): SyncOperation[] => {
    const seen = new Map<string, string>();
    for (const key of state.recent) {
      const cut = key.lastIndexOf("|");
      seen.set(key.slice(0, cut), key.slice(cut + 1));
    }
    const accepted: SyncOperation[] = [];
    for (const entry of operations) {
      const clockKey = `${entry.actorId}|${entry.clock.wallTime}|${entry.clock.counter}`;
      if (seen.has(clockKey)) continue;
      seen.set(clockKey, entry.operationId);
      accepted.push(entry);
    }
    return accepted;
  };

  const receive = (operations: readonly SyncOperation[]) =>
    serialized(async (): Promise<boolean> => {
      if (operations.length === 0) return true;
      const state = await load();
      const incoming = fresh(state, operations);
      // Skipping part of a batch would let the vector pass it: all or nothing.
      const plain = await readable(incoming);
      if (!plain) return false;
      const before = state.replica;
      const {
        state: merged,
        changedItemIds,
        slotsChanged,
        settingsChanged,
      } = mergeOperations(before, plain);
      const upserts: ClipboardItem[] = [];
      const deletes: string[] = [];
      const metadata: RemoteClipMetadata[] = [];
      for (const id of changedItemIds) {
        const next = Object.prototype.hasOwnProperty.call(merged.items, id)
          ? merged.items[id]
          : undefined;
        const previous = Object.prototype.hasOwnProperty.call(before.items, id)
          ? before.items[id]
          : undefined;
        const contentKey = `clip:${id}:content`;
        const contentChanged =
          JSON.stringify(merged.registers.clocks[contentKey]) !==
          JSON.stringify(before.registers.clocks[contentKey]);
        if (!next) {
          if (previous) deletes.push(id);
        } else if (!previous || contentChanged) {
          upserts.push(next);
        } else {
          metadata.push(metadataOf(id, next));
        }
      }
      // Settings first (they may change retention), then history, then slots.
      // The replica is persisted last: a failure before it replays the batch.
      if (settingsChanged.length > 0) {
        const patch: Record<string, unknown> = {};
        for (const field of settingsChanged)
          patch[field] = merged.sharedSettings[field as keyof SharedSettings];
        await ports.settings.applyShared(patch as Partial<SharedSettings>);
      }
      const mutation = await ports.history.applyRemoteChanges({
        upserts,
        deletes,
        metadata,
      });
      const slotsApplied = slotsChanged
        ? await ports.slots.replaceAll(materializeQuickSlots(merged))
        : false;
      const replica = withoutContent(merged);
      // Remote clips our retention did not keep are not deletions.
      for (const id of mutation?.retentionDroppedIds ?? [])
        delete replica.items[id];
      const recent = [...state.recent, ...incoming.map(recentKey)].slice(
        -RECENT_LIMIT,
      );
      await persist({ ...state, replica, recent });
      ports.onRemoteApplied?.({
        mutation,
        slotsChanged: slotsApplied,
        settingsChanged: settingsChanged.length > 0,
      });
      return true;
    });

  const forgetLocally = (ids: readonly string[]) =>
    serialized(async () => {
      if (ids.length === 0) return;
      const state = await load();
      const items = { ...state.replica.items };
      for (const id of ids) delete items[id];
      await persist({ ...state, replica: { ...state.replica, items } });
    });

  const syncOnce = async (): Promise<void> => {
    const link = ports.bridge.status();
    // The host takes pushes when the desktop is live, and into the offline
    // mailbox when it is closed; pulls need the live desktop.
    const reachable =
      link.sync === "live" ||
      (link.desktop === "offline" && link.mailbox === "available");
    if (!reachable || !link.profile || link.profile === "unknown") return;
    // The legacy density upgrade queues its reset before anything is relayed
    // or merged.
    await serialized(load);
    const encrypted = link.profile === "encrypted";

    // 1. Outbox, in order; only acknowledged operations leave it.
    for (;;) {
      const outbox = (await readKey<SyncOperation[]>(OUTBOX_KEY)) ?? [];
      if (outbox.length === 0) break;
      const batch = outbox.slice(0, MAX_OPERATIONS_PER_MESSAGE);
      let wire: SyncOperation[] = batch;
      if (encrypted) {
        const key = ports.keys.sessionKey();
        const profileId = await ports.keys.profileId();
        if (!key || !profileId) return; // wait for the key handoff
        try {
          wire = [];
          for (const entry of batch) {
            wire.push({
              ...entry,
              encryptedBody: await encryptSyncBody({
                key,
                profileId,
                kind: entry.kind,
                targetId: entry.targetId,
                body:
                  entry.encryptedBody.mode === "none"
                    ? entry.encryptedBody.body
                    : null,
              }),
            });
          }
        } finally {
          key.fill(0);
        }
      }
      const reply = await ports.bridge.request({
        type: "PUSH_OPERATIONS",
        operations: wire,
      });
      if (reply.type !== "ACK") return;
      const acknowledged = new Set(reply.ack.operationIds ?? []);
      if (acknowledged.size === 0) return;
      await serialized(async () => {
        const latest = (await readKey<SyncOperation[]>(OUTBOX_KEY)) ?? [];
        await ports.storage.set({
          [OUTBOX_KEY]: latest.filter(
            (entry) => !acknowledged.has(entry.operationId),
          ),
        });
      });
    }

    // 2. Pull everything after the contiguous checkpoint, then acknowledge it.
    if (link.sync !== "live") return;
    for (;;) {
      const { pullCheckpoint } = await load();
      const reply = await ports.bridge.request({
        type: "PULL_OPERATIONS",
        since: pullCheckpoint,
        limit: MAX_PULL_LIMIT,
      });
      if (reply.type !== "PUSH_OPERATIONS") return;
      // Unreadable (no key yet): keep the checkpoint, retry later.
      if (!(await receive(reply.operations))) return;
      await serialized(async () => {
        const state = await load();
        const checkpoint = structuredClone(state.pullCheckpoint);
        for (const entry of reply.operations) {
          const current = checkpoint[entry.clock.actorId];
          if (
            !current ||
            current.wallTime < entry.clock.wallTime ||
            (current.wallTime === entry.clock.wallTime &&
              current.counter < entry.clock.counter)
          ) {
            Object.defineProperty(checkpoint, entry.clock.actorId, {
              value: {
                wallTime: entry.clock.wallTime,
                counter: entry.clock.counter,
              },
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }
        await persist({
          ...state,
          pullCheckpoint: checkpoint,
          pulledOnce: true,
        });
      });
      if (reply.operations.length < MAX_PULL_LIMIT) break;
    }
    const state = await load();
    await ports.bridge.request({
      type: "ACK",
      ack: { actorId: state.actorId, vector: state.pullCheckpoint },
    });
  };

  // Single flight: timers, reconnects, and events never push one batch twice;
  // a call arriving mid-run schedules exactly one more pass.
  let running: Promise<void> | null = null;
  let again = false;
  const sync = (): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await syncOnce();
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    reconcileLocal,
    receive,
    forgetLocally,
    sync,
    outboxSize: async () =>
      ((await readKey<SyncOperation[]>(OUTBOX_KEY)) ?? []).length,
  };
}
