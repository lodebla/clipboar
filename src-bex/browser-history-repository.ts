import {
  hasValidClipFeatureFields,
  isClipboardType,
  isOcrText,
  normalizeClipboardItems,
  normalizeSnippetTag,
} from "../src/shared/data-contracts";
import {
  normalizeContent,
  selectRetainedHistory,
} from "../src/shared/history-engine";
import {
  createHistoryCatalogEntry,
  HISTORY_CATALOG_SCHEMA_VERSION,
  HISTORY_UNDO_WINDOW_MS,
  type HistoryCatalogEntry,
  type HistoryCatalogSnapshot,
  type HistoryMutation,
  type HistoryPayload,
  type HistorySearchPayload,
  type HistoryThumbnail,
  type HistoryThumbnailState,
} from "../src/shared/history-repository";
import {
  LINK_PREVIEW_LIMITS,
  sanitizeLinkPreview,
  type LinkPreview,
} from "../src/shared/link-preview";
import { SNIPPET_TAG_CONFLICT_ERROR } from "../src/shared/surface-client";
import type { ClipboardItem, UserSettings } from "../src/shared/types";
import type {
  ExtendedBrowserHistoryRepository,
  HistoryStorageArea,
} from "./history-repository";

const CATALOG_KEY = "history:v2:catalog";
const PAYLOAD_PREFIX = "history:v2:payload:";
const THUMBNAIL_PREFIX = "history:v2:thumbnail:";
const LINK_PREVIEW_PREFIX = "history:v2:preview:";
const LINK_PREVIEW_INDEX_KEY = "history:v2:preview-index";
const TOMBSTONE_PREFIX = "history:v2:tombstone:";
const DERIVED_PREFIX = "history:v2:derived:";
/** Clip renames (legacy id → content id) whose Quick Slots still need to follow. */
const PENDING_RENAMES_KEY = "history:v2:pending-renames";
/** Local edits sync has not emitted yet (`SyncEdit`), in the order they happened. */
const SYNC_EDITS_KEY = "history:v2:sync-edits";
/** `replaceItemContent` refusal: another live clip already holds that content. */
export const REPLACEMENT_CONTENT_CONFLICT = "Replacement content matches another clip";

interface SavedLinkPreviewRecord {
  id: string;
  preview: LinkPreview;
  savedAt: number;
}

interface SavedLinkPreviewIndexEntry {
  id: string;
  savedAt: number;
  size: number;
}

/** `from` → `to`; for each `to`, the first listed `from` is the survivor. */
export interface ClipRename {
  from: string;
  to: string;
}

/**
 * A local content edit sync has not emitted yet: `from` → `to` (an Undo too;
 * `from === to` for an in-place edit), or `from: null` when `to` was captured
 * again, so its content is no edit's any more. Earlier edits stay as the
 * ancestry of edits made from them. `id` is what clearing removes.
 */
export interface SyncEdit {
  id: string;
  from: string | null;
  to: string;
}

/** Remote metadata-only change of a clip (its content is unchanged). */
export type RemoteClipMetadata = Pick<
  ClipboardItem,
  "id" | "isPinned" | "language" | "ocrText" | "snippetTag"
>;

interface ActiveUndoTombstone {
  consumed: false;
  token: string;
  expiresAt: number;
  items: ClipboardItem[];
  thumbnails: HistoryThumbnail[];
  /** Content replacement this Undo reverses: `to` leaves, `from` comes back. */
  replacement?: ClipRename;
}

interface ConsumedUndoTombstone {
  consumed: true;
}

type UndoTombstone = ActiveUndoTombstone | ConsumedUndoTombstone;

interface RepositoryOptions {
  payloadBatchSize?: number;
  now?: () => number;
  createToken?: () => string;
  loadRetentionSettings?: () => Promise<
    Pick<UserSettings, "historyLimit" | "retentionDays">
  >;
  /** Content-derived id for captured clips (Sync Conflict Rule 3). */
  identify?: (item: Pick<ClipboardItem, "type" | "content">) => Promise<string>;
}

const emptySnapshot = (): HistoryCatalogSnapshot => ({
  schemaVersion: HISTORY_CATALOG_SCHEMA_VERSION,
  revision: 0,
  mediaRevision: 0,
  entries: [],
});

export class BrowserHistoryRepository implements ExtendedBrowserHistoryRepository {
  private snapshot: HistoryCatalogSnapshot | null = null;
  private initialization: Promise<void> | null = null;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private readonly payloadBatchSize: number;
  private readonly now: () => number;
  private readonly createToken: () => string;
  private readonly loadRetentionSettings: () => Promise<
    Pick<UserSettings, "historyLimit" | "retentionDays">
  >;
  private readonly identify?: (item: Pick<ClipboardItem, "type" | "content">) => Promise<string>;

  constructor(
    private readonly storage: HistoryStorageArea,
    options: RepositoryOptions = {},
  ) {
    this.payloadBatchSize = Math.max(1, options.payloadBatchSize || 100);
    this.now = options.now || Date.now;
    this.createToken = options.createToken || defaultToken;
    this.loadRetentionSettings =
      options.loadRetentionSettings ||
      (async () => ({ historyLimit: 0, retentionDays: 0 }));
    this.identify = options.identify;
  }

  initialize(): Promise<void> {
    this.initialization ||= this.load();
    return this.initialization;
  }

  async getCatalogSnapshot(): Promise<HistoryCatalogSnapshot> {
    await this.initialize();
    return clone(this.snapshot || emptySnapshot());
  }

  async getPayload(id: string): Promise<HistoryPayload | null> {
    await this.initialize();
    const stored = await this.storage.get(payloadKey(id));
    const payload = stored[payloadKey(id)] as HistoryPayload | undefined;
    return payload ? clone(payload) : null;
  }

  async getThumbnail(id: string): Promise<HistoryThumbnail | null> {
    await this.initialize();
    const stored = await this.storage.get(thumbnailKey(id));
    return clone(
      (stored[thumbnailKey(id)] as HistoryThumbnail | undefined) || null,
    );
  }

  async getLinkPreview(id: string): Promise<LinkPreview | null> {
    await this.initialize();
    const entry = this.activeSnapshot().entries.find(({ id: current }) => current === id);
    if (!entry || entry.type !== "link") return null;
    const stored = await this.storage.get(linkPreviewKey(id));
    const record = parseSavedLinkPreviewRecord(stored[linkPreviewKey(id)], id);
    return record?.preview ?? null;
  }

  saveLinkPreview(id: string, preview: LinkPreview): Promise<void> {
    return this.enqueue(async () => {
      await this.initialize();
      const entry = this.activeSnapshot().entries.find(({ id: current }) => current === id);
      if (!entry || entry.type !== "link") return;
      const payload = await this.getPayload(id);
      if (!payload || payload.type !== "link") return;
      const normalized = sanitizeLinkPreview(preview);
      if (!normalized) return;
      await this.upsertLinkPreviewRecord({
        id,
        preview: normalized,
        savedAt: this.now(),
      });
    });
  }

  put(captured: ClipboardItem): Promise<HistoryMutation> {
    return this.enqueue(async () => {
      await this.initialize();
      if (!hasValidClipFeatureFields(captured as unknown as Record<string, unknown>))
        throw new Error("Invalid clipboard item");
      const item = this.identify ? { ...captured, id: await this.identify(captured) } : captured;
      const snapshot = this.activeSnapshot();
      const matchingDuplicates: HistoryCatalogEntry[] = [];
      const normalizedContent = normalizeContent(item.content, item.type);
      for (const entry of snapshot.entries) {
        if (entry.type !== item.type) continue;
        const payload = await this.getPayload(entry.id);
        if (
          payload &&
          normalizeContent(payload.content, entry.type) === normalizedContent
        ) {
          matchingDuplicates.push(entry);
        }
      }
      const canonicalEntry =
        matchingDuplicates.find((entry) => entry.id === item.id) ||
        matchingDuplicates.reduce<HistoryCatalogEntry | undefined>(
          (newest, entry) =>
            !newest || entry.timestamp > newest.timestamp ? entry : newest,
          undefined,
        );
      // With content ids the computed id always survives; a legacy duplicate
      // only donates its metadata (and its slot, if the survivor has none).
      const canonicalId = this.identify ? item.id : canonicalEntry?.id || item.id;
      const committedItem: ClipboardItem = {
        ...item,
        id: canonicalId,
        language: item.language ?? canonicalEntry?.language,
        isPinned: Boolean(item.isPinned || canonicalEntry?.isPinned),
        source: item.source ?? canonicalEntry?.source ?? "extension",
        customCategory: item.customCategory ?? canonicalEntry?.customCategory,
        exclusiveCategory:
          item.exclusiveCategory ?? canonicalEntry?.exclusiveCategory,
        sourceContext: item.sourceContext
          ? { ...item.sourceContext }
          : canonicalEntry?.sourceContext
            ? { ...canonicalEntry.sourceContext }
            : undefined,
        ocrText: item.ocrText ?? canonicalEntry?.ocrText,
        files: item.files ?? canonicalEntry?.files,
        sourceApp: item.sourceApp ?? canonicalEntry?.sourceApp,
        // A recapture keeps the tag the user gave this content.
        snippetTag:
          item.snippetTag ??
          canonicalEntry?.snippetTag ??
          matchingDuplicates.find((entry) => entry.snippetTag)?.snippetTag,
      };
      const obsoleteDuplicateIds = new Set(
        matchingDuplicates
          .map(({ id }) => id)
          .filter((id) => id !== canonicalId),
      );
      if (
        item.id !== canonicalId &&
        snapshot.entries.some(({ id }) => id === item.id)
      ) {
        obsoleteDuplicateIds.add(item.id);
      }
      const candidateEntries = snapshot.entries.filter(
        (entry) =>
          entry.id !== canonicalId &&
          entry.id !== item.id &&
          !obsoleteDuplicateIds.has(entry.id),
      );
      if (
        committedItem.snippetTag &&
        candidateEntries.some((entry) => entry.snippetTag === committedItem.snippetTag)
      )
        throw new Error(SNIPPET_TAG_CONFLICT_ERROR);
      const committedEntry = createHistoryCatalogEntry(committedItem);
      if (canonicalEntry?.id === canonicalId) {
        committedEntry.thumbnailState = canonicalEntry.thumbnailState;
        committedEntry.thumbnailRetryAt = canonicalEntry.thumbnailRetryAt;
      }
      const renames: ClipRename[] = matchingDuplicates
        .filter(({ id }) => id !== canonicalId)
        .sort((a, b) => b.timestamp - a.timestamp)
        .map(({ id }) => ({ from: id, to: canonicalId }));
      candidateEntries.push(committedEntry);
      const { entries, droppedIds } =
        await this.selectRetainedEntries(candidateEntries);
      const retainedIds = new Set(entries.map(({ id }) => id));
      if (retainedIds.has(canonicalId)) {
        await this.storage.set({
          [payloadKey(canonicalId)]: toPayload(committedItem),
        });
      }
      const next = { ...snapshot, revision: snapshot.revision + 1, entries };
      // Capturing an edit's content again makes it a capture for sync.
      const lastEdit = (await this.readSyncEdits()).filter(({ to }) => to === canonicalId).at(-1);
      await this.persistSnapshot(next, {
        ...(this.identify ? await this.withPendingRenames(renames) : {}),
        ...(lastEdit && lastEdit.from !== null ? await this.withSyncEdit(null, canonicalId) : {}),
      });
      await this.runBestEffortCleanup(() =>
        this.removePayloadRecords(
          [...new Set([...obsoleteDuplicateIds, ...droppedIds])].filter(
            (id) => !retainedIds.has(id),
          ),
        ),
      );
      return withDropped(
        mutation(next.revision, "add", retainedIds.has(canonicalId) ? [canonicalId] : []),
        droppedIds,
      );
    });
  }

  delete(ids: string[]): Promise<HistoryMutation> {
    return this.enqueue(async () => {
      await this.initialize();
      const snapshot = this.activeSnapshot();
      const idSet = new Set(ids);
      const existing = snapshot.entries.filter((entry) => idSet.has(entry.id));
      const items = (
        await Promise.all(existing.map((entry) => this.materialize(entry)))
      ).filter((item): item is ClipboardItem => Boolean(item));
      const thumbnails = (
        await Promise.all(existing.map((entry) => this.getThumbnail(entry.id)))
      ).filter((value): value is HistoryThumbnail => Boolean(value));
      const token = this.createToken();
      const expiresAt = this.now() + HISTORY_UNDO_WINDOW_MS;
      const tombstone: ActiveUndoTombstone = {
        consumed: false,
        token,
        expiresAt,
        items,
        thumbnails,
      };
      await this.storage.set({ [tombstoneKey(token)]: tombstone });
      const next = {
        ...snapshot,
        revision: snapshot.revision + 1,
        entries: snapshot.entries.filter((entry) => !idSet.has(entry.id)),
      };
      await this.persistSnapshot(next);
      await this.runBestEffortCleanup(() =>
        this.removePayloadRecords(existing.map(({ id }) => id)),
      );
      return {
        ...mutation(
          next.revision,
          "delete",
          existing.map(({ id }) => id),
        ),
        undoToken: token,
        expiresAt,
      };
    });
  }

  restore(token: string): Promise<HistoryMutation> {
    return this.enqueue(async () => {
      await this.initialize();
      const key = tombstoneKey(token);
      const storedResult = await this.storage.get(key);
      const tombstone = parseUndoTombstone(storedResult[key], token);
      if (
        !tombstone ||
        tombstone.consumed ||
        tombstone.expiresAt < this.now()
      ) {
        if (Object.prototype.hasOwnProperty.call(storedResult, key)) {
          await this.runBestEffortCleanup(() => this.storage.remove(key));
        }
        throw new Error("Undo token is missing or expired");
      }
      const snapshot = this.activeSnapshot();
      // Undoing a content replacement takes its result back out.
      const replacedBy = tombstone.replacement?.to;
      const remaining = snapshot.entries.filter(({ id }) => id !== replacedBy);
      const renamedTo = new Map<string, string>();
      // Items deleted before a clip-id key change come back under the current
      // content id; one that is live again (recaptured meanwhile) stays as is.
      if (this.identify) {
        const identify = this.identify;
        const live = new Set(remaining.map(({ id }) => id));
        const items: ClipboardItem[] = [];
        for (const item of tombstone.items) {
          const id = await identify(item);
          if (live.has(id) || renamedTo.has(item.id)) continue;
          renamedTo.set(item.id, id);
          live.add(id);
          items.push({ ...item, id });
        }
        tombstone.items = items;
        tombstone.thumbnails = tombstone.thumbnails.flatMap((thumbnail) => {
          const id = renamedTo.get(thumbnail.id);
          return id ? [{ ...thumbnail, id }] : [];
        });
      }
      const restoredIds = new Set(tombstone.items.map(({ id }) => id));
      const candidateEntries = remaining.filter(
        (entry) => !restoredIds.has(entry.id),
      );
      const restoredTags = new Set(
        tombstone.items.flatMap(({ snippetTag }) => (snippetTag ? [snippetTag] : [])),
      );
      if (candidateEntries.some(({ snippetTag }) => snippetTag && restoredTags.has(snippetTag)))
        throw new Error(SNIPPET_TAG_CONFLICT_ERROR);
      candidateEntries.push(
        ...tombstone.items.map((item) => {
          const entry = createHistoryCatalogEntry(item, {
            thumbnailState: item.type === "image" ? "missing" : undefined,
          });
          if (tombstone.thumbnails.some(({ id }) => id === item.id))
            entry.thumbnailState = "ready";
          return entry;
        }),
      );
      const { entries, droppedIds } =
        await this.selectRetainedEntries(candidateEntries);
      const retainedIds = new Set(entries.map(({ id }) => id));
      const values: Record<string, unknown> = {};
      for (const item of tombstone.items) {
        if (retainedIds.has(item.id))
          values[payloadKey(item.id)] = toPayload(item);
      }
      for (const thumbnail of tombstone.thumbnails) {
        if (retainedIds.has(thumbnail.id))
          values[thumbnailKey(thumbnail.id)] = thumbnail;
      }
      if (Object.keys(values).length > 0) await this.storage.set(values);
      const next = { ...snapshot, revision: snapshot.revision + 1, entries };
      const original = tombstone.replacement
        ? renamedTo.get(tombstone.replacement.from) ?? tombstone.replacement.from
        : undefined;
      const reversed: ClipRename | undefined =
        replacedBy && original && retainedIds.has(original)
          ? { from: replacedBy, to: original }
          : undefined;
      await this.persistSnapshot(next, {
        [key]: { consumed: true } satisfies ConsumedUndoTombstone,
        ...(reversed ? await this.withReplacement(reversed) : {}),
      });
      await this.runBestEffortCleanup(() =>
        this.removePayloadRecords(
          replacedBy && !retainedIds.has(replacedBy) ? [...droppedIds, replacedBy] : droppedIds,
        ),
      );
      await this.runBestEffortCleanup(() => this.storage.remove(key));
      const result = withDropped(
        mutation(next.revision, "restore", [
          ...new Set([...[...restoredIds].filter((id) => retainedIds.has(id)), ...(reversed ? [reversed.from] : [])]),
        ]),
        droppedIds,
      );
      return reversed ? { ...result, replacement: reversed } : result;
    });
  }

  setPinned(id: string, pinned: boolean): Promise<HistoryMutation> {
    return this.updateEntry(
      id,
      "pin",
      (entry) => ({ ...entry, isPinned: pinned }),
      !pinned,
    );
  }

  updateLanguage(id: string, language: string): Promise<HistoryMutation> {
    return this.updateEntry(id, "update-language", (entry) => ({
      ...entry,
      language,
    }));
  }

  /** OCR results never move a clip: timestamp and order stay as they are. */
  setOcrText(id: string, text: string): Promise<HistoryMutation> {
    if (!isOcrText(text)) return Promise.reject(new Error("Invalid OCR text"));
    return this.updateEntry(id, "update-ocr", (entry) => {
      if (entry.type !== "image") throw new Error("OCR text belongs to image clips");
      return { ...entry, ocrText: text };
    });
  }

  /** Assigns (stored lowercase) or clears (`null`) the clip's unique snippet tag. */
  setSnippetTag(id: string, tag: string | null): Promise<HistoryMutation> {
    const snippetTag = tag === null ? undefined : normalizeSnippetTag(tag);
    if (snippetTag === null) return Promise.reject(new Error("Invalid snippet tag"));
    return this.updateEntry(id, "update-snippet", (entry, entries) => {
      if (snippetTag && (entry.type === "image" || entry.type === "file"))
        throw new Error("Invalid snippet tag");
      if (snippetTag && entries.some((other) => other.id !== id && other.snippetTag === snippetTag))
        throw new Error(SNIPPET_TAG_CONFLICT_ERROR);
      return { ...entry, snippetTag };
    });
  }

  async getItemBySnippetTag(tag: string): Promise<ClipboardItem | null> {
    const snippetTag = normalizeSnippetTag(tag);
    if (!snippetTag) return null;
    await this.initialize();
    const entry = this.activeSnapshot().entries.find((current) => current.snippetTag === snippetTag);
    return entry ? this.materialize(entry) : null;
  }

  /**
   * Replaces a clip's content under the id of the new content, keeping its
   * metadata, slot, tag, timestamp, and position; Undo brings the original
   * back. An edit the content id does not see (surrounding whitespace, line
   * endings) rewrites the payload in place. Content another clip already
   * holds is refused.
   */
  replaceItemContent(id: string, newContent: string): Promise<HistoryMutation> {
    return this.enqueue(async () => {
      await this.initialize();
      const snapshot = this.activeSnapshot();
      const entry = snapshot.entries.find((current) => current.id === id);
      const original = entry && (await this.materialize(entry));
      if (!entry || !original) throw new Error("Clipboard item no longer exists");
      if (
        typeof newContent !== "string" ||
        !newContent.trim() ||
        entry.type === "file" ||
        (entry.type === "image" && !newContent.startsWith("data:image/"))
      )
        throw new Error("Invalid clip content");
      if (newContent === original.content)
        return mutation(snapshot.revision, "replace-content", []);
      const normalized = normalizeContent(newContent, entry.type);
      const inPlace = normalized === normalizeContent(original.content, entry.type);
      const toId = inPlace
        ? id
        : this.identify
          ? await this.identify({ type: entry.type, content: newContent })
          : defaultToken();
      if (!inPlace) {
        for (const other of snapshot.entries) {
          if (other.id === id) continue;
          if (other.id === toId) throw new Error(REPLACEMENT_CONTENT_CONFLICT);
          if (other.type !== entry.type) continue;
          const payload = await this.getPayload(other.id);
          if (payload && normalizeContent(payload.content, other.type) === normalized)
            throw new Error(REPLACEMENT_CONTENT_CONFLICT);
        }
      }
      // The edit keeps the original's place among clips of equal timestamp;
      // OCR of the old image no longer applies (Undo restores it).
      const replacement: ClipboardItem = {
        ...original,
        id: toId,
        positionId: inPlace ? original.positionId : original.positionId ?? original.id,
        content: newContent,
        ocrText: undefined,
        searchableText: undefined,
      };
      const entries = snapshot.entries.map((current) =>
        current.id === id
          ? createHistoryCatalogEntry(replacement, {
              thumbnailState: entry.type === "image" ? "pending" : undefined,
            })
          : current,
      );
      sortEntries(entries);
      const thumbnail = await this.getThumbnail(id);
      const token = this.createToken();
      const expiresAt = this.now() + HISTORY_UNDO_WINDOW_MS;
      const renamed: ClipRename = { from: id, to: toId };
      const tombstone: ActiveUndoTombstone = {
        consumed: false,
        token,
        expiresAt,
        items: [original],
        thumbnails: thumbnail ? [thumbnail] : [],
        replacement: renamed,
      };
      const next = { ...snapshot, revision: snapshot.revision + 1, entries };
      await this.persistSnapshot(next, {
        [tombstoneKey(token)]: tombstone,
        [payloadKey(toId)]: toPayload(replacement),
        ...await this.withReplacement(renamed),
      });
      // The old content's derived records (an image's thumbnail) are stale.
      await this.runBestEffortCleanup(() =>
        inPlace ? this.storage.remove(thumbnailKey(id)) : this.removePayloadRecords([id]),
      );
      return {
        ...mutation(next.revision, "replace-content", inPlace ? [id] : [id, toId]),
        undoToken: token,
        expiresAt,
        replacement: renamed,
      };
    });
  }

  replace(
    items: ClipboardItem[],
    reason:
      | "replace"
      | "native-sync"
      | "startup-prune"
      | "settings-change" = "replace",
  ): Promise<HistoryMutation> {
    return this.enqueue(async () => {
      await this.initialize();
      const normalized = normalizeClipboardItems(items);
      const tags = normalized.flatMap(({ snippetTag }) => (snippetTag ? [snippetTag] : []));
      if (new Set(tags).size !== tags.length) throw new Error(SNIPPET_TAG_CONFLICT_ERROR);
      const previous = this.activeSnapshot();
      const { entries, droppedIds } = await this.selectRetainedEntries(
        normalized.map((item) => createHistoryCatalogEntry(item)),
      );
      const retainedIds = new Set(entries.map(({ id }) => id));
      const retainedItems = normalized.filter(({ id }) => retainedIds.has(id));
      const payloads: Record<string, unknown> = {};
      for (const item of retainedItems)
        payloads[payloadKey(item.id)] = toPayload(item);
      if (Object.keys(payloads).length > 0) await this.storage.set(payloads);
      const next: HistoryCatalogSnapshot = {
        ...previous,
        revision: previous.revision + 1,
        entries,
      };
      await this.persistSnapshot(next);
      await this.runBestEffortCleanup(() =>
        this.clearLinkPreviewRecords(),
      );
      return withDropped(
        mutation(next.revision, reason, entries.map(({ id }) => id)),
        droppedIds,
      );
    });
  }

  prune(
    reason: "startup-prune" | "settings-change",
  ): Promise<HistoryMutation | null> {
    return this.enqueue(async () => {
      await this.initialize();
      const snapshot = this.activeSnapshot();
      const { entries, droppedIds } = await this.selectRetainedEntries(
        snapshot.entries,
      );
      if (
        entries.length === snapshot.entries.length &&
        entries.every(
          (entry, index) => entry.id === snapshot.entries[index]?.id,
        )
      ) {
        return null;
      }

      const next = {
        ...snapshot,
        revision: snapshot.revision + 1,
        entries,
      };
      await this.persistSnapshot(next);
      await this.runBestEffortCleanup(() =>
        this.removePayloadRecords(droppedIds),
      );
      return withDropped(mutation(next.revision, reason, droppedIds), droppedIds);
    });
  }

  /**
   * Applies merged remote sync state: upserts keep their ids (no
   * content deduplication — the replicas must agree on identity), deletes,
   * and metadata-only updates, under the usual retention. Reason
   * "native-sync" tells observers not to re-emit these changes. A snippet
   * tag the merge gave a clip wins over a local, not yet synced holder.
   */
  applyRemoteChanges(changes: {
    upserts: readonly ClipboardItem[];
    deletes: readonly string[];
    metadata: readonly RemoteClipMetadata[];
  }): Promise<HistoryMutation | null> {
    return this.enqueue(async () => {
      await this.initialize();
      if (!changes.upserts.length && !changes.deletes.length && !changes.metadata.length) return null;
      const snapshot = this.activeSnapshot();
      const deleted = new Set(changes.deletes);
      const upserted = new Map(changes.upserts.map((item) => [item.id, item]));
      const metadata = new Map(changes.metadata.map((entry) => [entry.id, entry]));
      const candidates = snapshot.entries
        .filter(({ id }) => !deleted.has(id) && !upserted.has(id))
        .map((entry) => {
          const update = metadata.get(entry.id);
          return update
            ? {
                ...entry,
                isPinned: update.isPinned,
                language: update.language,
                ocrText: entry.type === "image" ? update.ocrText : undefined,
                snippetTag: entry.type === "image" || entry.type === "file" ? undefined : update.snippetTag,
              }
            : entry;
        });
      for (const item of upserted.values()) {
        candidates.push(
          createHistoryCatalogEntry(item, { thumbnailState: item.type === "image" ? "pending" : undefined }),
        );
      }
      const remoteTags = new Set(
        candidates.flatMap(({ id, snippetTag }) =>
          snippetTag && (upserted.has(id) || metadata.has(id)) ? [snippetTag] : [],
        ),
      );
      for (const [index, entry] of candidates.entries()) {
        if (entry.snippetTag && remoteTags.has(entry.snippetTag) && !upserted.has(entry.id) && !metadata.has(entry.id))
          candidates[index] = { ...entry, snippetTag: undefined };
      }
      const { entries, droppedIds } = await this.selectRetainedEntries(candidates);
      const retainedIds = new Set(entries.map(({ id }) => id));
      const payloads: Record<string, unknown> = {};
      for (const item of upserted.values()) {
        if (retainedIds.has(item.id)) payloads[payloadKey(item.id)] = toPayload(item);
      }
      if (Object.keys(payloads).length > 0) await this.storage.set(payloads);
      const next = { ...snapshot, revision: snapshot.revision + 1, entries };
      await this.persistSnapshot(next);
      await this.runBestEffortCleanup(async () => {
        await this.removePayloadRecords(
          [...new Set([...deleted, ...droppedIds])].filter((id) => !retainedIds.has(id)),
        );
        await this.removeLinkPreviewRecords([...upserted.keys()]);
        // Replaced content invalidates the old thumbnail.
        await this.storage.remove([...upserted.keys()].map((id) => thumbnailKey(id)));
      });
      return withDropped(
        mutation(next.revision, "native-sync", [
          ...new Set([...deleted, ...upserted.keys(), ...metadata.keys(), ...droppedIds]),
        ]),
        droppedIds,
      );
    });
  }

  /**
   * Renames every clip to the id `identify` gives its content (after the
   * clip-id key changed, e.g. pairing with an encrypted desktop). Clips that
   * now share an id merge: the newest capture's metadata, pinned if any was.
   * The renames are recorded with the catalog (`pendingRenames`) for the
   * Quick Slots to follow.
   */
  rekey(
    identify: (item: Pick<ClipboardItem, "type" | "content">) => Promise<string>,
  ): Promise<{ mutation: HistoryMutation | null }> {
    return this.enqueue(async () => {
      await this.initialize();
      const snapshot = this.activeSnapshot();
      const renames: ClipRename[] = [];
      const byId = new Map<string, HistoryCatalogEntry>();
      const values: Record<string, unknown> = {};
      // Newest first: the survivor of a merge keeps the newest capture.
      const ordered = [...snapshot.entries].sort((a, b) => b.timestamp - a.timestamp);
      for (const entry of ordered) {
        const payload = await this.getPayload(entry.id);
        if (!payload) continue;
        const id = await identify({ type: entry.type, content: payload.content });
        if (id !== entry.id) renames.push({ from: entry.id, to: id });
        const survivor = byId.get(id);
        if (survivor) {
          survivor.isPinned = survivor.isPinned || entry.isPinned;
          survivor.language ??= entry.language;
          survivor.ocrText ??= entry.ocrText;
          survivor.snippetTag ??= entry.snippetTag;
          continue;
        }
        byId.set(id, { ...entry, id });
        if (id !== entry.id) {
          values[payloadKey(id)] = { ...payload, id };
          const thumbnail = await this.getThumbnail(entry.id);
          if (thumbnail) values[thumbnailKey(id)] = { ...thumbnail, id };
        }
      }
      if (renames.length === 0) return { mutation: null };
      if (Object.keys(values).length > 0) await this.storage.set(values);
      const entries = [...byId.values()];
      sortEntries(entries);
      const next = { ...snapshot, revision: snapshot.revision + 1, entries };
      await this.persistSnapshot(next, await this.withPendingRenames(renames));
      // Payloads and thumbnails under the old ids.
      await this.runBestEffortCleanup(() =>
        this.removeDerivedRecordsNotIn(new Set(entries.map(({ id }) => id))),
      );
      return { mutation: mutation(next.revision, "replace", entries.map(({ id }) => id)) };
    });
  }

  /** Renames not yet applied to Quick Slots (survivors first). */
  async pendingRenames(): Promise<ClipRename[]> {
    await this.initialize();
    return ((await this.storage.get(PENDING_RENAMES_KEY))[PENDING_RENAMES_KEY] as ClipRename[] | undefined) ?? [];
  }

  /** Called once the Quick Slots followed `applied`. */
  clearPendingRenames(applied: readonly ClipRename[]): Promise<void> {
    return this.enqueue(async () => {
      const done = new Set(applied.map(({ from, to }) => `${from}\n${to}`));
      const left = (await this.pendingRenames()).filter(({ from, to }) => !done.has(`${from}\n${to}`));
      if (left.length > 0) await this.storage.set({ [PENDING_RENAMES_KEY]: left });
      else await this.storage.remove(PENDING_RENAMES_KEY);
    });
  }

  /** The catalog and the local edits sync has not emitted yet, read together. */
  syncView(): Promise<{ snapshot: HistoryCatalogSnapshot; edits: SyncEdit[] }> {
    return this.enqueue(async () => {
      await this.initialize();
      return { snapshot: clone(this.activeSnapshot()), edits: await this.readSyncEdits() };
    });
  }

  /** Called once sync turned `handled` (from `syncView`) into operations; edits recorded since stay. */
  clearSyncEdits(handled: readonly SyncEdit[]): Promise<void> {
    return this.enqueue(async () => {
      const done = new Set(handled.map(({ id }) => id));
      const left = (await this.readSyncEdits()).filter(({ id }) => !done.has(id));
      if (left.length > 0) await this.storage.set({ [SYNC_EDITS_KEY]: left });
      else await this.storage.remove(SYNC_EDITS_KEY);
    });
  }

  /** Storage values adding `renames` to the pending list, written with the catalog. */
  private async withPendingRenames(renames: readonly ClipRename[]): Promise<Record<string, unknown>> {
    if (renames.length === 0) return {};
    return { [PENDING_RENAMES_KEY]: [...(await this.pendingRenames()), ...renames] };
  }

  /** Storage values recording a content replacement for the Quick Slots and for sync. */
  private async withReplacement(replacement: ClipRename): Promise<Record<string, unknown>> {
    return {
      ...(await this.withPendingRenames(replacement.from === replacement.to ? [] : [replacement])),
      ...(await this.withSyncEdit(replacement.from, replacement.to)),
    };
  }

  /** Storage value appending a sync edit, written with the catalog. */
  private async withSyncEdit(from: string | null, to: string): Promise<Record<string, unknown>> {
    const edit: SyncEdit = { id: defaultToken(), from, to };
    return { [SYNC_EDITS_KEY]: [...(await this.readSyncEdits()), edit] };
  }

  private async readSyncEdits(): Promise<SyncEdit[]> {
    return ((await this.storage.get(SYNC_EDITS_KEY))[SYNC_EDITS_KEY] as SyncEdit[] | undefined) ?? [];
  }

  async materializeAll(): Promise<ClipboardItem[]> {
    const snapshot = await this.getCatalogSnapshot();
    return (
      await Promise.all(
        snapshot.entries.map((entry) => this.materialize(entry)),
      )
    ).filter((item): item is ClipboardItem => Boolean(item));
  }

  async *streamTextPayloads(): AsyncIterable<HistorySearchPayload> {
    const snapshot = await this.getCatalogSnapshot();
    const entries = snapshot.entries.filter((entry) => entry.type !== "image");
    for (
      let offset = 0;
      offset < entries.length;
      offset += this.payloadBatchSize
    ) {
      const batch = entries.slice(offset, offset + this.payloadBatchSize);
      const keys = batch.map(({ id }) => payloadKey(id));
      const stored = await this.storage.get(keys);
      for (const entry of batch) {
        const payload = stored[payloadKey(entry.id)] as
          HistoryPayload | undefined;
        if (payload) yield { id: entry.id, text: payload.content };
      }
    }
  }

  async getDerivedIndex(engineVersion: string): Promise<unknown | null> {
    await this.initialize();
    const key = derivedKey(engineVersion);
    const stored = await this.storage.get(key);
    return clone(stored[key] ?? null);
  }

  async putDerivedIndex(engineVersion: string, value: unknown): Promise<void> {
    await this.initialize();
    await this.storage.set({ [derivedKey(engineVersion)]: value });
  }

  saveThumbnail(
    input: Omit<HistoryThumbnail, "mediaRevision">,
  ): Promise<HistoryThumbnail> {
    return this.enqueue(async () => {
      await this.initialize();
      const snapshot = this.activeSnapshot();
      const mediaRevision = snapshot.mediaRevision + 1;
      const thumbnail: HistoryThumbnail = { ...input, mediaRevision };
      const entries = snapshot.entries.map((entry) =>
        entry.id === input.id
          ? {
              ...entry,
              thumbnailState: "ready" as const,
              thumbnailRetryAt: undefined,
            }
          : entry,
      );
      const next = { ...snapshot, mediaRevision, entries };
      await this.storage.set({
        [thumbnailKey(input.id)]: thumbnail,
        [CATALOG_KEY]: next,
      });
      this.snapshot = next;
      return clone(thumbnail);
    });
  }

  setThumbnailState(
    id: string,
    state: HistoryThumbnailState,
    retryAt?: number,
  ): Promise<HistoryCatalogSnapshot> {
    return this.enqueue(async () => {
      await this.initialize();
      const snapshot = this.activeSnapshot();
      const next = {
        ...snapshot,
        mediaRevision: snapshot.mediaRevision + 1,
        entries: snapshot.entries.map((entry) =>
          entry.id === id
            ? { ...entry, thumbnailState: state, thumbnailRetryAt: retryAt }
            : entry,
        ),
      };
      await this.storage.set({ [CATALOG_KEY]: next });
      this.snapshot = next;
      return clone(next);
    });
  }

  private async load(): Promise<void> {
    const stored = await this.storage.get(CATALOG_KEY);
    const snapshot = stored[CATALOG_KEY] as HistoryCatalogSnapshot | undefined;
    if (
      snapshot?.schemaVersion === HISTORY_CATALOG_SCHEMA_VERSION &&
      Array.isArray(snapshot.entries)
    ) {
      this.snapshot = clone(snapshot);
    } else {
      this.snapshot = emptySnapshot();
      await this.storage.set({ [CATALOG_KEY]: this.snapshot });
    }
    await this.reconcile();
  }

  private async reconcile(): Promise<void> {
    const snapshot = this.activeSnapshot();
    const ids = new Set(snapshot.entries.map(({ id }) => id));
    const linkIds = new Set(
      snapshot.entries
        .filter(({ type }) => type === "link")
        .map(({ id }) => id),
    );
    const all = await this.storage.get(null);
    const remove: string[] = [];
    for (const [key, value] of Object.entries(all)) {
      if (
        (key.startsWith(PAYLOAD_PREFIX) || key.startsWith(THUMBNAIL_PREFIX)) &&
        !ids.has(key.slice(key.lastIndexOf(":") + 1))
      ) {
        remove.push(key);
      }
      if (key.startsWith(TOMBSTONE_PREFIX)) {
        const tombstone = parseUndoTombstone(
          value,
          key.slice(TOMBSTONE_PREFIX.length),
        );
        if (
          !tombstone ||
          tombstone.consumed ||
          tombstone.expiresAt < this.now()
        ) {
          remove.push(key);
        }
      }
    }
    const previewStore = normalizeSavedLinkPreviewStore(all, linkIds);
    remove.push(...previewStore.removeKeys);
    if (remove.length) {
      await this.runBestEffortCleanup(() => this.storage.remove(remove));
    }
    await this.runBestEffortCleanup(() => this.storage.set(previewStore.values));
  }

  private updateEntry(
    id: string,
    reason: "pin" | "update-language" | "update-ocr" | "update-snippet",
    update: (
      entry: HistoryCatalogEntry,
      entries: readonly HistoryCatalogEntry[],
    ) => HistoryCatalogEntry,
    applyRetention = false,
  ): Promise<HistoryMutation> {
    return this.enqueue(async () => {
      await this.initialize();
      const snapshot = this.activeSnapshot();
      if (!snapshot.entries.some((entry) => entry.id === id))
        throw new Error("Clipboard item no longer exists");
      let entries = snapshot.entries.map((entry) =>
        entry.id === id ? update(entry, snapshot.entries) : entry,
      );
      let droppedIds: string[] = [];
      if (applyRetention) {
        ({ entries, droppedIds } = await this.selectRetainedEntries(entries));
      } else {
        sortEntries(entries);
      }
      const next = { ...snapshot, revision: snapshot.revision + 1, entries };
      await this.persistSnapshot(next);
      await this.runBestEffortCleanup(() =>
        this.removePayloadRecords(droppedIds),
      );
      return withDropped(
        mutation(next.revision, reason, entries.some((entry) => entry.id === id) ? [id] : []),
        droppedIds,
      );
    });
  }

  private async materialize(
    entry: HistoryCatalogEntry,
  ): Promise<ClipboardItem | null> {
    const payload = await this.getPayload(entry.id);
    if (!payload) return null;
    return {
      id: entry.id,
      positionId: entry.positionId,
      timestamp: entry.timestamp,
      type: entry.type,
      content: payload.content,
      language: entry.language,
      isPinned: entry.isPinned,
      source: entry.source,
      customCategory: entry.customCategory,
      exclusiveCategory: entry.exclusiveCategory,
      sourceContext: entry.sourceContext
        ? { ...entry.sourceContext }
        : undefined,
      ocrText: entry.ocrText,
      files: payload.files ?? clone(entry.files),
      sourceApp: entry.sourceApp ? { ...entry.sourceApp } : undefined,
      snippetTag: entry.snippetTag,
      searchableText: (
        entry.type === "image" ? entry.ocrText ?? "" : payload.content
      ).toLocaleLowerCase(),
    };
  }

  private async persistSnapshot(
    snapshot: HistoryCatalogSnapshot,
    values: Record<string, unknown> = {},
  ): Promise<void> {
    await this.storage.set({ ...values, [CATALOG_KEY]: snapshot });
    this.snapshot = snapshot;
  }

  private activeSnapshot(): HistoryCatalogSnapshot {
    if (!this.snapshot)
      throw new Error("History repository is not initialized");
    return this.snapshot;
  }

  private async selectRetainedEntries(
    entries: readonly HistoryCatalogEntry[],
  ): Promise<{
    entries: HistoryCatalogEntry[];
    droppedIds: string[];
  }> {
    const sorted = [...entries];
    sortEntries(sorted);
    const retained = selectRetainedHistory(
      sorted,
      await this.loadRetentionSettings(),
      this.now(),
    );
    const retainedIds = new Set(retained.map(({ id }) => id));
    return {
      entries: retained,
      droppedIds: sorted
        .filter(({ id }) => !retainedIds.has(id))
        .map(({ id }) => id),
    };
  }

  private async removePayloadRecords(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.storage.remove(
      ids.flatMap((id) => [payloadKey(id), thumbnailKey(id)]),
    );
    await this.removeLinkPreviewRecords(ids);
  }

  private async removeLinkPreviewRecords(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    const stored = await this.storage.get(LINK_PREVIEW_INDEX_KEY);
    const entries = parseSavedLinkPreviewIndex(stored[LINK_PREVIEW_INDEX_KEY]);
    const removedIds = new Set(ids);
    const retained = entries.filter(({ id }) => !removedIds.has(id));
    await this.storage.remove(ids.map(linkPreviewKey));
    await this.storage.set({
      [LINK_PREVIEW_INDEX_KEY]: { entries: retained },
    });
  }

  private async clearLinkPreviewRecords(): Promise<void> {
    const all = await this.storage.get(null);
    const keys = Object.keys(all).filter(
      (key) => key.startsWith(LINK_PREVIEW_PREFIX) || key === LINK_PREVIEW_INDEX_KEY,
    );
    if (keys.length) await this.storage.remove(keys);
  }

  private async upsertLinkPreviewRecord(
    record: SavedLinkPreviewRecord,
  ): Promise<void> {
    const indexResult = await this.storage.get(LINK_PREVIEW_INDEX_KEY);
    const existingIndex = parseSavedLinkPreviewIndex(
      indexResult[LINK_PREVIEW_INDEX_KEY],
    );
    const storedRecords = await this.storage.get(
      existingIndex.map(({ id }) => linkPreviewKey(id)),
    );
    const records = existingIndex.flatMap(({ id }) => {
      const saved = parseSavedLinkPreviewRecord(
        storedRecords[linkPreviewKey(id)],
        id,
      );
      return saved ? [saved] : [];
    });
    const candidates = records.filter(({ id }) => id !== record.id);
    candidates.push(record);
    const bounded = boundSavedLinkPreviewRecords(candidates);
    if (!bounded.records.some(({ id }) => id === record.id)) return;
    await this.storage.set({
      [linkPreviewKey(record.id)]: record,
      [LINK_PREVIEW_INDEX_KEY]: { entries: bounded.entries },
    });
    if (bounded.evictedIds.length) {
      await this.storage.remove(bounded.evictedIds.map(linkPreviewKey));
    }
  }

  private async removeDerivedRecordsNotIn(keep: Set<string>): Promise<void> {
    const all = await this.storage.get(null);
    const remove = Object.keys(all).filter(
      (key) =>
        (key.startsWith(PAYLOAD_PREFIX) || key.startsWith(THUMBNAIL_PREFIX)) &&
        !keep.has(key.slice(key.lastIndexOf(":") + 1)),
    );
    const linkIds = new Set(
      this.activeSnapshot().entries
        .filter(({ id, type }) => type === "link" && keep.has(id))
        .map(({ id }) => id),
    );
    const previewStore = normalizeSavedLinkPreviewStore(all, linkIds);
    remove.push(...previewStore.removeKeys);
    if (remove.length) await this.storage.remove(remove);
    await this.storage.set(previewStore.values);
  }

  private async runBestEffortCleanup(
    cleanup: () => Promise<void>,
  ): Promise<void> {
    try {
      await cleanup();
    } catch {
      // The catalog publication is the commit point. Reconcile retries cleanup.
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

function mutation(
  revision: number,
  reason: HistoryMutation["reason"],
  ids: string[],
): HistoryMutation {
  return { revision, reason, ids };
}

function withDropped(result: HistoryMutation, droppedIds: readonly string[]): HistoryMutation {
  return droppedIds.length > 0 ? { ...result, retentionDroppedIds: [...droppedIds] } : result;
}

function linkPreviewKey(id: string): string {
  return `${LINK_PREVIEW_PREFIX}${id}`;
}

function parseSavedLinkPreviewRecord(
  value: unknown,
  expectedId: string,
): SavedLinkPreviewRecord | null {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  const candidate = value as Record<string, unknown>;
  const preview = sanitizeLinkPreview(candidate.preview);
  if (
    candidate.id !== expectedId ||
    typeof candidate.savedAt !== "number" ||
    !Number.isFinite(candidate.savedAt) ||
    !preview
  ) {
    return null;
  }
  return { id: expectedId, preview, savedAt: candidate.savedAt };
}

function parseSavedLinkPreviewIndex(value: unknown): SavedLinkPreviewIndexEntry[] {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return [];
  const entries = (value as Record<string, unknown>).entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry))
      return [];
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" ||
      candidate.id.length === 0 ||
      typeof candidate.savedAt !== "number" ||
      !Number.isFinite(candidate.savedAt) ||
      typeof candidate.size !== "number" ||
      !Number.isFinite(candidate.size) ||
      candidate.size < 0
    ) {
      return [];
    }
    return [{
      id: candidate.id,
      savedAt: candidate.savedAt,
      size: candidate.size,
    }];
  });
}

function boundSavedLinkPreviewRecords(
  records: readonly SavedLinkPreviewRecord[],
): {
  records: SavedLinkPreviewRecord[];
  entries: SavedLinkPreviewIndexEntry[];
  evictedIds: string[];
} {
  const retained = [...records].sort(
    (left, right) => left.savedAt - right.savedAt || left.id.localeCompare(right.id),
  );
  const entries = retained.map((record) => ({
    id: record.id,
    savedAt: record.savedAt,
    size: serializedByteLength(record),
  }));
  const evictedIds: string[] = [];
  while (
    entries.length > 0 &&
    entries.reduce((total, entry) => total + entry.size, 0) +
      serializedByteLength({ entries }) >
      LINK_PREVIEW_LIMITS.savedPreviewBytes
  ) {
    evictedIds.push(entries.shift()!.id);
    retained.shift();
  }
  return { records: retained, entries, evictedIds };
}

function normalizeSavedLinkPreviewStore(
  all: Record<string, unknown>,
  keepIds: ReadonlySet<string>,
): {
  values: Record<string, unknown>;
  removeKeys: string[];
} {
  const records: SavedLinkPreviewRecord[] = [];
  const removeKeys: string[] = [];
  for (const [key, value] of Object.entries(all)) {
    if (!key.startsWith(LINK_PREVIEW_PREFIX)) continue;
    const id = key.slice(LINK_PREVIEW_PREFIX.length);
    const record = keepIds.has(id) ? parseSavedLinkPreviewRecord(value, id) : null;
    if (record) records.push(record);
    else removeKeys.push(key);
  }
  const bounded = boundSavedLinkPreviewRecords(records);
  removeKeys.push(...bounded.evictedIds.map(linkPreviewKey));
  const values: Record<string, unknown> = {
    [LINK_PREVIEW_INDEX_KEY]: { entries: bounded.entries },
  };
  for (const record of bounded.records)
    values[linkPreviewKey(record.id)] = record;
  return { values, removeKeys };
}

function serializedByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

function parseUndoTombstone(
  value: unknown,
  expectedToken: string,
): UndoTombstone | null {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.consumed === true) return { consumed: true };
  if (candidate.consumed !== false && candidate.consumed !== undefined)
    return null;
  const replacement = candidate.replacement as Partial<ClipRename> | undefined;
  if (
    candidate.token !== expectedToken ||
    typeof candidate.expiresAt !== "number" ||
    !Number.isFinite(candidate.expiresAt) ||
    !Array.isArray(candidate.items) ||
    !candidate.items.every(isClipboardItem) ||
    !Array.isArray(candidate.thumbnails) ||
    !candidate.thumbnails.every(isHistoryThumbnail) ||
    (replacement !== undefined &&
      (replacement === null ||
        typeof replacement !== "object" ||
        typeof replacement.from !== "string" ||
        typeof replacement.to !== "string" ||
        !candidate.items.some(({ id }) => id === replacement.from)))
  ) {
    return null;
  }
  return {
    consumed: false,
    token: candidate.token,
    expiresAt: candidate.expiresAt,
    items: candidate.items,
    thumbnails: candidate.thumbnails,
    ...(replacement ? { replacement: { from: replacement.from!, to: replacement.to! } } : {}),
  };
}

function isClipboardItem(value: unknown): value is ClipboardItem {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const candidate = value as Partial<ClipboardItem>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.timestamp === "number" &&
    Number.isFinite(candidate.timestamp) &&
    isClipboardType(candidate.type) &&
    typeof candidate.content === "string" &&
    typeof candidate.isPinned === "boolean" &&
    (candidate.source === "extension" || candidate.source === "desktop") &&
    hasValidClipFeatureFields(value as Record<string, unknown>)
  );
}

function isHistoryThumbnail(value: unknown): value is HistoryThumbnail {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const candidate = value as Partial<HistoryThumbnail>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.dataUrl === "string" &&
    typeof candidate.width === "number" &&
    Number.isFinite(candidate.width) &&
    typeof candidate.height === "number" &&
    Number.isFinite(candidate.height) &&
    (candidate.format === "image/webp" || candidate.format === "image/png") &&
    typeof candidate.byteLength === "number" &&
    Number.isFinite(candidate.byteLength) &&
    typeof candidate.mediaRevision === "number" &&
    Number.isFinite(candidate.mediaRevision)
  );
}

function toPayload(item: ClipboardItem): HistoryPayload {
  return {
    id: item.id,
    type: item.type,
    content: item.content,
    ...(item.files ? { files: item.files } : {}),
  };
}

function payloadKey(id: string): string {
  return `${PAYLOAD_PREFIX}${id}`;
}

function thumbnailKey(id: string): string {
  return `${THUMBNAIL_PREFIX}${id}`;
}

function tombstoneKey(token: string): string {
  return `${TOMBSTONE_PREFIX}${token}`;
}

function derivedKey(engineVersion: string): string {
  return `${DERIVED_PREFIX}${encodeURIComponent(engineVersion)}`;
}

/** The query's order: pinned, newest, then the position an edit inherited, then id. */
function sortEntries(entries: HistoryCatalogEntry[]): void {
  entries.sort((left, right) => {
    const leftPosition = left.positionId ?? left.id;
    const rightPosition = right.positionId ?? right.id;
    return (
      Number(right.isPinned) - Number(left.isPinned) ||
      right.timestamp - left.timestamp ||
      (leftPosition < rightPosition ? -1 : leftPosition > rightPosition ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
    );
  });
}

function defaultToken(): string {
  return (
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  );
}

function clone<T>(value: T): T {
  return value == null ? value : structuredClone(value);
}
