import { readFile, readdir, rm, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { HistoryQueryService } from "../../src-bex/history-query-service";
import type { WindowsKeyStore } from "../crypto/windows-key-store";
import { ENCRYPTION_MIGRATION_FILE, ENCRYPTION_STAGE, migrationFiles, recoverEncryptionMigration } from "./encryption-migration";
import { passphraseIssue } from "../../src/shared/passphrase-policy";
import { withAdmissionLock } from "../sync/mailbox";
import { metadataText } from "../../src-bex/history-search-engine";
import { TRIGRAM_ENGINE_VERSION } from "../../src-bex/history-search-trigram";
import { clipIdFor, PLAIN_CLIP_ID_KEY } from "../../src/shared/clip-identity";
import {
  createDefaultUserSettings,
  hasValidClipFeatureFields,
  isClipboardType,
  isFileEntries,
  isHistoryPositionId,
  isOcrText,
  isSourceApp,
  normalizeSnippetTag,
} from "../../src/shared/data-contracts";
import {
  LATER_SHARED_SETTING_FIELDS,
  mergeSharedSettings,
  migratePersistedSharedDensity,
  normalizeSharedSettingsSyncPatch,
  splitUserSettings,
  type SharedSettings,
} from "../../src/shared/desktop-settings";
import { normalizeContent } from "../../src/shared/history-engine";
import {
  createHistoryCatalogEntry,
  HISTORY_CATALOG_SCHEMA_VERSION,
  HISTORY_UNDO_WINDOW_MS,
  type HistoryCatalogEntry,
  type HistoryCatalogSnapshot,
  type HistoryMutation,
  type HistoryPayload,
  type HistoryThumbnail,
} from "../../src/shared/history-repository";
import type { LinkPreview } from "../../src/shared/link-preview";
import type { HistoryPage, HistoryQuery } from "../../src/shared/history-query";
import {
  isQuickSlotItemId,
  isQuickSlotNumber,
  type QuickSlot,
} from "../../src/shared/quick-slots";
import {
  compareHybridLogicalClock,
  decodeBase64Url,
  parseSyncOperation,
  type CryptoProfileMetadata,
  type HybridLogicalClock,
  type RevisionVector,
  type SyncOperation,
  type SyncOperationKind,
} from "../../src/shared/sync-contracts";
import {
  effectiveReplacementLineage,
  isReplacementRegister,
  isSupersededByReplacement,
  materializeSnippetTags,
  parseClipReplaceBody,
  parseOcrSetBody,
  parseSnippetSetBody,
  replacementSuccessor,
  writeClipReplaceRegisters,
  writeContentOrigin,
  type ClipReplaceBody,
} from "../../src/shared/sync-merge";
import type { ClipboardItem } from "../../src/shared/types";
import {
  ProfileCryptoError,
  ProfileCryptoService,
  repositoryStorageSegment,
} from "../crypto/profile-crypto";
import { parseSavedLinkPreview } from "../link-preview/saved-link-preview";
import {
  ensureDurableDirectory,
  writeAtomicFile,
  writeAtomicJson,
} from "./atomic-file";
import { createFileLayout, safeSegment, type FileLayout } from "./file-layout";
import {
  quarantineManifest,
  quarantineTransactionJournals,
  recordRecovery,
} from "./recovery";
import {
  DESKTOP_REPOSITORY_ENVELOPE_SCHEMA_VERSION,
  DESKTOP_REPOSITORY_SCHEMA_VERSION,
  SnippetTagConflictError,
  type DesktopCommit,
  type DesktopHistoryCommand,
  type DesktopHistoryRepository,
  type DesktopHistoryRepositoryOptions,
  type DesktopRepositorySnapshot,
  type DesktopThumbnailGenerator,
  type GenerationCommitMarker,
  type LoadedGeneration,
  type PlainRepositoryEnvelope,
  type RepositoryManifest,
  type RepositoryRecordType,
  type StoredGenerationCatalog,
  type StoredSearchDocument,
  type StoredSearchIndex,
  type StoredUndoItem,
  type StoredUndoTombstone,
} from "./types";

interface RepositoryState {
  generation: string;
  profileId: string;
  revisionVector: RevisionVector;
  loaded: LoadedGeneration;
}

interface WorkingCommit {
  targetGeneration: string;
  catalog: StoredGenerationCatalog;
  sharedSettings: SharedSettings;
  quickSlots: QuickSlot[];
  searchIndex: StoredSearchIndex;
  revisionVector: RevisionVector;
  payloads: Map<string, HistoryPayload>;
  thumbnails: Map<string, HistoryThumbnail>;
  linkPreviews: Map<string, LinkPreview>;
  operations: SyncOperation[];
  mutation: HistoryMutation;
}

/** Mutable clip state of one commit under construction. */
interface StagingContext {
  targetGeneration: string;
  catalog: StoredGenerationCatalog;
  payloads: Map<string, HistoryPayload>;
  thumbnails: Map<string, HistoryThumbnail>;
  changedIds: Set<string>;
}

const RECORD_ID_CATALOG = "catalog";
const RECORD_ID_SHARED_SETTINGS = "shared-settings";
const RECORD_ID_QUICK_SLOTS = "quick-slots";
const DEFAULT_DESKTOP_THUMBNAIL_MAX_BYTES = 128 * 1024;
const OUTBOX_VALIDATION_BATCH_SIZE = 32;
const REPOSITORY_MANIFEST_FIELDS = [
  "schemaVersion",
  "profileId",
  "committedGeneration",
  "revisionVector",
  "cipherSuite",
  "kdf",
  "keyVersion",
  "wrappingSlots",
] as const;
const LEGACY_PLAIN_MANIFEST_FIELDS = [
  "schemaVersion",
  "profileId",
  "committedGeneration",
  "revisionVector",
] as const;

class DerivedRecordRecoveryError extends Error {
  constructor(record: string, cause: unknown) {
    super(`Cannot rebuild derived ${record}: ${errorMessage(cause)}`);
    this.name = "DerivedRecordRecoveryError";
  }
}

export class FileDesktopHistoryRepository implements DesktopHistoryRepository {
  readonly root: string;
  readonly layout: FileLayout;

  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly configuredProfileId?: string;
  private readonly configuredActorId: string;
  private readonly cryptoProfile?: ProfileCryptoService;
  private readonly deduplicateContent: boolean;
  private readonly thumbnailGenerator?: DesktopThumbnailGenerator;
  private readonly failPoint?: DesktopHistoryRepositoryOptions["failPoint"];
  private readonly onFailPoint?: DesktopHistoryRepositoryOptions["onFailPoint"];
  private failPointConsumed = false;
  private state: RepositoryState | null = null;
  private opening: Promise<void> | null = null;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private readonly queryService: HistoryQueryService;
  constructor(options: DesktopHistoryRepositoryOptions) {
    if (!options.root?.trim()) throw new Error("Repository root is required");
    this.root = options.root;
    this.layout = createFileLayout(options.root);
    this.now = options.now || Date.now;
    this.createId = options.createId || randomUUID;
    this.cryptoProfile = options.cryptoProfile;
    this.configuredProfileId = (() => {
      const profileId = parseOpaqueIdentifier(options.profileId);
      if (options.profileId !== undefined && !profileId)
        throw new Error("Repository profile id is required when provided");
      return profileId;
    })();
    const actorId = parseOpaqueIdentifier(options.actorId);
    if (!actorId) throw new Error("Repository actor id is required");
    this.configuredActorId = actorId;
    this.deduplicateContent = options.deduplicateContent === true;
    this.thumbnailGenerator = options.thumbnailGenerator;
    if (
      this.thumbnailGenerator &&
      (!isPositiveInteger(this.thumbnailGenerator.maxWidth) ||
        !isPositiveInteger(this.thumbnailGenerator.maxHeight) ||
        (this.thumbnailGenerator.maxBytes !== undefined &&
          !isPositiveInteger(this.thumbnailGenerator.maxBytes)))
    ) {
      throw new Error("Thumbnail generator bounds must be positive integers");
    }
    this.failPoint = options.failPoint;
    this.onFailPoint = options.onFailPoint;
    this.queryService = new HistoryQueryService(this);
  }

  async open(): Promise<DesktopRepositorySnapshot> {
    if (!this.state || this.opening) {
      this.opening ||= this.initialize()
        .then(() => this.recordPendingDensityReset())
        .then(() => this.pruneLinkPreviewObjects().catch(() => undefined))
        .finally(() => {
          this.opening = null;
        });
      try {
        await this.opening;
      } catch (error) {
        this.queryService.invalidate();
        this.state = null;
        throw error;
      }
    }
    return this.snapshot();
  }

  async close(): Promise<void> {
    await this.mutationQueue.catch(() => undefined);
    await this.opening?.catch(() => undefined);
    this.queryService.invalidate();
    this.state = null;
    this.opening = null;
  }

  async query(query: HistoryQuery): Promise<HistoryPage> {
    await this.open();
    return this.queryService.query(query);
  }

  async getCatalogSnapshot(): Promise<HistoryCatalogSnapshot> {
    await this.open();
    return clone(this.activeState().loaded.catalog.snapshot);
  }

  async getPayload(id: string): Promise<HistoryPayload | null> {
    await this.open();
    const state = this.activeState();
    const revision = getOwn(state.loaded.catalog.payloadRevisions, id);
    if (!revision) return null;
    return this.readPayload(state.profileId, id, revision);
  }

  async getThumbnail(id: string): Promise<HistoryThumbnail | null> {
    await this.open();
    const state = this.activeState();
    const revision = getOwn(state.loaded.catalog.thumbnailRevisions, id);
    if (!revision) return null;
    return this.readThumbnail(state.profileId, id, revision);
  }
  async getLinkPreview(id: string): Promise<LinkPreview | null> {
    await this.open();
    const state = this.activeState();
    const revision = getOwn(state.loaded.catalog.linkPreviewRevisions, id);
    if (!revision) return null;
    const entry = state.loaded.catalog.snapshot.entries.find(
      (candidate) => candidate.id === id,
    );
    if (!entry || entry.type !== "link") return null;
    const payloadRevision = getOwn(state.loaded.catalog.payloadRevisions, id);
    const payload = payloadRevision
      ? await this.readPayload(state.profileId, id, payloadRevision)
      : null;
    if (!payload || payload.type !== "link") return null;
    return this.readLinkPreview(state.profileId, id, revision, payload.content);
  }

  saveLinkPreview(id: string, preview: LinkPreview): Promise<boolean> {
    return this.enqueue(async () => {
      if (!isNonEmptyString(id) || id.length > 512) return false;
      await this.open();
      const state = this.activeState();
      const entry = state.loaded.catalog.snapshot.entries.find(
        (candidate) => candidate.id === id,
      );
      if (!entry || entry.type !== "link") return false;
      const payloadRevision = getOwn(state.loaded.catalog.payloadRevisions, id);
      const payload = payloadRevision
        ? await this.readPayload(state.profileId, id, payloadRevision)
        : null;
      if (!payload || payload.type !== "link") return false;
      const parsed = parseSavedLinkPreview(preview, payload.content);
      if (!parsed) return false;

      const currentRevision = getOwn(
        state.loaded.catalog.linkPreviewRevisions,
        id,
      );
      if (currentRevision) {
        const current = await this.readLinkPreview(
          state.profileId,
          id,
          currentRevision,
          payload.content,
        );
        if (current && isDeepStrictEqual(current, parsed)) return true;
      }

      const targetGeneration = await this.nextGenerationId();
      const catalog = clone(state.loaded.catalog);
      catalog.generation = targetGeneration;
      catalog.previousGeneration = state.generation;
      setOwn(catalog.linkPreviewRevisions, id, targetGeneration);
      await this.persistCommit({
        targetGeneration,
        catalog,
        sharedSettings: clone(state.loaded.sharedSettings),
        quickSlots: clone(state.loaded.quickSlots),
        searchIndex: clone(state.loaded.searchIndex),
        revisionVector: clone(state.revisionVector),
        payloads: new Map(),
        thumbnails: new Map(),
        linkPreviews: new Map([[id, parsed]]),
        operations: [],
        mutation: {
          revision: catalog.snapshot.revision,
          reason: "settings-change",
          ids: [],
        },
      });
      return true;
    });
  }


  /** Read-only view of the repository-owned shared settings (runtime adapter seam). */
  async getSharedSettings(): Promise<SharedSettings> {
    await this.open();
    return clone(this.activeState().loaded.sharedSettings);
  }

  /** Read-only view of the repository-owned Quick Slot assignments (runtime adapter seam). */
  async getQuickSlots(): Promise<QuickSlot[]> {
    await this.open();
    return clone(this.activeState().loaded.quickSlots);
  }

  async *streamTextPayloads(): AsyncIterable<{ id: string; text: string }> {
    const snapshot = await this.getCatalogSnapshot();
    for (const entry of snapshot.entries) {
      if (entry.type === "image") continue;
      const payload = await this.getPayload(entry.id);
      if (payload) yield { id: entry.id, text: payload.content };
    }
  }

  async getDerivedIndex(engineVersion: string): Promise<unknown | null> {
    await this.open();
    if (engineVersion !== TRIGRAM_ENGINE_VERSION) return null;
    return clone(this.activeState().loaded.searchIndex);
  }

  async putDerivedIndex(engineVersion: string, value: unknown): Promise<void> {
    await this.open();
    if (engineVersion !== TRIGRAM_ENGINE_VERSION) return;
    const state = this.activeState();
    const index = parseSearchIndex(value, state.loaded.catalog.snapshot, false);
    if (!index) throw new Error("Invalid derived search index");
    await this.writeSearchIndex(state.profileId, state.generation, index);
    state.loaded.searchIndex = index;
  }

  transact(commands: readonly DesktopHistoryCommand[]): Promise<DesktopCommit> {
    return this.enqueue(async () => {
      await this.open();
      if (commands.length === 0) return this.noopCommit("replace");
      const state = this.activeState();
      const targetGeneration = await this.nextGenerationId();
      const working = await this.buildLocalCommit(
        state,
        targetGeneration,
        commands,
      );
      return working
        ? this.persistCommit(working)
        : this.noopCommit("replace-content");
    });
  }

  setOcrText(id: string, text: string): Promise<DesktopCommit> {
    return this.transact([{ type: "set-ocr-text", id, text }]);
  }

  replaceItemContent(id: string, newContent: string): Promise<DesktopCommit> {
    return this.transact([{ type: "replace-content", id, content: newContent }]);
  }

  setSnippetTag(id: string, tag: string | null): Promise<DesktopCommit> {
    return this.transact([{ type: "set-snippet-tag", id, tag }]);
  }

  async getItemBySnippetTag(tag: string): Promise<ClipboardItem | null> {
    await this.open();
    const normalized = normalizeSnippetTag(tag);
    if (!normalized) return null;
    const state = this.activeState();
    const entry = state.loaded.catalog.snapshot.entries.find(
      ({ snippetTag }) => snippetTag === normalized,
    );
    const revision =
      entry && getOwn(state.loaded.catalog.payloadRevisions, entry.id);
    const payload =
      entry && revision
        ? await this.readPayload(state.profileId, entry.id, revision)
        : null;
    return entry && payload ? materialize(entry, payload) : null;
  }

  /** Content-derived id of an edit, keyed like captures (Sync Conflict Rule 3). */
  private async contentIdFor(
    type: ClipboardItem["type"],
    content: string,
  ): Promise<string> {
    const crypto =
      this.cryptoProfile?.mode === "encrypted" ? this.cryptoProfile : null;
    const key = crypto ? await crypto.clipIdKey() : PLAIN_CLIP_ID_KEY;
    try {
      return await clipIdFor(key, type, content);
    } finally {
      if (crypto) key.fill(0);
    }
  }

  /** Writes a clip's payload and available image/file thumbnail into the working commit. */
  private async stageItem(
    context: StagingContext,
    item: ClipboardItem,
  ): Promise<void> {
    const { catalog, targetGeneration } = context;
    catalog.snapshot.entries = catalog.snapshot.entries.filter(
      ({ id }) => id !== item.id,
    );
    const payload = toPayload(item);
    context.payloads.set(item.id, payload);
    setOwn(catalog.payloadRevisions, item.id, targetGeneration);
    let thumbnailState: HistoryCatalogEntry["thumbnailState"] | undefined;
    const thumbnail = item.type === "image"
      ? await this.createThumbnail(payload, catalog.snapshot.mediaRevision + 1)
      : item.type === "file" && item.files?.some(file => file.preview?.kind === "image")
        ? await this.createThumbnail(payload, catalog.snapshot.mediaRevision + 1).catch(() => null)
        : null;
    if (thumbnail) {
      catalog.snapshot.mediaRevision += 1;
      context.thumbnails.set(item.id, thumbnail);
      setOwn(catalog.thumbnailRevisions, item.id, targetGeneration);
      setOwn(
        catalog.thumbnailMediaRevisions,
        item.id,
        catalog.snapshot.mediaRevision,
      );
      thumbnailState = "ready";
    } else {
      context.thumbnails.delete(item.id);
      deleteOwn(catalog.thumbnailRevisions, item.id);
      deleteOwn(catalog.thumbnailMediaRevisions, item.id);
    }
    catalog.snapshot.entries.push(
      createHistoryCatalogEntry(item, { thumbnailState }),
    );
    context.changedIds.add(item.id);
  }

  /**
   * The shared clip-replace merge (src/shared/sync-merge.ts): content
   * applies like an upsert and liveness derives from the lineage registers,
   * so concurrent edits, chains, late upserts and Undo converge in any
   * delivery order. Returns the committed item when its content applied.
   */
  private async applyReplacement(
    context: StagingContext,
    clock: HybridLogicalClock,
    body: ClipReplaceBody,
  ): Promise<ClipboardItem | null> {
    const { catalog } = context;
    const { item } = body;
    const registers = {
      clocks: catalog.fieldClocks,
      values: catalog.fieldValues,
    };
    writeClipReplaceRegisters(registers, body, clock);
    const contentKey = contentClockKey(item.id);
    const deleteKey = deleteClockKey(item.id);
    const contentApplies =
      isNewer(clock, getOwn(catalog.fieldClocks, contentKey)) &&
      isNewer(clock, getOwn(catalog.fieldClocks, deleteKey));
    const committed = contentApplies
      ? applyItemFieldRegisters(catalog, item, clock)
      : null;
    if (committed) {
      setOwn(catalog.fieldClocks, contentKey, clone(clock));
      writeContentOrigin(registers, item.id, clock, body.lineage);
      if (!isSupersededByReplacement(registers, item.id)) {
        deleteOwn(catalog.linkPreviewRevisions, item.id);
        await this.stageItem(context, committed);
      }
    }
    // Liveness only moves toward "superseded" unless an operation carrying
    // the item itself arrives, so no dropped content is ever needed again.
    for (const { id } of [...catalog.snapshot.entries]) {
      if (isSupersededByReplacement(registers, id)) dropEntry(context, id);
    }
    return committed;
  }

  /**
   * Emits and applies a local edit of `fromId` into `item`. Quick Slots
   * follow through `replacementSuccessor`; a clip without a content clock
   * has no lineage to extend, so it becomes a plain upsert plus a delete.
   */
  private async replaceLocally(
    context: StagingContext,
    fromId: string,
    item: ClipboardItem,
    quickSlots: readonly QuickSlot[],
    operations: SyncOperation[],
    revisionVector: RevisionVector,
  ): Promise<void> {
    const { catalog } = context;
    const registers = {
      clocks: catalog.fieldClocks,
      values: catalog.fieldValues,
    };
    const lineage = effectiveReplacementLineage(registers, fromId);
    if (lineage) {
      const body: ClipReplaceBody = { fromId, lineage, item };
      const operation = this.createLocalOperation(
        "clip-replace",
        item.id,
        body,
        revisionVector,
      );
      const committed = await this.applyReplacement(
        context,
        operation.clock,
        body,
      );
      operation.encryptedBody = {
        mode: "none",
        body: { ...body, item: clone(committed ?? item) },
      };
      operations.push(operation);
      return;
    }
    const upsert = this.createLocalOperation(
      "clip-upsert",
      item.id,
      { item },
      revisionVector,
    );
    const committed = applyItemFieldRegisters(catalog, item, upsert.clock);
    upsert.encryptedBody = { mode: "none", body: { item: clone(committed) } };
    operations.push(upsert);
    setOwn(catalog.fieldClocks, contentClockKey(item.id), upsert.clock);
    writeContentOrigin(registers, item.id, upsert.clock, null);
    deleteOwn(catalog.linkPreviewRevisions, item.id);
    await this.stageItem(context, committed);
    if (fromId === item.id) return;
    const removal = this.createLocalOperation(
      "clip-delete",
      fromId,
      { deleted: true },
      revisionVector,
    );
    operations.push(removal);
    setOwn(catalog.fieldClocks, deleteClockKey(fromId), removal.clock);
    dropEntry(context, fromId);
    for (const { slot } of quickSlots.filter(({ itemId }) => itemId === fromId)) {
      const assignment = this.createLocalOperation(
        "slot-assign",
        String(slot),
        { slot, itemId: item.id },
        revisionVector,
      );
      operations.push(assignment);
      setFieldRegister(catalog, pinClockKey(item.id), assignment.clock, true);
      setFieldRegister(catalog, slotClockKey(slot), assignment.clock, item.id);
    }
  }

  applyOperations(
    operations: readonly SyncOperation[],
  ): Promise<DesktopCommit> {
    return this.enqueue(async () => {
      await this.open();
      const state = this.activeState();
      const seen = new Set(state.loaded.catalog.appliedOperationIds);
      const operationByActorClock = new Map(
        state.loaded.catalog.operationLog.map((operation) => [
          JSON.stringify([
            operation.actorId,
            operation.clock.wallTime,
            operation.clock.counter,
          ]),
          operation.operationId,
        ]),
      );
      const accepted: SyncOperation[] = [];
      for (const value of operations) {
        const operation = parseSyncOperation(value);
        if (!operation) throw new Error("Invalid sync operation");
        const actorClock = JSON.stringify([
          operation.actorId,
          operation.clock.wallTime,
          operation.clock.counter,
        ]);
        const operationAtClock = operationByActorClock.get(actorClock);
        if (
          operationAtClock !== undefined &&
          operationAtClock !== operation.operationId
        ) {
          throw new Error("Conflicting operation reuses an actor clock");
        }
        if (seen.has(operation.operationId)) continue;
        seen.add(operation.operationId);
        operationByActorClock.set(actorClock, operation.operationId);
        accepted.push(operation);
      }
      if (accepted.length === 0) return this.noopCommit("native-sync");

      accepted.sort((left, right) =>
        compareHybridLogicalClock(left.clock, right.clock),
      );
      const targetGeneration = await this.nextGenerationId();
      const working = await this.buildRemoteCommit(
        state,
        targetGeneration,
        accepted,
      );
      return this.persistCommit(working);
    });
  }

  enableEncryption(passphrase: string, recoveryKey: string, keyStore: WindowsKeyStore): Promise<void> {
    return this.enqueue(() => withAdmissionLock(this.layout.mailbox, async () => {
      await recoverEncryptionMigration(this.root);
      await this.open();
      const profile = this.cryptoProfile;
      if (!profile || profile.mode !== "plain") throw new ProfileCryptoError("ALREADY_ENCRYPTED");
      const state = this.activeState();
      const targetGeneration = await this.nextGenerationId();
      const stageRoot = join(this.root, ENCRYPTION_STAGE);
      await rm(stageRoot, { recursive: true, force: true });
      const encrypted = new ProfileCryptoService({ keyStore });
      await encrypted.createEncryptedProfile({ profileId: state.profileId, passphrase, recoveryKey });
      const staged = new FileDesktopHistoryRepository({ root: stageRoot, actorId: this.configuredActorId, profileId: state.profileId, cryptoProfile: encrypted });
      try {
        await staged.ensureLayout();
        const originalFiles = (await migrationFiles(this.root)).filter(file => file !== "manifest.json" && file !== "CURRENT" && file !== "mailbox/.admission.lock");
        const catalog = clone(state.loaded.catalog);
        catalog.generation = targetGeneration;
        catalog.previousGeneration = null;
        // Preserve every object revision, including references retained by Undo.
        for (const file of originalFiles.filter(file => file.startsWith("objects/"))) {
          const envelope = JSON.parse(await readFile(join(this.root, file), "utf8")) as PlainRepositoryEnvelope<unknown>;
          const { recordType, recordId, objectRevision } = envelope.authentication;
          const decoded = await profile.decode(await readFile(join(this.root, file)), { profileId: state.profileId, recordType, recordId, objectRevision });
          if (recordType === "clip") await staged.writePayload(state.profileId, recordId, objectRevision, decoded.body as HistoryPayload);
          else if (recordType === "thumbnail") await staged.writeThumbnail(state.profileId, recordId, objectRevision, decoded.body as HistoryThumbnail);
          else if (recordType === "link-preview") await staged.writeLinkPreview(state.profileId, recordId, objectRevision, decoded.body as LinkPreview);
          else throw new Error("Unexpected repository object during encryption");
        }
        const operations = await Promise.all(state.loaded.catalog.operationLog.map(reference => this.readOperation(reference)));
        const operationStorage = new Map<string, string>();
        for (const operation of operations) {
          const storageId = staged.createMailboxStorageId();
          operationStorage.set(operation.operationId, storageId);
          const reference = catalog.operationLog.find(value => value.operationId === operation.operationId);
          if (reference) reference.storageId = storageId;
          const sealed = await sealMigrationOperation(encrypted, operation);
          await staged.persistOperation(sealed, storageId);
        }
        for (const namespace of ["incoming", "outgoing", "ack", "dead-letter"] as const) {
          const mailboxRoot = join(this.layout.mailbox, namespace);
          for (const file of await migrationFiles(mailboxRoot)) {
            const bytes = await readFile(join(mailboxRoot, file));
            let value: unknown;
            try {
              value = parseJsonBytes(bytes);
            } catch (error) {
              if (namespace !== "dead-letter") throw error;
              value = { rawBytes: bytes.toString("base64") };
            }
            const operation = parseSyncOperation(value);
            if (namespace !== "ack") {
              if (!operation) {
                const storageId = staged.createMailboxStorageId();
                await writeAtomicFile(staged.layout.mailboxRecord(namespace, storageId), await encrypted.encodeMailbox("mailbox-operation", storageId, value));
                continue;
              }
              if (namespace === "outgoing" && operationStorage.has(operation.operationId)) continue;
              await staged.persistMailboxOperation(await sealMigrationOperation(encrypted, operation), namespace);
            } else {
              const acknowledgement = asRecord(value);
              if (!acknowledgement || typeof acknowledgement.actorId !== "string" || !isRevisionVector(acknowledgement.revisionVector)) throw new Error("Invalid mailbox acknowledgement during encryption");
              await staged.persistMailboxAcknowledgement(acknowledgement.actorId, acknowledgement.revisionVector);
            }
          }
        }
        await staged.writeGenerationRecords({ profileId: state.profileId, generation: targetGeneration, catalog, sharedSettings: state.loaded.sharedSettings, quickSlots: state.loaded.quickSlots, searchIndex: state.loaded.searchIndex, revisionVector: state.revisionVector });
        const encryptedFiles = (await migrationFiles(stageRoot)).filter(file => file !== "manifest.json" && file !== "CURRENT");
        const existingFiles = new Set(originalFiles);
        if (encryptedFiles.some(file => existingFiles.has(file))) throw new Error("Encryption storage path collision");
        await writeAtomicJson(join(this.root, ENCRYPTION_MIGRATION_FILE), { targetGeneration, originalFiles, encryptedFiles });
        this.injectCrash("encryption-after-stage");
        for (const file of encryptedFiles) await writeAtomicFile(join(this.root, file), await readFile(join(stageRoot, file)));
        this.injectCrash("encryption-before-manifest");
        await writeAtomicJson(this.layout.manifest, createManifest(state.profileId, targetGeneration, state.revisionVector, encrypted));
        profile.installEncryption(encrypted);
        this.state = { ...state, generation: targetGeneration, loaded: { ...state.loaded, catalog } };
        this.queryService.invalidate();
        this.injectCrash("encryption-after-manifest");
        await recoverEncryptionMigration(this.root);
        this.injectCrash("encryption-after-cleanup");
      } finally {
        encrypted.lock();
      }
    }));
  }

  resetPassphrase(recoveryKey: string, replacementPassphrase: string): Promise<void> {
    return this.enqueue(async () => {
      const profile = this.cryptoProfile;
      if (!profile || profile.mode !== "encrypted") throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
      this.injectCrash("rotation-before-wrap");
      const candidate = await profile.preparePassphraseReset(recoveryKey, replacementPassphrase);
      await this.open();
      const state = this.activeState();
      this.injectCrash("rotation-manifest");
      await writeAtomicJson(this.layout.manifest, createManifest(state.profileId, state.generation, state.revisionVector, candidate));
      this.injectCrash("rotation-after-manifest");
      profile.installRotatedMetadata(candidate);
    });
  }

  rotatePassphrase(
    currentPassphrase: string,
    replacementPassphrase: string,
  ): Promise<void> {
    return this.enqueue(async () => {
      if (passphraseIssue(replacementPassphrase)) throw new ProfileCryptoError("PASSPHRASE_INVALID");
      const profile = this.cryptoProfile;
      if (!profile || profile.mode !== "encrypted") {
        throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
      }
      if (profile.locked) {
        const unlock = await profile.unlockWithPassphrase(currentPassphrase);
        if (!unlock.success) throw new ProfileCryptoError(unlock.error);
      }
      await this.open();
      const state = this.activeState();
      this.injectCrash("rotation-before-wrap");
      const candidate = await profile.preparePassphraseRotation(
        currentPassphrase,
        replacementPassphrase,
      );
      this.injectCrash("rotation-manifest");
      await writeAtomicJson(
        this.layout.manifest,
        createManifest(
          state.profileId,
          state.generation,
          state.revisionVector,
          candidate,
        ),
      );
      this.injectCrash("rotation-after-manifest");
      profile.installRotatedMetadata(candidate);
    });
  }
  async persistMailboxOperation(
    operation: SyncOperation,
    namespace: "incoming" | "outgoing" | "dead-letter" = "outgoing",
  ): Promise<string> {
    return this.enqueue(async () => {
    const parsed = parseSyncOperation(operation);
    if (!parsed) throw new Error("Invalid sync operation");
    await this.ensureLayout();
    await this.assertMailboxRepositoryCompatibility();
    const storageId = this.createMailboxStorageId();
    const destination = this.layout.mailboxRecord(namespace, storageId);
    if (this.cryptoProfile?.mode === "encrypted") {
      this.assertCryptoProfile(this.cryptoProfile.profileId);
      await writeAtomicFile(
        destination,
        await this.cryptoProfile.encodeMailbox(
          "mailbox-operation",
          storageId,
          parsed,
        ),
      );
    } else {
      await writeAtomicJson(destination, parsed);
    }
    return storageId;
    });
  }

  async persistMailboxAcknowledgement(
    actorId: string,
    revisionVector: RevisionVector,
  ): Promise<string> {
    return this.enqueue(async () => {
    if (!isNonEmptyString(actorId) || !isRevisionVector(revisionVector)) {
      throw new Error("Invalid mailbox acknowledgement");
    }
    await this.ensureLayout();
    await this.assertMailboxRepositoryCompatibility();
    const storageId = this.createMailboxStorageId();
    const destination = this.layout.mailboxRecord("ack", storageId);
    const body = { actorId, revisionVector: clone(revisionVector) };
    if (this.cryptoProfile?.mode === "encrypted") {
      this.assertCryptoProfile(this.cryptoProfile.profileId);
      await writeAtomicFile(
        destination,
        await this.cryptoProfile.encodeMailbox("mailbox-ack", storageId, body),
      );
    } else {
      await writeAtomicJson(destination, body);
    }
    return storageId;
    });
  }

  /**
   * Operations after `after`, in clock order. `limit` bounds the page before
   * any operation body is read, so a paged pull never loads the whole log.
   */
  async exportOperations(after: RevisionVector, limit?: number): Promise<SyncOperation[]> {
    await this.open();
    const references = this.activeState()
      .loaded.catalog.operationLog.filter(({ clock }) => isClockAfterVector(clock, after))
      .sort((left, right) => compareHybridLogicalClock(left.clock, right.clock));
    const page = limit === undefined ? references : references.slice(0, Math.max(0, limit));
    return Promise.all(page.map((reference) => this.readOperation(reference)));
  }
  private async encodeRecord<T>(
    profileId: string,
    recordType: RepositoryRecordType,
    recordId: string,
    objectRevision: string,
    body: T,
  ): Promise<Uint8Array> {
    this.assertConfiguredProfile(profileId);
    if (this.cryptoProfile) {
      return this.cryptoProfile.encode({
        recordType,
        recordId,
        objectRevision,
        body,
      });
    }
    return encodeJson(
      createEnvelope(profileId, recordType, recordId, objectRevision, body),
    );
  }

  private async decodeRecord<T>(
    bytes: Uint8Array,
    profileId: string,
    recordType: RepositoryRecordType,
    recordId: string,
    objectRevision: string,
  ): Promise<T> {
    this.assertConfiguredProfile(profileId);
    if (this.cryptoProfile) {
      const decoded = await this.cryptoProfile.decode<T>(bytes, {
        profileId,
        recordType,
        recordId,
        objectRevision,
        ...(this.cryptoProfile.mode === "encrypted"
          ? { keyVersion: this.cryptoProfile.keyVersion }
          : {}),
      });
      return decoded.body;
    }
    return parseEnvelope(
      parseJsonBytes(bytes),
      profileId,
      recordType,
      recordId,
      objectRevision,
    ).body as T;
  }

  private async decodeOperationBody(
    operation: SyncOperation,
  ): Promise<unknown> {
    if (this.cryptoProfile?.mode === "encrypted") {
      return this.cryptoProfile.decryptSyncBody(operation);
    }
    if (operation.encryptedBody.mode !== "none") {
      throw new Error("Encrypted sync operation requires an encrypted profile");
    }
    return operation.encryptedBody.body;
  }

  private assertCryptoProfile(profileId: string): void {
    const metadata = this.cryptoProfile?.metadata;
    if (metadata && metadata.profileId !== profileId) {
      throw new ProfileCryptoError(
        "PROFILE_MISMATCH",
        "Configured crypto profile does not match repository profile",
      );
    }
  }

  private assertManifestCryptoProfile(manifest: RepositoryManifest): void {
    const profile = this.cryptoProfile;
    if (!profile) {
      if (manifest.cipherSuite !== "none") {
        throw new ProfileCryptoError(
          "UNSUPPORTED_CRYPTO_MODE",
          "Encrypted repository requires a configured crypto profile",
        );
      }
      return;
    }
    const metadata = profile.metadata;
    if (!metadata || metadata.profileId !== manifest.profileId) {
      throw new ProfileCryptoError(
        "PROFILE_MISMATCH",
        "Configured crypto profile metadata does not match the repository manifest",
      );
    }
    const expectedCipherSuite =
      metadata.mode === "encrypted" ? "aes-256-gcm" : "none";
    if (manifest.cipherSuite !== expectedCipherSuite) {
      throw new ProfileCryptoError(
        "UNSUPPORTED_CRYPTO_MODE",
        "Repository crypto mode does not match the configured profile",
      );
    }
    if (metadata.mode === "plain") return;
    if (
      manifest.keyVersion !== metadata.keyVersion ||
      !isDeepStrictEqual(manifest.kdf, metadata.kdf) ||
      !isDeepStrictEqual(manifest.wrappingSlots, metadata.wrappingSlots) ||
      !isDeepStrictEqual(manifest.mailboxKey, metadata.mailboxKey)
    ) {
      throw new ProfileCryptoError(
        "PROFILE_MISMATCH",
        "Configured crypto profile metadata does not match the repository manifest",
      );
    }
  }

  private createMailboxStorageId(): string {
    return randomUUID();
  }

  private async assertMailboxRepositoryCompatibility(): Promise<void> {
    const manifestValue = await readOptionalJson(this.layout.manifest);
    if (manifestValue === null) return;
    const manifest = parseManifest(manifestValue);
    if (!manifest) throw new Error("Invalid repository manifest");
    this.assertConfiguredProfile(manifest.profileId);
    this.assertManifestCryptoProfile(manifest);
    const expectedCipherSuite =
      this.cryptoProfile?.mode === "encrypted" ? "aes-256-gcm" : "none";
    if (manifest.cipherSuite !== expectedCipherSuite) {
      throw new ProfileCryptoError(
        "UNSUPPORTED_CRYPTO_MODE",
        "Mailbox storage mode does not match the repository",
      );
    }
  }

  private async initialize(): Promise<void> {
    await recoverEncryptionMigration(this.root);
    await this.ensureLayout();
    const [currentText, manifestValue, generationNames, journals] =
      await Promise.all([
        readOptionalText(this.layout.current),
        readOptionalJson(this.layout.manifest),
        listDirectories(this.layout.generations).then((names) =>
          names.filter(isCanonicalGenerationDirectory),
        ),
        listFiles(this.layout.transactions),
      ]);
    const current = currentText?.trim() || null;
    const hasEvidence = Boolean(
      currentText || manifestValue || generationNames.length,
    );

    if (!hasEvidence) {
      await this.initializeEmptyRepository();
      return;
    }

    const manifest = parseManifest(manifestValue);
    if (manifest) this.assertManifestCryptoProfile(manifest);
    let currentError: unknown = null;
    if (current && isGenerationId(current)) {
      try {
        const profileId = await this.resolveProfileId(current);
        this.assertConfiguredProfile(profileId);
        const loaded = await this.loadGeneration(current, profileId);
        const revisionVector = revisionVectorFromOperations(
          loaded.catalog.operationLog,
        );
        const candidate: RepositoryState = {
          generation: current,
          profileId,
          revisionVector,
          loaded,
        };
        this.state = candidate;

        const manifestMatches =
          manifest?.profileId === profileId &&
          manifest.committedGeneration === current &&
          isDeepStrictEqual(manifest.revisionVector, revisionVector);
        if (!manifestMatches || journals.length > 0) {
          await this.recordAndRepairRecovery(
            !manifestMatches
              ? "manifest-current-mismatch"
              : "interrupted-transaction",
            current,
            current,
            currentError,
          );
        }
        return;
      } catch (error) {
        if (
          error instanceof ProfileCryptoError ||
          error instanceof DerivedRecordRecoveryError ||
          isOperationalFileSystemError(error)
        ) {
          throw error;
        }
        currentError = error;
      }
    } else {
      currentError = new Error(
        "CURRENT does not contain a valid generation id",
      );
    }

    {
      if (
        await this.recoverInterruptedBootstrap(
          current,
          manifest,
          generationNames,
          currentError,
        )
      )
        return;
      if (
        await this.recoverIncompleteBootstrap(
          current,
          manifest,
          generationNames,
          currentError,
        )
      )
        return;
    }

    const generationSet = new Set(generationNames);
    const candidateOrder: string[] = [];
    const visited = new Set<string>();
    let cursor =
      current && isGenerationId(current)
        ? current
        : manifest?.committedGeneration || null;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const previous = await this.resolvePreviousGeneration(cursor);
      if (!previous || !generationSet.has(previous)) break;
      candidateOrder.push(previous);
      cursor = previous;
    }

    let fallback: RepositoryState | null = null;
    for (const generation of candidateOrder) {
      try {
        const profileId = await this.resolveProfileId(generation);
        const loaded = await this.loadGeneration(generation, profileId);
        this.assertConfiguredProfile(profileId);
        fallback = {
          generation,
          profileId,
          revisionVector: revisionVectorFromOperations(
            loaded.catalog.operationLog,
          ),
          loaded,
        };
        break;
      } catch (error) {
        if (
          error instanceof DerivedRecordRecoveryError ||
          isOperationalFileSystemError(error)
        ) {
          throw error;
        }
        // Keep walking only the committed predecessor chain. Invalid evidence
        // and unselected newer generations are never promoted or deleted.
      }
    }
    if (!fallback) {
      throw new Error(
        `No valid repository generation is available: ${errorMessage(currentError)}`,
      );
    }
    this.state = fallback;
    await this.recordAndRepairRecovery(
      "invalid-current-generation",
      current,
      fallback.generation,
      currentError,
    );
  }

  /**
   * A generation that still carried the pre-split density register is reset to
   * the compact Tooltip density by a new sync operation, committed before the
   * repository is usable. The legacy keys leave the persisted generation only
   * with that commit, so a crash replays the upgrade from the old generation.
   */
  private async recordPendingDensityReset(): Promise<void> {
    const state = this.activeState();
    const reset = state.loaded.densityReset;
    if (!reset) return;
    const working = await this.buildDensityResetCommit(
      state,
      await this.nextGenerationId(),
      reset,
    );
    await this.persistCommit(working);
  }

  private async recoverInterruptedBootstrap(
    current: string | null,
    manifest: RepositoryManifest | null,
    generationNames: string[],
    currentError: unknown,
  ): Promise<boolean> {
    const generation = "generation-1";
    if (
      (current && isGenerationId(current)) ||
      generationNames.length !== 1 ||
      generationNames[0] !== generation ||
      manifest?.committedGeneration !== generation
    ) {
      return false;
    }

    try {
      const profileId = await this.resolveProfileId(generation);
      if (manifest.profileId !== profileId) return false;
      const loaded = await this.loadGeneration(generation, profileId);
      const isEmptyBootstrap =
        loaded.catalog.previousGeneration === null &&
        loaded.catalog.snapshot.revision === 0 &&
        loaded.catalog.snapshot.entries.length === 0 &&
        loaded.catalog.operationLog.length === 0;
      if (!isEmptyBootstrap) return false;

      this.assertConfiguredProfile(profileId);
      this.state = {
        generation,
        profileId,
        revisionVector: {},
        loaded,
      };
      await this.recordAndRepairRecovery(
        "interrupted-bootstrap",
        current,
        generation,
        currentError,
      );
      return true;
    } catch (error) {
      if (
        error instanceof DerivedRecordRecoveryError ||
        isOperationalFileSystemError(error)
      ) {
        throw error;
      }
      return false;
    }
  }
  private async initializeEmptyRepository(
    recoveredProfileId?: string,
  ): Promise<void> {
    const profileId =
      recoveredProfileId ||
      this.configuredProfileId ||
      this.cryptoProfile?.metadata?.profileId ||
      randomUUID();
    this.assertCryptoProfile(profileId);
    const generation = "generation-1";
    const catalog: StoredGenerationCatalog = {
      generation,
      previousGeneration: null,
      snapshot: emptyCatalogSnapshot(),
      payloadRevisions: {},
      thumbnailRevisions: {},
      thumbnailMediaRevisions: {},
      linkPreviewRevisions: {},
      undoTombstones: {},
      appliedOperationIds: [],
      operationLog: [],
      fieldClocks: {},
      fieldValues: {},
    };
    const sharedSettings = defaultSharedSettings();
    const quickSlots: QuickSlot[] = [];
    const searchIndex = createStoredSearchIndex(0, []);
    const revisionVector: RevisionVector = {};
    await this.writeGenerationRecords({
      profileId,
      generation,
      catalog,
      sharedSettings,
      quickSlots,
      searchIndex,
      revisionVector,
    });
    await writeAtomicFile(
      this.layout.current,
      Buffer.from(`${generation}\n`, "utf8"),
    );
    this.state = {
      generation,
      profileId,
      revisionVector,
      loaded: { catalog, sharedSettings, quickSlots, searchIndex },
    };
  }
  private async buildLocalCommit(
    state: RepositoryState,
    targetGeneration: string,
    commands: readonly DesktopHistoryCommand[],
  ): Promise<WorkingCommit | null> {
    const catalog = clone(state.loaded.catalog);
    catalog.generation = targetGeneration;
    catalog.previousGeneration = state.generation;
    catalog.undoTombstones = retainLiveTombstones(
      catalog.undoTombstones,
      this.now(),
    );
    const quickSlots = clone(state.loaded.quickSlots);
    const sharedSettings = clone(state.loaded.sharedSettings);
    const revisionVector = clone(state.revisionVector);
    const payloads = new Map<string, HistoryPayload>();
    const thumbnails = new Map<string, HistoryThumbnail>();
    const linkPreviews = new Map<string, LinkPreview>();
    const operations: SyncOperation[] = [];
    const changedIds = new Set<string>();
    const deletedUndoItems = new Map<string, StoredUndoItem>();
    const commandTypes = new Set(commands.map(({ type }) => type));
    const context: StagingContext = {
      targetGeneration,
      catalog,
      payloads,
      thumbnails,
      changedIds,
    };
    let replacement:
      | { from: string; to: string; item: StoredUndoItem }
      | undefined;
    let restoredReplacement: { from: string; to: string } | undefined;

    for (const command of commands) {
      switch (command.type) {
        case "add": {
          assertClipboardItem(command.item);
          const item = clone(command.item);
          const existing = catalog.snapshot.entries.find(
            ({ id }) => id === item.id,
          );
          const previousPayload = existing
            ? await this.readWorkingPayload(
                state.profileId,
                catalog,
                payloads,
                item.id,
              )
            : null;
          const preserveLinkPreview = Boolean(
            item.type === "link" &&
              previousPayload?.type === "link" &&
              previousPayload.content === item.content,
          );
          const hasExistingSlot = quickSlots.some(
            ({ itemId }) => itemId === item.id,
          );
          const duplicates: HistoryCatalogEntry[] = [];
          if (this.deduplicateContent) {
            const normalized = normalizeContent(item.content, item.type);
            for (const entry of catalog.snapshot.entries) {
              if (entry.id === item.id || entry.type !== item.type) continue;
              const payload = await this.readWorkingPayload(
                state.profileId,
                catalog,
                payloads,
                entry.id,
              );
              if (payload && normalizeContent(payload.content, entry.type) === normalized) {
                duplicates.push(entry);
              }
            }
          }
          const newest = duplicates.reduce<HistoryCatalogEntry | undefined>(
            (selected, entry) =>
              !selected || entry.timestamp > selected.timestamp
                ? entry
                : selected,
            undefined,
          );
          const sourceItem = {
            ...item,
            isPinned:
              item.isPinned ||
              existing?.isPinned ||
              duplicates.some(({ isPinned }) => isPinned),
            language: item.language ?? existing?.language ?? newest?.language,
            customCategory:
              item.customCategory ??
              existing?.customCategory ??
              newest?.customCategory,
            exclusiveCategory:
              item.exclusiveCategory ??
              existing?.exclusiveCategory ??
              newest?.exclusiveCategory,
            sourceContext:
              item.sourceContext ??
              existing?.sourceContext ??
              (newest?.sourceContext ? clone(newest.sourceContext) : undefined),
            ocrText:
              item.type === "image"
                ? (item.ocrText ?? existing?.ocrText ?? newest?.ocrText)
                : undefined,
            sourceApp: clone(
              item.sourceApp ?? existing?.sourceApp ?? newest?.sourceApp,
            ),
            snippetTag:
              item.snippetTag ?? existing?.snippetTag ?? newest?.snippetTag,
          };
          const duplicateIds = new Set(duplicates.map(({ id }) => id));
          const duplicateSlots = quickSlots.filter(({ itemId }) =>
              duplicateIds.has(itemId),
            ),
            retainedDuplicateSlot =
              (newest
                ? duplicateSlots.find(({ itemId }) => itemId === newest.id)
                : undefined) ?? duplicateSlots[0];
          const removedIds = new Set([item.id, ...duplicateIds]);
          catalog.snapshot.entries = catalog.snapshot.entries.filter(
            ({ id }) => !duplicateIds.has(id),
          );
          for (const id of removedIds) {
            deleteOwn(catalog.payloadRevisions, id);
            deleteOwn(catalog.thumbnailRevisions, id);
            deleteOwn(catalog.thumbnailMediaRevisions, id);
            if (id !== item.id || !preserveLinkPreview) {
              deleteOwn(catalog.linkPreviewRevisions, id);
            }
            payloads.delete(id);
            thumbnails.delete(id);
          }
          for (const duplicate of duplicates) {
            const operation = this.createLocalOperation(
              "clip-delete",
              duplicate.id,
              { deleted: true },
              revisionVector,
            );
            operations.push(operation);
            setOwn(
              catalog.fieldClocks,
              deleteClockKey(duplicate.id),
              operation.clock,
            );
          }
          for (const { slot } of duplicateSlots) {
            const operation = this.createLocalOperation(
              "slot-remove",
              String(slot),
              { slot },
              revisionVector,
            );
            operations.push(operation);
            setFieldRegister(
              catalog,
              slotClockKey(slot),
              operation.clock,
              null,
            );
          }
          removeSlotsForItems(quickSlots, duplicateIds);

          const operation = this.createLocalOperation(
            "clip-upsert",
            item.id,
            { item: sourceItem },
            revisionVector,
          );
          const committedItem = applyItemFieldRegisters(
            catalog,
            sourceItem,
            operation.clock,
          );
          operation.encryptedBody = {
            mode: "none",
            body: { item: clone(committedItem) },
          };
          operations.push(operation);
          setOwn(
            catalog.fieldClocks,
            contentClockKey(item.id),
            operation.clock,
          );
          writeContentOrigin(
            { clocks: catalog.fieldClocks, values: catalog.fieldValues },
            item.id,
            operation.clock,
            null,
          );

          await this.stageItem(context, committedItem);
          {
            for (const duplicate of duplicates) changedIds.add(duplicate.id);
            if (!hasExistingSlot && retainedDuplicateSlot) {
              const assignment = this.createLocalOperation(
                "slot-assign",
                String(retainedDuplicateSlot.slot),
                { slot: retainedDuplicateSlot.slot, itemId: item.id },
                revisionVector,
              );
              operations.push(assignment);
              setFieldRegister(
                catalog,
                pinClockKey(item.id),
                assignment.clock,
                true,
              );
              setFieldRegister(
                catalog,
                slotClockKey(retainedDuplicateSlot.slot),
                assignment.clock,
                item.id,
              );
            }
          }
          break;
        }
        case "delete": {
          const ids = new Set(command.ids.filter(isNonEmptyString));
          const entries = command.all
            ? [...catalog.snapshot.entries]
            : catalog.snapshot.entries.filter(({ id }) => ids.has(id));
          for (const entry of entries) {
            const payloadRevision = getOwn(catalog.payloadRevisions, entry.id);
            if (!payloadRevision) continue;
            deletedUndoItems.set(entry.id, {
              entry: clone(entry),
              payloadRevision,
              thumbnailRevision: getOwn(catalog.thumbnailRevisions, entry.id),
              thumbnailMediaRevision: getOwn(
                catalog.thumbnailMediaRevisions,
                entry.id,
              ),
            });
          }
          const deletedIds = new Set(entries.map(({ id }) => id));
          catalog.snapshot.entries = catalog.snapshot.entries.filter(
            ({ id }) => !deletedIds.has(id),
          );
          for (const id of deletedIds) {
            deleteOwn(catalog.payloadRevisions, id);
            deleteOwn(catalog.thumbnailRevisions, id);
            deleteOwn(catalog.thumbnailMediaRevisions, id);
            deleteOwn(catalog.linkPreviewRevisions, id);
            changedIds.add(id);
            const operation = this.createLocalOperation(
              "clip-delete",
              id,
              { deleted: true },
              revisionVector,
            );
            operations.push(operation);
            setOwn(catalog.fieldClocks, deleteClockKey(id), operation.clock);
          }
          for (const { slot } of quickSlots.filter(({ itemId }) =>
            deletedIds.has(itemId),
          )) {
            const operation = this.createLocalOperation(
              "slot-remove",
              String(slot),
              { slot },
              revisionVector,
            );
            operations.push(operation);
            setFieldRegister(
              catalog,
              slotClockKey(slot),
              operation.clock,
              null,
            );
          }
          removeSlotsForItems(quickSlots, deletedIds);
          break;
        }
        case "restore": {
          const tombstone = getOwn(catalog.undoTombstones, command.undoToken);
          if (!tombstone || tombstone.expiresAt < this.now()) {
            deleteOwn(catalog.undoTombstones, command.undoToken);
            throw new Error("Undo token is missing or expired");
          }
          // Every edit is undone within its lineage, including same-ID edits.
          const edit = tombstone.replacement;
          if (edit) {
            const stored = tombstone.items.find(
              ({ entry }) => entry.id === edit.from,
            )!;
            const payload = await this.readPayload(
              state.profileId,
              stored.entry.id,
              stored.payloadRevision,
            );
            if (!payload) {
              throw new Error(`Missing Undo payload for ${stored.entry.id}`);
            }
            await this.replaceLocally(
              context,
              edit.to,
              materialize(stored.entry, payload),
              quickSlots,
              operations,
              revisionVector,
            );
            restoredReplacement = { from: edit.to, to: edit.from };
          }
          const restoredItems = tombstone.items.filter(
            ({ entry }) => entry.id !== edit?.from,
          );
          const restoredIds = new Set(
            restoredItems.map(({ entry }) => entry.id),
          );
          catalog.snapshot.entries = catalog.snapshot.entries.filter(
            ({ id }) => !restoredIds.has(id),
          );
          for (const stored of restoredItems) {
            setOwn(
              catalog.payloadRevisions,
              stored.entry.id,
              stored.payloadRevision,
            );
            if (stored.thumbnailRevision) {
              setOwn(
                catalog.thumbnailRevisions,
                stored.entry.id,
                stored.thumbnailRevision,
              );
              if (stored.thumbnailMediaRevision !== undefined) {
                setOwn(
                  catalog.thumbnailMediaRevisions,
                  stored.entry.id,
                  stored.thumbnailMediaRevision,
                );
              } else {
                deleteOwn(catalog.thumbnailMediaRevisions, stored.entry.id);
              }
            } else {
              deleteOwn(catalog.thumbnailRevisions, stored.entry.id);
              deleteOwn(catalog.thumbnailMediaRevisions, stored.entry.id);
            }
            const payload = await this.readWorkingPayload(
              state.profileId,
              catalog,
              payloads,
              stored.entry.id,
            );
            if (!payload) {
              throw new Error(`Missing Undo payload for ${stored.entry.id}`);
            }
            const operation = this.createLocalOperation(
              "clip-upsert",
              stored.entry.id,
              { item: materialize(stored.entry, payload) },
              revisionVector,
            );
            const restoredItem = applyItemFieldRegisters(
              catalog,
              materialize(stored.entry, payload),
              operation.clock,
            );
            operation.encryptedBody = {
              mode: "none",
              body: { item: clone(restoredItem) },
            };
            operations.push(operation);
            setOwn(
              catalog.fieldClocks,
              contentClockKey(stored.entry.id),
              operation.clock,
            );
            writeContentOrigin(
              { clocks: catalog.fieldClocks, values: catalog.fieldValues },
              stored.entry.id,
              operation.clock,
              null,
            );
            const restoredEntry = clone(stored.entry);
            restoredEntry.isPinned = restoredItem.isPinned;
            restoredEntry.language = restoredItem.language;
            restoredEntry.ocrText = restoredItem.ocrText;
            restoredEntry.snippetTag = restoredItem.snippetTag;
            catalog.snapshot.entries.push(restoredEntry);
            changedIds.add(stored.entry.id);
          }
          deleteOwn(catalog.undoTombstones, command.undoToken);
          break;
        }
        case "set-pinned": {
          const entry = requireEntry(catalog.snapshot.entries, command.id);
          entry.isPinned = command.isPinned;
          changedIds.add(command.id);
          const operation = this.createLocalOperation(
            "pin-set",
            command.id,
            { isPinned: command.isPinned },
            revisionVector,
          );
          operations.push(operation);
          setFieldRegister(
            catalog,
            pinClockKey(command.id),
            operation.clock,
            command.isPinned,
          );
          break;
        }
        case "set-language": {
          const entry = requireEntry(catalog.snapshot.entries, command.id);
          if (typeof command.language !== "string") {
            throw new Error("Language must be a string");
          }
          entry.language = command.language;
          changedIds.add(command.id);
          const operation = this.createLocalOperation(
            "language-set",
            command.id,
            { language: command.language },
            revisionVector,
          );
          operations.push(operation);
          setFieldRegister(
            catalog,
            languageClockKey(command.id),
            operation.clock,
            command.language,
          );
          break;
        }
        case "set-ocr-text": {
          const entry = requireEntry(catalog.snapshot.entries, command.id);
          if (entry.type !== "image") {
            throw new Error("OCR text requires an image clip");
          }
          if (!isOcrText(command.text)) throw new Error("Invalid OCR text");
          // Metadata only: timestamp and history order stay untouched.
          entry.ocrText = command.text;
          changedIds.add(command.id);
          const operation = this.createLocalOperation(
            "ocr-set",
            command.id,
            { ocrText: command.text },
            revisionVector,
          );
          operations.push(operation);
          setFieldRegister(
            catalog,
            ocrClockKey(command.id),
            operation.clock,
            command.text,
          );
          break;
        }
        case "set-snippet-tag": {
          const entry = requireEntry(catalog.snapshot.entries, command.id);
          const tag =
            command.tag === null ? null : normalizeSnippetTag(command.tag);
          if (command.tag !== null && !tag) {
            throw new Error("Invalid snippet tag");
          }
          if (tag && (entry.type === "image" || entry.type === "file")) {
            throw new Error("Snippet tags require a text clip");
          }
          // Uniqueness is enforced for every local write after the commands.
          entry.snippetTag = tag ?? undefined;
          changedIds.add(command.id);
          const operation = this.createLocalOperation(
            "snippet-set",
            command.id,
            { snippetTag: tag },
            revisionVector,
          );
          operations.push(operation);
          setFieldRegister(
            catalog,
            snippetClockKey(command.id),
            operation.clock,
            tag,
          );
          break;
        }
        case "replace-content": {
          if (replacement) {
            throw new Error("A transaction replaces at most one clip");
          }
          const entry = requireEntry(catalog.snapshot.entries, command.id);
          if (
            typeof command.content !== "string" ||
            !command.content.trim()
          ) {
            throw new Error("Invalid clip content");
          }
          if (entry.type === "file") {
            throw new Error("File clips cannot be edited");
          }
          if (
            entry.type === "image" &&
            !command.content.startsWith("data:image/")
          ) {
            throw new Error("Image replacement must be an image data URL");
          }
          if (payloads.has(entry.id)) {
            throw new Error("A clip cannot be edited in its own transaction");
          }
          const payloadRevision = getOwn(catalog.payloadRevisions, entry.id);
          const payload = payloadRevision
            ? await this.readPayload(state.profileId, entry.id, payloadRevision)
            : null;
          if (!payload || !payloadRevision) {
            throw new Error(`Missing payload for ${entry.id}`);
          }
          if (payload.content === command.content) break;
          const toId = await this.contentIdFor(entry.type, command.content);
          if (
            toId !== entry.id &&
            catalog.snapshot.entries.some(({ id }) => id === toId)
          ) {
            throw new Error("Replacement content matches another clip");
          }
          replacement = {
            from: entry.id,
            to: toId,
            item: {
              entry: clone(entry),
              payloadRevision,
              thumbnailRevision: getOwn(catalog.thumbnailRevisions, entry.id),
              thumbnailMediaRevision: getOwn(
                catalog.thumbnailMediaRevisions,
                entry.id,
              ),
            },
          };
          // Keeps pin, tag, sources, categories and timestamp (= position);
          // OCR described the previous image and is dropped.
          const edited: ClipboardItem = {
            ...materialize(entry, payload),
            id: toId,
            positionId: toId === entry.id ? entry.positionId : entry.positionId ?? entry.id,
            content: command.content,
            searchableText: undefined,
            ocrText: undefined,
          };
          await this.replaceLocally(
            context,
            entry.id,
            edited,
            quickSlots,
            operations,
            revisionVector,
          );
          break;
        }
        case "assign-slot": {
          if (!isQuickSlotNumber(command.slot)) {
            throw new Error("Invalid Quick Slot number");
          }
          const itemEntry = requireEntry(
            catalog.snapshot.entries,
            command.itemId,
          );
          const occupant = quickSlots.find(({ slot }) => slot === command.slot);
          if (
            occupant &&
            occupant.itemId !== command.itemId &&
            !command.replace
          ) {
            throw new Error(`Quick Slot ${command.slot} is occupied`);
          }
          const previousAssignment = quickSlots.find(
            ({ itemId, slot }) =>
              itemId === command.itemId && slot !== command.slot,
          );
          if (previousAssignment) {
            const removeOperation = this.createLocalOperation(
              "slot-remove",
              String(previousAssignment.slot),
              { slot: previousAssignment.slot },
              revisionVector,
            );
            operations.push(removeOperation);
            setFieldRegister(
              catalog,
              slotClockKey(previousAssignment.slot),
              removeOperation.clock,
              null,
            );
          }
          itemEntry.isPinned = true;
          changedIds.add(command.itemId);
          const pinOperation = this.createLocalOperation(
            "pin-set",
            command.itemId,
            { isPinned: true },
            revisionVector,
          );
          operations.push(pinOperation);
          setFieldRegister(
            catalog,
            pinClockKey(command.itemId),
            pinOperation.clock,
            true,
          );
          const operation = this.createLocalOperation(
            "slot-assign",
            String(command.slot),
            { slot: command.slot, itemId: command.itemId },
            revisionVector,
          );
          operations.push(operation);
          setFieldRegister(
            catalog,
            pinClockKey(command.itemId),
            operation.clock,
            true,
          );
          setFieldRegister(
            catalog,
            slotClockKey(command.slot),
            operation.clock,
            command.itemId,
          );
          rebuildQuickSlots(catalog, quickSlots);
          break;
        }
        case "remove-slot": {
          if (!isQuickSlotNumber(command.slot)) {
            throw new Error("Invalid Quick Slot number");
          }
          const operation = this.createLocalOperation(
            "slot-remove",
            String(command.slot),
            { slot: command.slot },
            revisionVector,
          );
          operations.push(operation);
          setFieldRegister(
            catalog,
            slotClockKey(command.slot),
            operation.clock,
            null,
          );
          rebuildQuickSlots(catalog, quickSlots);
          break;
        }
      }
    }

    if (
      commandTypes.size === 1 &&
      commandTypes.has("replace-content") &&
      operations.length === 0
    ) {
      // The edit kept the exact content: nothing to commit or undo.
      return null;
    }
    // Local writes never take a tag from another live clip; remote
    // concurrent tag writes are resolved by register order instead.
    const tags = catalog.snapshot.entries.flatMap(({ snippetTag }) =>
      snippetTag === undefined ? [] : [snippetTag],
    );
    if (new Set(tags).size !== tags.length) throw new SnippetTagConflictError();
    resolveSnippetTags(catalog, changedIds);

    let transactionTombstone: StoredUndoTombstone | undefined;
    const liveIds = new Set(catalog.snapshot.entries.map(({ id }) => id));
    const tombstoneItems = [...deletedUndoItems]
      .filter(([id]) => !liveIds.has(id))
      .map(([, stored]) => stored);
    if (replacement) tombstoneItems.push(replacement.item);
    if (tombstoneItems.length > 0) {
      const token = this.createId();
      transactionTombstone = {
        token,
        expiresAt: this.now() + HISTORY_UNDO_WINDOW_MS,
        items: tombstoneItems,
        ...(replacement
          ? { replacement: { from: replacement.from, to: replacement.to } }
          : {}),
      };
      setOwn(catalog.undoTombstones, token, transactionTombstone);
    }

    rebuildQuickSlots(catalog, quickSlots);
    catalog.snapshot.revision += 1;
    sortEntries(catalog.snapshot.entries);
    if (this.cryptoProfile?.mode === "encrypted") {
      for (const operation of operations) {
        if (operation.encryptedBody.mode !== "none") {
          throw new Error("Local sync operation already has an encrypted body");
        }
        operation.encryptedBody = await this.cryptoProfile.encryptSyncBody({
          kind: operation.kind,
          targetId: operation.targetId,
          body: operation.encryptedBody.body,
        });
      }
    }
    catalog.appliedOperationIds.push(
      ...operations.map(({ operationId }) => operationId),
    );
    catalog.operationLog.push(
      ...operations.map(({ operationId, actorId, clock }) => ({
        operationId,
        actorId,
        clock: clone(clock),
      })),
    );
    const searchIndex = await this.updateSearchIndex(state, catalog, payloads);
    const reason = mutationReason(commands, commandTypes);
    const mutation: HistoryMutation = {
      revision: catalog.snapshot.revision,
      reason,
      ids: [...changedIds],
    };
    if (transactionTombstone) {
      mutation.undoToken = transactionTombstone.token;
      mutation.expiresAt = transactionTombstone.expiresAt;
    }
    const mutationReplacement = replacement
      ? { from: replacement.from, to: replacement.to }
      : restoredReplacement;
    if (mutationReplacement) mutation.replacement = mutationReplacement;

    return {
      targetGeneration,
      catalog,
      sharedSettings,
      quickSlots,
      searchIndex,
      revisionVector,
      payloads,
      thumbnails,
      linkPreviews,
      operations,
      mutation,
    };
  }

  private async buildRemoteCommit(
    state: RepositoryState,
    targetGeneration: string,
    operations: SyncOperation[],
  ): Promise<WorkingCommit> {
    const catalog = clone(state.loaded.catalog);
    catalog.generation = targetGeneration;
    catalog.previousGeneration = state.generation;
    catalog.undoTombstones = retainLiveTombstones(
      catalog.undoTombstones,
      this.now(),
    );
    const sharedSettings = clone(state.loaded.sharedSettings);
    const quickSlots = clone(state.loaded.quickSlots);
    const revisionVector = clone(state.revisionVector);
    const payloads = new Map<string, HistoryPayload>();
    const thumbnails = new Map<string, HistoryThumbnail>();
    const linkPreviews = new Map<string, LinkPreview>();
    const changedIds = new Set<string>();
    const context: StagingContext = {
      targetGeneration,
      catalog,
      payloads,
      thumbnails,
      changedIds,
    };

    for (const operation of operations) {
      advanceRevisionVector(revisionVector, operation.clock);
      catalog.appliedOperationIds.push(operation.operationId);
      catalog.operationLog.push({
        operationId: operation.operationId,
        actorId: operation.actorId,
        clock: clone(operation.clock),
      });
      const body = asRecord(await this.decodeOperationBody(operation));
      switch (operation.kind) {
        case "clip-upsert": {
          const item = body && parseClipboardItem(body.item);
          if (!item || item.id !== operation.targetId) {
            throw new Error("Invalid clip-upsert body");
          }
          const currentContentClock = getOwn(
            catalog.fieldClocks,
            contentClockKey(item.id),
          );
          const currentDeleteClock = getOwn(
            catalog.fieldClocks,
            deleteClockKey(item.id),
          );
          if (
            isNewer(operation.clock, currentContentClock) &&
            isNewer(operation.clock, currentDeleteClock)
          ) {
            const previousPayload = await this.readWorkingPayload(
              state.profileId,
              catalog,
              payloads,
              item.id,
            );
            const committed = applyItemFieldRegisters(
              catalog,
              item,
              operation.clock,
            );
            if (
              item.type !== "link" ||
              previousPayload?.type !== "link" ||
              previousPayload.content !== item.content
            ) {
              deleteOwn(catalog.linkPreviewRevisions, item.id);
            }
            setOwn(
              catalog.fieldClocks,
              contentClockKey(item.id),
              operation.clock,
            );
            writeContentOrigin(
              { clocks: catalog.fieldClocks, values: catalog.fieldValues },
              item.id,
              operation.clock,
              null,
            );
            // A late upsert of a version already replaced elsewhere stays dead.
            if (
              isSupersededByReplacement(
                { clocks: catalog.fieldClocks, values: catalog.fieldValues },
                item.id,
              )
            ) {
              dropEntry(context, item.id);
            } else {
              await this.stageItem(context, committed);
            }
          }
          break;
        }
        case "clip-delete": {
          const contentClock = getOwn(
            catalog.fieldClocks,
            contentClockKey(operation.targetId),
          );
          const deleteClock = getOwn(
            catalog.fieldClocks,
            deleteClockKey(operation.targetId),
          );
          if (
            isNewer(operation.clock, contentClock) &&
            isNewer(operation.clock, deleteClock)
          ) {
            catalog.snapshot.entries = catalog.snapshot.entries.filter(
              ({ id }) => id !== operation.targetId,
            );
            deleteOwn(catalog.payloadRevisions, operation.targetId);
            deleteOwn(catalog.thumbnailRevisions, operation.targetId);
            deleteOwn(catalog.thumbnailMediaRevisions, operation.targetId);
            deleteOwn(catalog.linkPreviewRevisions, operation.targetId);
            setOwn(
              catalog.fieldClocks,
              deleteClockKey(operation.targetId),
              operation.clock,
            );
            changedIds.add(operation.targetId);
          }
          break;
        }
        case "pin-set": {
          if (typeof body?.isPinned !== "boolean") {
            throw new Error("Invalid pin-set body");
          }
          const key = pinClockKey(operation.targetId);
          if (isNewer(operation.clock, getOwn(catalog.fieldClocks, key))) {
            setFieldRegister(catalog, key, operation.clock, body.isPinned);
            const entry = catalog.snapshot.entries.find(
              ({ id }) => id === operation.targetId,
            );
            if (entry) {
              entry.isPinned = body.isPinned;
              changedIds.add(entry.id);
            }
          }
          break;
        }
        case "language-set": {
          if (typeof body?.language !== "string") {
            throw new Error("Invalid language-set body");
          }
          const key = languageClockKey(operation.targetId);
          if (isNewer(operation.clock, getOwn(catalog.fieldClocks, key))) {
            setFieldRegister(catalog, key, operation.clock, body.language);
            const entry = catalog.snapshot.entries.find(
              ({ id }) => id === operation.targetId,
            );
            if (entry) {
              entry.language = body.language;
              changedIds.add(entry.id);
            }
          }
          break;
        }
        case "ocr-set": {
          const parsed = parseOcrSetBody(body);
          if (!parsed) throw new Error("Invalid ocr-set body");
          const key = ocrClockKey(operation.targetId);
          if (isNewer(operation.clock, getOwn(catalog.fieldClocks, key))) {
            setFieldRegister(catalog, key, operation.clock, parsed.ocrText);
            const entry = catalog.snapshot.entries.find(
              ({ id }) => id === operation.targetId,
            );
            if (entry?.type === "image") {
              entry.ocrText = parsed.ocrText;
              changedIds.add(entry.id);
            }
          }
          break;
        }
        case "snippet-set": {
          const parsed = parseSnippetSetBody(body);
          if (!parsed) throw new Error("Invalid snippet-set body");
          const key = snippetClockKey(operation.targetId);
          if (isNewer(operation.clock, getOwn(catalog.fieldClocks, key))) {
            // The holder is decided by resolveSnippetTags after the batch.
            setFieldRegister(catalog, key, operation.clock, parsed.snippetTag);
          }
          break;
        }
        case "clip-replace": {
          const parsed = parseClipReplaceBody(body, operation.targetId);
          if (!parsed) throw new Error("Invalid clip-replace body");
          await this.applyReplacement(context, operation.clock, parsed);
          break;
        }
        case "slot-assign": {
          if (
            !isQuickSlotNumber(body?.slot) ||
            !isQuickSlotItemId(body?.itemId) ||
            String(body.slot) !== operation.targetId
          ) {
            throw new Error("Invalid slot-assign body");
          }
          const key = slotClockKey(body.slot);
          if (isNewer(operation.clock, getOwn(catalog.fieldClocks, key))) {
            setFieldRegister(catalog, key, operation.clock, body.itemId);
          }
          const pinKey = pinClockKey(body.itemId);
          if (isNewer(operation.clock, getOwn(catalog.fieldClocks, pinKey))) {
            setFieldRegister(catalog, pinKey, operation.clock, true);
            const entry = catalog.snapshot.entries.find(
              ({ id }) => id === body.itemId,
            );
            if (entry) {
              entry.isPinned = true;
              changedIds.add(entry.id);
            }
          }
          break;
        }
        case "slot-remove": {
          if (
            !isQuickSlotNumber(body?.slot) ||
            String(body.slot) !== operation.targetId
          ) {
            throw new Error("Invalid slot-remove body");
          }
          const key = slotClockKey(body.slot);
          if (isNewer(operation.clock, getOwn(catalog.fieldClocks, key))) {
            setFieldRegister(catalog, key, operation.clock, null);
          }
          break;
        }
        case "shared-setting-set": {
          const settingsPatch = normalizeSharedSettingsSyncPatch(body);
          if (!settingsPatch || Object.keys(settingsPatch).length === 0) {
            throw new Error("Invalid shared-setting-set body");
          }
          for (const [field, value] of Object.entries(settingsPatch)) {
            if (!Object.hasOwn(sharedSettings, field)) {
              throw new Error(`Unknown shared setting ${field}`);
            }
            const merged = mergeSharedSettings(sharedSettings, {
              [field]: value,
            });
            const normalized = getOwn(
              merged as unknown as Record<string, unknown>,
              field,
            );
            if (!isDeepStrictEqual(normalized, value)) {
              throw new Error(`Invalid shared setting ${field}`);
            }
            const key = settingClockKey(field);
            if (!isNewer(operation.clock, getOwn(catalog.fieldClocks, key))) {
              continue;
            }
            setFieldRegister(catalog, key, operation.clock, normalized);
            Object.assign(sharedSettings, { [field]: clone(normalized) });
          }
          break;
        }
      }
    }

    resolveSnippetTags(catalog, changedIds);
    rebuildQuickSlots(catalog, quickSlots);
    catalog.snapshot.revision += 1;
    sortEntries(catalog.snapshot.entries);
    const searchIndex = await this.updateSearchIndex(state, catalog, payloads);
    return {
      targetGeneration,
      catalog,
      sharedSettings,
      quickSlots,
      searchIndex,
      revisionVector,
      payloads,
      thumbnails,
      linkPreviews,
      operations,
      mutation: {
        revision: catalog.snapshot.revision,
        reason: "native-sync",
        ids: [...changedIds],
      },
    };
  }

  private async buildDensityResetCommit(
    state: RepositoryState,
    targetGeneration: string,
    reset: NonNullable<LoadedGeneration["densityReset"]>,
  ): Promise<WorkingCommit> {
    const catalog = clone(state.loaded.catalog);
    catalog.generation = targetGeneration;
    catalog.previousGeneration = state.generation;
    catalog.undoTombstones = retainLiveTombstones(
      catalog.undoTombstones,
      this.now(),
    );
    const sharedSettings = clone(state.loaded.sharedSettings);
    const quickSlots = clone(state.loaded.quickSlots);
    const revisionVector = clone(state.revisionVector);

    // The reset must outrank the mapped legacy register and every clock this
    // repository has observed, whatever the wall clock says.
    const observed = clone(revisionVector);
    advanceRevisionVector(observed, reset.floor);
    const operation = this.createLocalOperation(
      "shared-setting-set",
      "shared-settings",
      { tooltipDensity: reset.density },
      observed,
    );
    advanceRevisionVector(revisionVector, operation.clock);
    setFieldRegister(
      catalog,
      settingClockKey("tooltipDensity"),
      operation.clock,
      reset.density,
    );
    sharedSettings.tooltipDensity = reset.density;

    catalog.snapshot.revision += 1;
    if (this.cryptoProfile?.mode === "encrypted") {
      if (operation.encryptedBody.mode !== "none") {
        throw new Error("Local sync operation already has an encrypted body");
      }
      operation.encryptedBody = await this.cryptoProfile.encryptSyncBody({
        kind: operation.kind,
        targetId: operation.targetId,
        body: operation.encryptedBody.body,
      });
    }
    catalog.appliedOperationIds.push(operation.operationId);
    catalog.operationLog.push({
      operationId: operation.operationId,
      actorId: operation.actorId,
      clock: clone(operation.clock),
    });
    const payloads = new Map<string, HistoryPayload>();
    return {
      targetGeneration,
      catalog,
      sharedSettings,
      quickSlots,
      searchIndex: await this.updateSearchIndex(state, catalog, payloads),
      revisionVector,
      payloads,
      thumbnails: new Map<string, HistoryThumbnail>(),
      linkPreviews: new Map<string, LinkPreview>(),
      operations: [operation],
      mutation: {
        revision: catalog.snapshot.revision,
        reason: "settings-change",
        ids: [],
      },
    };
  }

  private async persistCommit(working: WorkingCommit): Promise<DesktopCommit> {
    const state = this.activeState();
    const transactionId =
      this.cryptoProfile?.mode === "encrypted"
        ? this.createMailboxStorageId()
        : this.createId();
    this.assignOperationStorageIds(working.catalog, working.operations);
    const journalBytes =
      this.cryptoProfile?.mode === "encrypted"
        ? await this.encodeRecord(
            state.profileId,
            "journal",
            transactionId,
            working.targetGeneration,
            {
              schemaVersion: 1,
              baseGeneration: state.generation,
              targetGeneration: working.targetGeneration,
              createdAt: this.now(),
            },
          )
        : encodeJson({
            schemaVersion: 1,
            transactionId,
            baseGeneration: state.generation,
            targetGeneration: working.targetGeneration,
            createdAt: this.now(),
            operationIds: working.operations.map(
              ({ operationId }) => operationId,
            ),
          });
    await writeAtomicFile(this.layout.journal(transactionId), journalBytes);
    this.injectCrash("after-journal");

    for (const operation of working.operations) {
      const reference = working.catalog.operationLog.find(
        ({ operationId }) => operationId === operation.operationId,
      );
      await this.persistOperation(operation, reference?.storageId);
    }
    this.injectCrash("after-operations");
    for (const [id, payload] of working.payloads) {
      await this.writePayload(
        state.profileId,
        id,
        working.targetGeneration,
        payload,
      );
    }
    for (const [id, thumbnail] of working.thumbnails) {
      await this.writeThumbnail(
        state.profileId,
        id,
        working.targetGeneration,
        thumbnail,
      );
    }
    for (const [id, preview] of working.linkPreviews) {
      await this.writeLinkPreview(
        state.profileId,
        id,
        working.targetGeneration,
        preview,
      );
    }
    this.injectCrash("after-object");

    const marker = await this.writeGenerationRecords({
      profileId: state.profileId,
      generation: working.targetGeneration,
      catalog: working.catalog,
      sharedSettings: working.sharedSettings,
      quickSlots: working.quickSlots,
      searchIndex: working.searchIndex,
      revisionVector: working.revisionVector,
      deferCommitMarker: true,
    });
    this.injectCrash("after-generation");
    await writeAtomicJson(
      this.layout.generation(working.targetGeneration).commit,
      marker,
    );
    this.injectCrash("before-current");
    try {
      await writeAtomicFile(
        this.layout.current,
        Buffer.from(`${working.targetGeneration}\n`, "utf8"),
      );
      this.injectCrash("after-current-publication");
    } catch (error) {
      this.queryService.invalidate();
      this.state = null;
      throw error;
    }

    this.state = {
      generation: working.targetGeneration,
      profileId: state.profileId,
      revisionVector: clone(working.revisionVector),
      loaded: {
        catalog: working.catalog,
        sharedSettings: working.sharedSettings,
        quickSlots: working.quickSlots,
        searchIndex: working.searchIndex,
      },
    };
    this.queryService.invalidate(working.catalog.snapshot.revision);

    try {
      this.injectCrash("journal-cleanup");
      await unlink(this.layout.journal(transactionId));
      this.injectCrash("after-journal-cleanup");
    } catch (error) {
      if (isMissing(error)) {
        // Another recovery path already removed the journal.
      }
      // A published CURRENT is the commit boundary. Any other cleanup failure
      // deliberately leaves the journal for the next open() recovery pass.
    }
    this.injectCrash("before-retention");
    return await (async () => {
      await this.pruneGenerations(working.targetGeneration).catch(
        () => undefined,
      );
      await this.pruneLinkPreviewObjects().catch(() => undefined);
      this.injectCrash("after-retention");
      return {
        generation: working.targetGeneration,
        revision: working.catalog.snapshot.revision,
        mutation: clone(working.mutation),
        operations: working.operations.map(clone),
      };
    })();
  }
  private async writeGenerationRecords(input: {
    profileId: string;
    generation: string;
    catalog: StoredGenerationCatalog;
    sharedSettings: SharedSettings;
    quickSlots: QuickSlot[];
    searchIndex: StoredSearchIndex;
    revisionVector: RevisionVector;
    deferCommitMarker?: boolean;
  }): Promise<GenerationCommitMarker> {
    const generationLayout = this.layout.generation(input.generation);
    await ensureDurableDirectory(generationLayout.root);
    const catalogBytes = await this.encodeRecord(
      input.profileId,
      "catalog",
      RECORD_ID_CATALOG,
      input.generation,
      input.catalog,
    );
    const settingsBytes = await this.encodeRecord(
      input.profileId,
      "shared-settings",
      RECORD_ID_SHARED_SETTINGS,
      input.generation,
      input.sharedSettings,
    );
    const quickSlotsBytes = await this.encodeRecord(
      input.profileId,
      "quick-slots",
      RECORD_ID_QUICK_SLOTS,
      input.generation,
      input.quickSlots,
    );
    await writeAtomicFile(generationLayout.catalog, catalogBytes);
    await writeAtomicFile(generationLayout.sharedSettings, settingsBytes);
    await writeAtomicFile(generationLayout.quickSlots, quickSlotsBytes);
    await this.writeSearchIndex(
      input.profileId,
      input.generation,
      input.searchIndex,
    );

    const marker: GenerationCommitMarker = {
      schemaVersion: DESKTOP_REPOSITORY_SCHEMA_VERSION,
      generation: input.generation,
      previousGeneration: input.catalog.previousGeneration,
      revision: input.catalog.snapshot.revision,
      files: {
        catalog: digest(catalogBytes),
        sharedSettings: digest(settingsBytes),
        quickSlots: digest(quickSlotsBytes),
      },
      counts: {
        entries: input.catalog.snapshot.entries.length,
        payloads: Object.keys(input.catalog.payloadRevisions).length,
        thumbnails: Object.keys(input.catalog.thumbnailRevisions).length,
        linkPreviews: Object.keys(input.catalog.linkPreviewRevisions).length,
        slots: input.quickSlots.length,
      },
    };
    const manifest = createManifest(
      input.profileId,
      input.generation,
      input.revisionVector,
      this.cryptoProfile,
    );
    await writeAtomicJson(this.layout.manifest, manifest);
    if (!input.deferCommitMarker) {
      await writeAtomicJson(generationLayout.commit, marker);
    }
    return marker;
  }

  private async loadGeneration(
    generation: string,
    profileId: string,
  ): Promise<LoadedGeneration> {
    const paths = this.layout.generation(generation);
    const [catalogBytes, settingsBytes, slotsBytes, markerValue] =
      await Promise.all([
        readFile(paths.catalog),
        readFile(paths.sharedSettings),
        readFile(paths.quickSlots),
        readJson(paths.commit),
      ]);
    const marker = parseCommitMarker(markerValue, generation);
    if (!marker) throw new Error(`Invalid commit marker for ${generation}`);
    assertDigest(marker.files.catalog, catalogBytes, "catalog");
    assertDigest(marker.files.sharedSettings, settingsBytes, "shared settings");
    assertDigest(marker.files.quickSlots, slotsBytes, "quick slots");

    const catalogBody = await this.decodeRecord<StoredGenerationCatalog>(
      catalogBytes,
      profileId,
      "catalog",
      RECORD_ID_CATALOG,
      generation,
    );
    const settingsBody = await this.decodeRecord<SharedSettings>(
      settingsBytes,
      profileId,
      "shared-settings",
      RECORD_ID_SHARED_SETTINGS,
      generation,
    );
    const quickSlotsBody = await this.decodeRecord<QuickSlot[]>(
      slotsBytes,
      profileId,
      "quick-slots",
      RECORD_ID_QUICK_SLOTS,
      generation,
    );
    const catalogRecord = asRecord(catalogBody);
    const requiresFieldValueMigration = !hasOwn(
      catalogRecord || {},
      "fieldValues",
    );
    const densityMigration = migratePersistedSharedDensity(
      settingsBody,
      catalogRecord?.fieldClocks,
      catalogRecord?.fieldValues,
    );
    const migratedCatalogBody =
      catalogRecord && densityMigration.changed
        ? {
            ...catalogRecord,
            fieldClocks: densityMigration.clocks,
            ...(hasOwn(catalogRecord, "fieldValues")
              ? { fieldValues: densityMigration.values }
              : {}),
          }
        : catalogBody;
    const { catalog, embeddedOperations } = parseStoredCatalog(
      migratedCatalogBody,
      generation,
    );
    for (const operation of embeddedOperations) {
      const reference = catalog.operationLog.find(
        ({ operationId }) => operationId === operation.operationId,
      );
      const storageId =
        reference?.storageId ||
        (this.cryptoProfile?.mode === "encrypted"
          ? this.createMailboxStorageId()
          : undefined);
      if (reference && storageId) reference.storageId = storageId;
      await this.persistOperation(operation, storageId);
    }
    for (
      let offset = 0;
      offset < catalog.operationLog.length;
      offset += OUTBOX_VALIDATION_BATCH_SIZE
    ) {
      await Promise.all(
        catalog.operationLog
          .slice(offset, offset + OUTBOX_VALIDATION_BATCH_SIZE)
          .map((reference) => this.readOperation(reference)),
      );
    }
    const sharedSettings = parseSharedSettings(
      densityMigration.sharedSettings,
    );
    const quickSlots = parseQuickSlots(quickSlotsBody, catalog.snapshot);
    if (requiresFieldValueMigration) {
      migrateLegacyFieldValues(catalog, sharedSettings, quickSlots);
    }
    const materializedQuickSlots = clone(quickSlots);
    rebuildQuickSlots(catalog, materializedQuickSlots);
    if (!isDeepStrictEqual(materializedQuickSlots, quickSlots)) {
      throw new Error(`Quick Slot registers do not match ${generation}`);
    }
    if (
      marker.revision !== catalog.snapshot.revision ||
      marker.previousGeneration !== catalog.previousGeneration ||
      marker.counts.entries !== catalog.snapshot.entries.length ||
      marker.counts.payloads !== Object.keys(catalog.payloadRevisions).length ||
      marker.counts.thumbnails !==
        Object.keys(catalog.thumbnailRevisions).length ||
      (marker.counts.linkPreviews !== undefined &&
        marker.counts.linkPreviews !==
          Object.keys(catalog.linkPreviewRevisions).length) ||
      marker.counts.slots !== quickSlots.length
    ) {
      throw new Error(`Generation counts do not match for ${generation}`);
    }

    for (const entry of catalog.snapshot.entries) {
      const revision = getOwn(catalog.payloadRevisions, entry.id);
      if (!revision)
        throw new Error(`Missing payload reference for ${entry.id}`);
      const payload = await this.readPayload(profileId, entry.id, revision);
      if (!payload || payload.type !== entry.type) {
        throw new Error(`Invalid payload object for ${entry.id}`);
      }
    }
    await this.ensureThumbnails(profileId, catalog);
    const searchIndex = await this.ensureSearchIndex(profileId, catalog);
    return {
      catalog,
      sharedSettings,
      quickSlots,
      searchIndex,
      ...(densityMigration.reset
        ? { densityReset: densityMigration.reset }
        : {}),
    };
  }

  private async ensureSearchIndex(
    profileId: string,
    catalog: StoredGenerationCatalog,
  ): Promise<StoredSearchIndex> {
    const path = this.layout.derivedIndex(
      TRIGRAM_ENGINE_VERSION,
      catalog.generation,
    );
    try {
      const body = await this.decodeRecord<StoredSearchIndex>(
        await readFile(path),
        profileId,
        "search-index",
        TRIGRAM_ENGINE_VERSION,
        catalog.generation,
      );
      const parsed = parseSearchIndex(body, catalog.snapshot);
      if (parsed) return parsed;
    } catch {
      // Derived records are reconstructible and never invalidate a committed
      // authoritative generation.
    }
    const documents: StoredSearchDocument[] = [];
    for (const [order, entry] of catalog.snapshot.entries.entries()) {
      const revision = getOwn(catalog.payloadRevisions, entry.id);
      const payload = revision
        ? await this.readPayload(profileId, entry.id, revision)
        : null;
      documents.push(toSearchDocument(entry, payload, order));
    }
    const rebuilt = createStoredSearchIndex(
      catalog.snapshot.revision,
      documents,
    );
    try {
      await this.writeSearchIndex(profileId, catalog.generation, rebuilt);
    } catch (error) {
      throw new DerivedRecordRecoveryError("search index", error);
    }
    return rebuilt;
  }

  private async ensureThumbnails(
    profileId: string,
    catalog: StoredGenerationCatalog,
  ): Promise<void> {
    for (const entry of catalog.snapshot.entries) {
      if (entry.type !== "image" && entry.type !== "file") continue;
      const thumbnailRevision = getOwn(catalog.thumbnailRevisions, entry.id);
      if (entry.type === "file" && !thumbnailRevision) continue;
      if (!thumbnailRevision) {
        throw new Error(`Missing thumbnail reference for ${entry.id}`);
      }
      const payloadRevision = getOwn(catalog.payloadRevisions, entry.id);
      const payload = payloadRevision
        ? await this.readPayload(profileId, entry.id, payloadRevision)
        : null;
      if (!payload) throw new Error(`Missing image payload for ${entry.id}`);

      const existing = await this.readThumbnail(
        profileId,
        entry.id,
        thumbnailRevision,
      ).catch(() => null);
      let mediaRevision = getOwn(catalog.thumbnailMediaRevisions, entry.id);
      if (mediaRevision === undefined && existing) {
        mediaRevision = existing.mediaRevision;
        setOwn(catalog.thumbnailMediaRevisions, entry.id, mediaRevision);
      }
      if (
        existing &&
        mediaRevision !== undefined &&
        this.isValidThumbnail(existing, payload, mediaRevision)
      ) {
        continue;
      }

      mediaRevision ??= catalog.snapshot.mediaRevision;
      setOwn(catalog.thumbnailMediaRevisions, entry.id, mediaRevision);
      try {
        await this.writeThumbnail(
          profileId,
          entry.id,
          thumbnailRevision,
          await this.createThumbnail(payload, mediaRevision),
        );
      } catch (error) {
        // Referenced files may have disappeared or belong to a different sync peer.
        // Preserve history and its metadata when a local file rendition cannot rebuild.
        if (entry.type === "file") continue;
        throw new DerivedRecordRecoveryError(
          `thumbnail for ${entry.id}`,
          error,
        );
      }
    }
  }

  private async updateSearchIndex(
    state: RepositoryState,
    catalog: StoredGenerationCatalog,
    pendingPayloads: Map<string, HistoryPayload>,
  ): Promise<StoredSearchIndex> {
    const previous = new Map(
      state.loaded.searchIndex.documents.map((document) => [
        document.id,
        document,
      ]),
    );
    const documents: StoredSearchDocument[] = [];
    for (const [order, entry] of catalog.snapshot.entries.entries()) {
      let payload = pendingPayloads.get(entry.id) || null;
      const prior = previous.get(entry.id);
      const revision = getOwn(catalog.payloadRevisions, entry.id);
      const previousRevision = getOwn(
        state.loaded.catalog.payloadRevisions,
        entry.id,
      );
      if (!payload && (!prior || revision !== previousRevision)) {
        payload = revision
          ? await this.readPayload(state.profileId, entry.id, revision)
          : null;
      }
      documents.push(
        prior && !payload
          ? {
              ...prior,
              fullText: entry.type === "image" ? entry.ocrText || "" : prior.fullText,
              metadataText: metadataText(entry),
              preview: entry.preview,
              isPinned: entry.isPinned,
              timestamp: entry.timestamp,
              order,
            }
          : toSearchDocument(entry, payload, order),
      );
    }
    return createStoredSearchIndex(catalog.snapshot.revision, documents);
  }

  private async readWorkingPayload(
    profileId: string,
    catalog: StoredGenerationCatalog,
    pending: Map<string, HistoryPayload>,
    id: string,
  ): Promise<HistoryPayload | null> {
    const value = pending.get(id);
    if (value) return value;
    const revision = getOwn(catalog.payloadRevisions, id);
    return revision ? this.readPayload(profileId, id, revision) : null;
  }

  private objectSegment(
    recordType: "clip" | "thumbnail" | "link-preview",
    id: string,
  ): string {
    return this.cryptoProfile?.mode === "encrypted"
      ? repositoryStorageSegment(recordType, id)
      : id;
  }

  private async readPayload(
    profileId: string,
    id: string,
    revision: string,
  ): Promise<HistoryPayload | null> {
    try {
      const body = await this.decodeRecord<HistoryPayload>(
        await readFile(
          this.layout.clipObject(this.objectSegment("clip", id), revision),
        ),
        profileId,
        "clip",
        id,
        revision,
      );
      return parsePayload(body, id);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private async writePayload(
    profileId: string,
    id: string,
    revision: string,
    payload: HistoryPayload,
  ): Promise<void> {
    await writeAtomicFile(
      this.layout.clipObject(this.objectSegment("clip", id), revision),
      await this.encodeRecord(profileId, "clip", id, revision, payload),
    );
  }

  private async createThumbnail(
    payload: HistoryPayload,
    mediaRevision: number,
  ): Promise<HistoryThumbnail> {
    const generator = this.thumbnailGenerator;
    if (!generator) {
      throw new Error("A thumbnail generator is required for image history");
    }
    const thumbnail = parseThumbnail(
      await generator.generate(clone(payload), mediaRevision),
      payload.id,
    );
    if (!this.isValidThumbnail(thumbnail, payload, mediaRevision)) {
      throw new Error(`Invalid derived thumbnail for ${payload.id}`);
    }
    return thumbnail;
  }

  private isValidThumbnail(
    thumbnail: HistoryThumbnail,
    payload: HistoryPayload,
    mediaRevision: number,
  ): boolean {
    const generator = this.thumbnailGenerator;
    const actualByteLength = Buffer.byteLength(thumbnail.dataUrl, "utf8");
    const maxBytes = generator?.maxBytes ?? DEFAULT_DESKTOP_THUMBNAIL_MAX_BYTES;
    return (
      thumbnail.mediaRevision === mediaRevision &&
      thumbnail.dataUrl !== payload.content &&
      thumbnail.byteLength === actualByteLength &&
      actualByteLength <= maxBytes &&
      isPositiveInteger(thumbnail.width) &&
      isPositiveInteger(thumbnail.height) &&
      (!generator ||
        (thumbnail.width <= generator.maxWidth &&
          thumbnail.height <= generator.maxHeight))
    );
  }

  private async readThumbnail(
    profileId: string,
    id: string,
    revision: string,
  ): Promise<HistoryThumbnail | null> {
    try {
      const body = await this.decodeRecord<HistoryThumbnail>(
        await readFile(
          this.layout.thumbnailObject(
            this.objectSegment("thumbnail", id),
            revision,
          ),
        ),
        profileId,
        "thumbnail",
        id,
        revision,
      );
      return parseThumbnail(body, id);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private async writeThumbnail(
    profileId: string,
    id: string,
    revision: string,
    thumbnail: HistoryThumbnail,
  ): Promise<void> {
    await writeAtomicFile(
      this.layout.thumbnailObject(
        this.objectSegment("thumbnail", id),
        revision,
      ),
      await this.encodeRecord(profileId, "thumbnail", id, revision, thumbnail),
    );
  }
  private async readLinkPreview(
    profileId: string,
    id: string,
    revision: string,
    clipUrl: string,
  ): Promise<LinkPreview | null> {
    try {
      const body = await this.decodeRecord<LinkPreview>(
        await readFile(
          this.layout.linkPreviewObject(
            this.objectSegment("link-preview", id),
            revision,
          ),
        ),
        profileId,
        "link-preview",
        id,
        revision,
      );
      return parseSavedLinkPreview(body, clipUrl);
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  private async writeLinkPreview(
    profileId: string,
    id: string,
    revision: string,
    preview: LinkPreview,
  ): Promise<void> {
    const parsed = parseSavedLinkPreview(preview);
    if (!parsed) throw new Error(`Invalid saved link preview for ${id}`);
    await writeAtomicFile(
      this.layout.linkPreviewObject(
        this.objectSegment("link-preview", id),
        revision,
      ),
      await this.encodeRecord(profileId, "link-preview", id, revision, parsed),
    );
  }

  private async writeSearchIndex(
    profileId: string,
    generation: string,
    index: StoredSearchIndex,
  ): Promise<void> {
    await writeAtomicFile(
      this.layout.derivedIndex(TRIGRAM_ENGINE_VERSION, generation),
      await this.encodeRecord(
        profileId,
        "search-index",
        TRIGRAM_ENGINE_VERSION,
        generation,
        index,
      ),
    );
  }

  private createLocalOperation(
    kind: SyncOperationKind,
    targetId: string,
    body: unknown,
    revisionVector: RevisionVector,
  ): SyncOperation {
    const actorId = this.configuredActorId;
    const now = this.now();
    if (!isFiniteNonNegative(now)) {
      throw new Error("Repository clock must be finite and non-negative");
    }
    const observed = Object.values(revisionVector);
    const maximumObservedWallTime = observed.reduce(
      (maximum, clock) => Math.max(maximum, clock.wallTime),
      -1,
    );
    const wallTime = Math.max(now, maximumObservedWallTime);
    const counter =
      wallTime > maximumObservedWallTime
        ? 0
        : observed.reduce(
            (maximum, clock) =>
              clock.wallTime === wallTime
                ? Math.max(maximum, clock.counter)
                : maximum,
            -1,
          ) + 1;
    if (!Number.isSafeInteger(counter)) {
      throw new Error("Repository clock counter is exhausted");
    }
    const clock = { wallTime, counter, actorId };
    setOwn(revisionVector, actorId, { wallTime, counter });
    return {
      schemaVersion: 1,
      operationId: this.createId(),
      actorId,
      clock,
      kind,
      targetId,
      encryptedBody: { mode: "none", body: clone(body) },
    };
  }

  private async nextGenerationId(): Promise<string> {
    let maximum = 0n;
    for (const name of await listDirectories(this.layout.generations)) {
      if (!isCanonicalGenerationDirectory(name)) continue;
      const sequence = BigInt(name.slice("generation-".length));
      if (sequence > maximum) maximum = sequence;
    }
    const next = `generation-${maximum + 1n}`;
    if (!isCanonicalGenerationDirectory(next)) {
      throw new Error("Repository generation sequence is exhausted");
    }
    return next;
  }

  private noopCommit(reason: HistoryMutation["reason"]): DesktopCommit {
    const state = this.activeState();
    return {
      generation: state.generation,
      revision: state.loaded.catalog.snapshot.revision,
      mutation: {
        revision: state.loaded.catalog.snapshot.revision,
        reason,
        ids: [],
      },
      operations: [],
    };
  }

  private snapshot(): DesktopRepositorySnapshot {
    const state = this.activeState();
    return {
      generation: state.generation,
      revision: state.loaded.catalog.snapshot.revision,
      revisionVector: clone(state.revisionVector),
    };
  }

  private activeState(): RepositoryState {
    if (!this.state) throw new Error("Desktop history repository is not open");
    if (this.cryptoProfile?.locked) {
      throw new ProfileCryptoError(
        "PROFILE_LOCKED",
        "Encrypted profile is locked; plaintext repository state is unavailable",
      );
    }
    return this.state;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation, operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private injectCrash(
    point: NonNullable<DesktopHistoryRepositoryOptions["failPoint"]>,
  ): void {
    this.onFailPoint?.(point);
    if (!this.failPointConsumed && this.failPoint === point) {
      this.failPointConsumed = true;
      throw new Error(`injected crash at ${point}`);
    }
  }

  private async ensureLayout(): Promise<void> {
    await Promise.all(
      [
        this.layout.root,
        this.layout.generations,
        this.layout.clipObjects,
        this.layout.thumbnailObjects,
        this.layout.linkPreviewObjects,
        this.layout.derivedSearch,
        this.layout.transactions,
        this.layout.mailboxIncoming,
        this.layout.mailboxOutgoing,
        this.layout.mailboxAck,
        this.layout.mailboxDeadLetter,
        this.layout.recovery,
      ].map((path) => ensureDurableDirectory(path)),
    );
  }

  private async resolveProfileId(generation: string): Promise<string> {
    const value = await readJson(this.layout.generation(generation).catalog);
    const record = asRecord(value);
    const authentication =
      asRecord(record?.authentication) || asRecord(record?.aad);
    const profileId = parseOpaqueIdentifier(authentication?.profileId);
    if (!profileId) throw new Error("Cannot determine repository profile id");
    return profileId;
  }
  private async resolvePreviousGeneration(
    generation: string,
  ): Promise<string | null> {
    const generationLayout = this.layout.generation(generation);
    const marker = parseCommitMarker(
      await readOptionalJson(generationLayout.commit),
      generation,
    );

    try {
      const catalogBytes = await readFile(generationLayout.catalog);
      const catalogValue = parseJsonBytes(catalogBytes);
      const catalogRecord = asRecord(catalogValue);
      const authentication =
        asRecord(catalogRecord?.authentication) || asRecord(catalogRecord?.aad);
      const profileId = parseOpaqueIdentifier(authentication?.profileId);
      if (!profileId) return marker?.previousGeneration ?? null;
      const catalogBody = await this.decodeRecord<StoredGenerationCatalog>(
        catalogBytes,
        profileId,
        "catalog",
        RECORD_ID_CATALOG,
        generation,
      );
      const previousGeneration = parseStoredCatalog(catalogBody, generation)
        .catalog.previousGeneration;
      if (marker) {
        assertDigest(marker.files.catalog, catalogBytes, "catalog");
        if (marker.previousGeneration !== previousGeneration) return null;
      }
      return previousGeneration;
    } catch (error) {
      if (isOperationalFileSystemError(error)) throw error;
      return marker?.previousGeneration ?? null;
    }
  }

  private assertConfiguredProfile(profileId: string): void {
    if (this.configuredProfileId && this.configuredProfileId !== profileId) {
      throw new Error("Configured profile does not match repository profile");
    }
    this.assertCryptoProfile(profileId);
  }

  private async recordAndRepairRecovery(
    reason: string,
    currentGeneration: string | null,
    selectedGeneration: string,
    error: unknown,
  ): Promise<void> {
    const state = this.activeState();
    this.injectCrash("recovery-repair");
    const recoveryId = `${this.now()}-${reason}-${randomUUID()}`;
    const archivedManifest = await quarantineManifest(this.layout, recoveryId);
    const journals = await quarantineTransactionJournals(
      this.layout,
      recoveryId,
    );
    await recordRecovery(
      this.layout,
      {
        reason,
        context: {
          currentGeneration,
          selectedGeneration,
          error:
            this.cryptoProfile?.mode === "encrypted"
              ? "encrypted repository validation failed"
              : errorMessage(error),
          archivedManifest: recoveryPathBasename(archivedManifest),
          quarantinedJournals: journals.map(recoveryPathBasename),
        },
      },
      this.now(),
    );
    await writeAtomicJson(
      this.layout.manifest,
      createManifest(
        state.profileId,
        state.generation,
        state.revisionVector,
        this.cryptoProfile,
      ),
    );
    await writeAtomicFile(
      this.layout.current,
      Buffer.from(`${state.generation}\n`, "utf8"),
    );
  }
  private async readOperation(
    reference: StoredGenerationCatalog["operationLog"][number],
  ): Promise<SyncOperation> {
    const storageId = reference.storageId || reference.operationId;
    const path = this.layout.outgoingOperation(storageId);
    let value: unknown;
    if (this.cryptoProfile?.mode === "encrypted") {
      value = await this.cryptoProfile.decodeMailbox(
        await readFile(path),
        "mailbox-operation",
        storageId,
      );
    } else {
      value = await readJson(path);
    }
    const operation = parseSyncOperation(value);
    if (
      !operation ||
      operation.operationId !== reference.operationId ||
      operation.actorId !== reference.actorId ||
      !isDeepStrictEqual(operation.clock, reference.clock)
    ) {
      throw new Error(`Invalid stored sync operation ${reference.operationId}`);
    }
    return operation;
  }

  private async persistOperation(
    operation: SyncOperation,
    storageId?: string,
  ): Promise<void> {
    const atRestId = storageId || operation.operationId;
    const path = this.layout.outgoingOperation(atRestId);
    if (this.cryptoProfile?.mode === "encrypted") {
      const existing = await readOptionalBytes(path);
      if (existing !== null) {
        const parsed = parseSyncOperation(
          await this.cryptoProfile.decodeMailbox(
            existing,
            "mailbox-operation",
            atRestId,
          ),
        );
        if (!parsed || !isDeepStrictEqual(parsed, operation)) {
          throw new Error(
            `Stored sync operation collision for ${operation.operationId}`,
          );
        }
        return;
      }
      await writeAtomicFile(
        path,
        await this.cryptoProfile.encodeMailbox(
          "mailbox-operation",
          atRestId,
          operation,
        ),
      );
      return;
    }
    const existing = await readOptionalJson(path);
    if (existing !== null) {
      const parsed = parseSyncOperation(existing);
      if (!parsed || !isDeepStrictEqual(parsed, operation)) {
        throw new Error(
          `Stored sync operation collision for ${operation.operationId}`,
        );
      }
      return;
    }
    await writeAtomicJson(path, operation);
  }
  private assignOperationStorageIds(
    catalog: StoredGenerationCatalog,
    operations: readonly SyncOperation[],
  ): void {
    if (this.cryptoProfile?.mode !== "encrypted") return;
    for (const operation of operations) {
      const reference = catalog.operationLog.find(
        ({ operationId }) => operationId === operation.operationId,
      );
      if (!reference) {
        throw new Error(`Missing operation reference ${operation.operationId}`);
      }
      reference.storageId ||= this.createMailboxStorageId();
    }
  }

  private async pruneGenerations(currentGeneration: string): Promise<void> {
    const retained = new Set<string>();
    let generation: string | null = currentGeneration;
    while (generation && retained.size < 3) {
      retained.add(generation);
      generation = await this.resolvePreviousGeneration(generation);
    }

    for (const candidate of await listDirectories(this.layout.generations)) {
      if (
        !isCanonicalGenerationDirectory(candidate) ||
        retained.has(candidate)
      ) {
        continue;
      }
      await rm(this.layout.generation(candidate).root, {
        recursive: true,
        force: true,
      });
      await unlink(
        this.layout.derivedIndex(TRIGRAM_ENGINE_VERSION, candidate),
      ).catch((error) => {
        if (!isMissing(error)) throw error;
      });
    }
  }

  private async pruneLinkPreviewObjects(): Promise<void> {
    const { catalog } = this.activeState().loaded;
    const retained = new Set<string>();
    const retain = (id: string, revision: string): void => {
      retained.add(
        this.layout.linkPreviewObject(
          this.objectSegment("link-preview", id),
          revision,
        ),
      );
    };
    for (const [id, revision] of Object.entries(
      catalog.linkPreviewRevisions,
    )) {
      retain(id, revision);
    }

    for (const segment of await listDirectories(this.layout.linkPreviewObjects)) {
      const directory = join(this.layout.linkPreviewObjects, segment);
      for (const file of await listFiles(directory)) {
        const path = join(directory, file);
        if (retained.has(path)) continue;
        await unlink(path).catch((error) => {
          if (!isMissing(error)) throw error;
        });
      }
      if ((await listFiles(directory)).length === 0) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
  private async recoverIncompleteBootstrap(
    current: string | null,
    manifest: RepositoryManifest | null,
    generationNames: string[],
    currentError: unknown,
  ): Promise<boolean> {
    const generation = "generation-1";
    if (
      (current && isGenerationId(current)) ||
      generationNames.length !== 1 ||
      generationNames[0] !== generation ||
      (manifest !== null && manifest.committedGeneration !== generation)
    ) {
      return false;
    }
    const marker = parseCommitMarker(
      await readOptionalJson(this.layout.generation(generation).commit),
      generation,
    );
    if (marker) return false;

    const profileId =
      manifest?.profileId || this.configuredProfileId || randomUUID();
    this.assertConfiguredProfile(profileId);
    const recoveryId = `${this.now()}-incomplete-bootstrap-${randomUUID()}`;
    const archivedManifest = await quarantineManifest(this.layout, recoveryId);
    const journals = await quarantineTransactionJournals(
      this.layout,
      recoveryId,
    );
    await recordRecovery(
      this.layout,
      {
        reason: "incomplete-bootstrap",
        context: {
          currentGeneration: current,
          selectedGeneration: generation,
          error:
            this.cryptoProfile?.mode === "encrypted"
              ? "encrypted repository validation failed"
              : errorMessage(currentError),
          archivedManifest: recoveryPathBasename(archivedManifest),
          quarantinedJournals: journals.map(recoveryPathBasename),
        },
      },
      this.now(),
    );
    await this.initializeEmptyRepository(profileId);
    return true;
  }
}

async function sealMigrationOperation(crypto: ProfileCryptoService, operation: SyncOperation): Promise<SyncOperation> {
  if (operation.encryptedBody.mode !== "none") throw new Error("Plain profile contains an encrypted sync operation");
  return {
    ...operation,
    encryptedBody: await crypto.encryptSyncBody({
      kind: operation.kind,
      targetId: operation.targetId,
      body: operation.encryptedBody.body,
    }),
  };
}

function createEnvelope<T>(
  profileId: string,
  recordType: RepositoryRecordType,
  recordId: string,
  objectRevision: string,
  body: T,
): PlainRepositoryEnvelope<T> {
  return {
    schemaVersion: DESKTOP_REPOSITORY_ENVELOPE_SCHEMA_VERSION,
    mode: "none",
    authentication: {
      profileId,
      recordType,
      recordId,
      objectRevision,
    },
    body,
  };
}

function parseEnvelope(
  value: unknown,
  profileId: string,
  recordType: RepositoryRecordType,
  recordId: string,
  objectRevision: string,
): PlainRepositoryEnvelope<unknown> {
  const record = asRecord(value);
  const authentication = asRecord(record?.authentication);
  if (
    record?.schemaVersion !== DESKTOP_REPOSITORY_ENVELOPE_SCHEMA_VERSION ||
    record.mode !== "none" ||
    !Object.prototype.hasOwnProperty.call(record, "body") ||
    authentication?.profileId !== profileId ||
    authentication.recordType !== recordType ||
    authentication.recordId !== recordId ||
    authentication.objectRevision !== objectRevision
  ) {
    throw new Error(
      `Invalid ${recordType} authentication metadata for ${recordId}`,
    );
  }
  return record as unknown as PlainRepositoryEnvelope<unknown>;
}

function parseStoredCatalog(
  value: unknown,
  generation: string,
): { catalog: StoredGenerationCatalog; embeddedOperations: SyncOperation[] } {
  const record = asRecord(value);
  const snapshot = parseCatalogSnapshot(record?.snapshot);
  const fieldValues =
    record && !hasOwn(record, "fieldValues")
      ? Object.create(null)
      : record?.fieldValues;
  const thumbnailMediaRevisions =
    record && !hasOwn(record, "thumbnailMediaRevisions")
      ? Object.create(null)
      : record?.thumbnailMediaRevisions;
  const linkPreviewRevisions =
    record && !hasOwn(record, "linkPreviewRevisions")
      ? Object.create(null)
      : record?.linkPreviewRevisions;
  if (
    !record ||
    record.generation !== generation ||
    !snapshot ||
    !(
      record.previousGeneration === null ||
      isGenerationId(record.previousGeneration)
    ) ||
    !isStringRecord(record.payloadRevisions) ||
    !isStringRecord(record.thumbnailRevisions) ||
    !isStringRecord(linkPreviewRevisions) ||
    !isStoredTombstoneRecord(record.undoTombstones) ||
    !Array.isArray(record.appliedOperationIds) ||
    !record.appliedOperationIds.every(isNonEmptyString) ||
    new Set(record.appliedOperationIds).size !==
      record.appliedOperationIds.length ||
    !Array.isArray(record.operationLog) ||
    !isClockRecord(record.fieldClocks) ||
    !isFieldValueRecord(fieldValues) ||
    !isNonNegativeIntegerRecord(thumbnailMediaRevisions)
  ) {
    throw new Error(`Invalid catalog generation ${generation}`);
  }

  const operationLog: StoredGenerationCatalog["operationLog"] = [];
  const embeddedOperations: SyncOperation[] = [];
  for (const candidate of record.operationLog) {
    const embedded = parseSyncOperation(candidate);
    if (embedded) {
      embeddedOperations.push(embedded);
      operationLog.push({
        operationId: embedded.operationId,
        actorId: embedded.actorId,
        clock: clone(embedded.clock),
      });
      continue;
    }

    const reference = asRecord(candidate);
    const clock = asRecord(reference?.clock);
    const operationId = parseOpaqueIdentifier(reference?.operationId);
    const actorId = parseOpaqueIdentifier(reference?.actorId);
    const storageId = parseOpaqueIdentifier(reference?.storageId);
    if (
      !operationId ||
      !actorId ||
      (reference?.storageId !== undefined && !storageId) ||
      !clock ||
      !isFiniteNonNegative(clock.wallTime) ||
      !isNonNegativeInteger(clock.counter) ||
      clock.actorId !== actorId
    ) {
      throw new Error(`Invalid operation log in ${generation}`);
    }
    operationLog.push({
      operationId,
      actorId,
      clock: { wallTime: clock.wallTime, counter: clock.counter, actorId },
      ...(storageId ? { storageId } : {}),
    });
  }
  const referencedOperationIds = new Set(
    operationLog.map(({ operationId }) => operationId),
  );
  if (
    referencedOperationIds.size !== operationLog.length ||
    referencedOperationIds.size !== record.appliedOperationIds.length ||
    record.appliedOperationIds.some(
      (operationId: string) => !referencedOperationIds.has(operationId),
    )
  ) {
    throw new Error(`Invalid operation references in ${generation}`);
  }

  const ids = new Set(snapshot.entries.map(({ id }) => id));
  const snippetTags = snapshot.entries.flatMap(({ snippetTag }) =>
    snippetTag === undefined ? [] : [snippetTag],
  );
  if (
    ids.size !== snapshot.entries.length ||
    Object.keys(record.payloadRevisions).some((id) => !ids.has(id)) ||
    Object.keys(record.thumbnailRevisions).some((id) => !ids.has(id)) ||
    Object.keys(thumbnailMediaRevisions).some(
      (id) => !hasOwn(record.thumbnailRevisions, id),
    ) ||
    Object.keys(linkPreviewRevisions).some((id) => {
      const entry = snapshot.entries.find((candidate) => candidate.id === id);
      return !entry || entry.type !== "link";
    }) ||
    Object.keys(fieldValues).some((key) => !hasOwn(record.fieldClocks, key)) ||
    new Set(snippetTags).size !== snippetTags.length
  ) {
    throw new Error(`Catalog object references do not match ${generation}`);
  }
  const sorted = clone(snapshot.entries);
  sortEntries(sorted);
  if (!isDeepStrictEqual(sorted, snapshot.entries)) {
    throw new Error(`Catalog ordering is not deterministic in ${generation}`);
  }
  return {
    catalog: {
      generation,
      previousGeneration: record.previousGeneration,
      snapshot,
      payloadRevisions: clone(record.payloadRevisions),
      thumbnailRevisions: clone(record.thumbnailRevisions),
      thumbnailMediaRevisions: clone(thumbnailMediaRevisions),
      linkPreviewRevisions: clone(linkPreviewRevisions),
      undoTombstones: clone(record.undoTombstones),
      appliedOperationIds: [...record.appliedOperationIds],
      operationLog,
      fieldClocks: clone(record.fieldClocks),
      fieldValues: clone(fieldValues),
    },
    embeddedOperations,
  };
}

function parseCatalogSnapshot(value: unknown): HistoryCatalogSnapshot | null {
  const record = asRecord(value);
  if (
    record?.schemaVersion !== HISTORY_CATALOG_SCHEMA_VERSION ||
    !isNonNegativeInteger(record.revision) ||
    !isNonNegativeInteger(record.mediaRevision) ||
    !Array.isArray(record.entries)
  ) {
    return null;
  }
  const entries = record.entries.map(parseCatalogEntry);
  if (entries.some((entry) => !entry)) return null;
  return {
    schemaVersion: HISTORY_CATALOG_SCHEMA_VERSION,
    revision: record.revision,
    mediaRevision: record.mediaRevision,
    entries: entries as HistoryCatalogEntry[],
  };
}

function parseCatalogEntry(value: unknown): HistoryCatalogEntry | null {
  const record = asRecord(value);
  if (
    !record ||
    !isNonEmptyString(record.id) ||
    (record.positionId !== undefined && !isHistoryPositionId(record.positionId)) ||
    !isFiniteNonNegative(record.timestamp) ||
    !isClipboardType(record.type) ||
    typeof record.isPinned !== "boolean" ||
    (record.source !== "extension" && record.source !== "desktop") ||
    typeof record.preview !== "string" ||
    typeof record.hasPayload !== "boolean" ||
    !["missing", "pending", "ready", "failed"].includes(
      String(record.thumbnailState),
    ) ||
    (record.language !== undefined && typeof record.language !== "string") ||
    (record.customCategory !== undefined &&
      typeof record.customCategory !== "string") ||
    (record.exclusiveCategory !== undefined &&
      typeof record.exclusiveCategory !== "string") ||
    (record.thumbnailRetryAt !== undefined &&
      !isFiniteNonNegative(record.thumbnailRetryAt)) ||
    !isSourceContext(record.sourceContext) ||
    (record.ocrText !== undefined &&
      (record.type !== "image" || !isOcrText(record.ocrText))) ||
    (record.type === "file"
      ? !isFileEntries(record.files)
      : record.files !== undefined) ||
    (record.sourceApp !== undefined && !isSourceApp(record.sourceApp)) ||
    (record.snippetTag !== undefined &&
      normalizeSnippetTag(record.snippetTag) !== record.snippetTag)
  ) {
    return null;
  }
  return clone(record) as unknown as HistoryCatalogEntry;
}

function parseSharedSettings(value: unknown): SharedSettings {
  const defaults = defaultSharedSettings();
  const parsed = mergeSharedSettings(defaults, value);
  // Generations written before a later field existed omit it: the default
  // fills it, while every stored field must still be valid as written.
  const stored = asRecord(value);
  const expected: unknown = stored ? { ...stored } : value;
  if (stored) {
    for (const field of LATER_SHARED_SETTING_FIELDS) {
      if (!Object.hasOwn(stored, field))
        (expected as Record<string, unknown>)[field] = parsed[field];
    }
  }
  if (!isDeepStrictEqual(parsed, expected)) {
    throw new Error("Invalid shared settings envelope");
  }
  return parsed;
}

function parseQuickSlots(
  value: unknown,
  snapshot: HistoryCatalogSnapshot,
): QuickSlot[] {
  if (!Array.isArray(value)) throw new Error("Invalid Quick Slot envelope");
  const validIds = new Set(snapshot.entries.map(({ id }) => id));
  const slots = new Set<number>();
  const itemIds = new Set<string>();
  const parsed: QuickSlot[] = [];
  for (const candidate of value) {
    const record = asRecord(candidate);
    if (
      !record ||
      !isQuickSlotNumber(record.slot) ||
      !isQuickSlotItemId(record.itemId) ||
      slots.has(record.slot) ||
      itemIds.has(record.itemId) ||
      !validIds.has(record.itemId)
    ) {
      throw new Error("Invalid Quick Slot record");
    }
    slots.add(record.slot);
    itemIds.add(record.itemId);
    parsed.push({ slot: record.slot, itemId: record.itemId });
  }
  parsed.sort((left, right) => left.slot - right.slot);
  if (!isDeepStrictEqual(parsed, value)) {
    throw new Error("Quick Slots are not deterministically ordered");
  }
  return parsed;
}

function parseSearchIndex(
  value: unknown,
  snapshot: HistoryCatalogSnapshot,
  requireDigest = true,
): StoredSearchIndex | null {
  const record = asRecord(value);
  if (
    record?.version !== TRIGRAM_ENGINE_VERSION ||
    record.revision !== snapshot.revision ||
    !Array.isArray(record.documents) ||
    record.documents.length !== snapshot.entries.length
  ) {
    return null;
  }
  const documents: StoredSearchDocument[] = [];
  for (const [order, candidate] of record.documents.entries()) {
    const document = asRecord(candidate);
    const entry = snapshot.entries[order];
    if (
      !document ||
      !entry ||
      document.id !== entry.id ||
      typeof document.fullText !== "string" ||
      (entry.type === "image" && document.fullText !== (entry.ocrText || "")) ||
      document.metadataText !== metadataText(entry) ||
      document.preview !== entry.preview ||
      document.isPinned !== entry.isPinned ||
      document.timestamp !== entry.timestamp ||
      document.order !== order
    ) {
      return null;
    }
    documents.push(clone(document) as unknown as StoredSearchDocument);
  }
  const documentsDigest = searchDocumentsDigest(documents);
  if (requireDigest && record.documentsDigest !== documentsDigest) return null;
  return {
    version: TRIGRAM_ENGINE_VERSION,
    revision: record.revision,
    documents,
    documentsDigest,
  };
}

function createStoredSearchIndex(
  revision: number,
  documents: StoredSearchDocument[],
): StoredSearchIndex {
  return {
    version: TRIGRAM_ENGINE_VERSION,
    revision,
    documents,
    documentsDigest: searchDocumentsDigest(documents),
  };
}

function searchDocumentsDigest(
  documents: readonly StoredSearchDocument[],
): string {
  return createHashHex(encodeJson(documents));
}

function parsePayload(value: unknown, id: string): HistoryPayload {
  const record = asRecord(value);
  if (
    record?.id !== id ||
    !isClipboardType(record.type) ||
    typeof record.content !== "string" ||
    (record.type === "file"
      ? !isFileEntries(record.files) ||
        record.content !==
          record.files.map(({ path }) => path).join("\n")
      : record.files !== undefined)
  ) {
    throw new Error(`Invalid clip payload for ${id}`);
  }
  return record.type === "file"
    ? { id, type: record.type, content: record.content, files: clone(record.files) }
    : { id, type: record.type, content: record.content };
}

function parseThumbnail(value: unknown, id: string): HistoryThumbnail {
  const record = asRecord(value);
  if (
    record?.id !== id ||
    typeof record.dataUrl !== "string" ||
    !isFiniteNonNegative(record.width) ||
    !isFiniteNonNegative(record.height) ||
    (record.format !== "image/webp" && record.format !== "image/png") ||
    !isNonNegativeInteger(record.byteLength) ||
    !isNonNegativeInteger(record.mediaRevision)
  ) {
    throw new Error(`Invalid thumbnail payload for ${id}`);
  }
  return clone(record) as unknown as HistoryThumbnail;
}

function parseManifest(value: unknown): RepositoryManifest | null {
  const record = asRecord(value);
  if (
    !record ||
    record.schemaVersion !== DESKTOP_REPOSITORY_SCHEMA_VERSION ||
    !isNonEmptyString(record.profileId) ||
    !isGenerationId(record.committedGeneration) ||
    !isRevisionVector(record.revisionVector)
  ) {
    return null;
  }
  if (hasExactOwnKeys(record, LEGACY_PLAIN_MANIFEST_FIELDS)) {
    return {
      schemaVersion: DESKTOP_REPOSITORY_SCHEMA_VERSION,
      profileId: record.profileId,
      committedGeneration: record.committedGeneration,
      revisionVector: clone(record.revisionVector) as RevisionVector,
      cipherSuite: "none",
      kdf: null,
      keyVersion: 0,
      wrappingSlots: [],
    };
  }
  const baseKeys = hasExactOwnKeys(record, REPOSITORY_MANIFEST_FIELDS);
  const encryptedKeys = hasExactOwnKeys(record, [
    ...REPOSITORY_MANIFEST_FIELDS,
    "mailboxKey",
  ]);
  if (!baseKeys && !encryptedKeys) return null;
  if (record.cipherSuite === "none") {
    if (
      !baseKeys ||
      record.kdf !== null ||
      record.keyVersion !== 0 ||
      !Array.isArray(record.wrappingSlots) ||
      record.wrappingSlots.length !== 0
    ) {
      return null;
    }
  } else if (
    !encryptedKeys ||
    record.cipherSuite !== "aes-256-gcm" ||
    !isProfileKdf(record.kdf) ||
    !isPositiveInteger(record.keyVersion) ||
    !isWrappingSlots(record.wrappingSlots) ||
    !isMailboxKey(record.mailboxKey)
  ) {
    return null;
  }
  return clone(record) as unknown as RepositoryManifest;
}

export function loadCryptoProfileMetadataFromManifest(
  value: unknown,
): CryptoProfileMetadata | null {
  const manifest = parseManifest(value);
  if (!manifest) return null;
  if (manifest.cipherSuite === "none") {
    return {
      schemaVersion: 1,
      profileId: manifest.profileId,
      mode: "plain",
      keyVersion: 0,
      kdf: { name: "PBKDF2-SHA-256", salt: "", iterations: 0 },
      wrappingSlots: [],
    };
  }
  if (!manifest.kdf) return null;
  if (
    !manifest.wrappingSlots.every(
      ({ wrappedKey }) => decodeBase64Url(wrappedKey) !== null,
    ) ||
    (manifest.mailboxKey !== undefined &&
      decodeBase64Url(manifest.mailboxKey.wrappedKey) === null)
  ) {
    return null;
  }
  return {
    schemaVersion: 1,
    profileId: manifest.profileId,
    mode: "encrypted",
    keyVersion: manifest.keyVersion,
    kdf: manifest.kdf,
    wrappingSlots: manifest.wrappingSlots,
    mailboxKey: manifest.mailboxKey,
  };
}

function parseCommitMarker(
  value: unknown,
  generation: string,
): GenerationCommitMarker | null {
  const record = asRecord(value);
  const files = asRecord(record?.files);
  const counts = asRecord(record?.counts);
  if (
    record?.schemaVersion !== DESKTOP_REPOSITORY_SCHEMA_VERSION ||
    record.generation !== generation ||
    !(
      record.previousGeneration === null ||
      isGenerationId(record.previousGeneration)
    ) ||
    !isNonNegativeInteger(record.revision) ||
    !isDigest(files?.catalog) ||
    !isDigest(files?.sharedSettings) ||
    !isDigest(files?.quickSlots) ||
    !isNonNegativeInteger(counts?.entries) ||
    !isNonNegativeInteger(counts?.payloads) ||
    !isNonNegativeInteger(counts?.thumbnails) ||
    (counts?.linkPreviews !== undefined &&
      !isNonNegativeInteger(counts.linkPreviews)) ||
    !isNonNegativeInteger(counts?.slots)
  ) {
    return null;
  }
  return clone(record) as unknown as GenerationCommitMarker;
}

function createManifest(
  profileId: string,
  generation: string,
  revisionVector: RevisionVector,
  cryptoProfile?: ProfileCryptoService | CryptoProfileMetadata,
): RepositoryManifest {
  const metadata =
    cryptoProfile instanceof ProfileCryptoService
      ? cryptoProfile.metadata
      : cryptoProfile;
  if (metadata?.mode === "encrypted") {
    return {
      schemaVersion: DESKTOP_REPOSITORY_SCHEMA_VERSION,
      profileId,
      committedGeneration: generation,
      revisionVector: clone(revisionVector),
      cipherSuite: "aes-256-gcm",
      kdf: clone(metadata.kdf),
      keyVersion: metadata.keyVersion,
      wrappingSlots: clone(metadata.wrappingSlots),
      mailboxKey: metadata.mailboxKey ? clone(metadata.mailboxKey) : undefined,
    };
  }
  return {
    schemaVersion: DESKTOP_REPOSITORY_SCHEMA_VERSION,
    profileId,
    committedGeneration: generation,
    revisionVector: clone(revisionVector),
    cipherSuite: "none",
    kdf: null,
    keyVersion: 0,
    wrappingSlots: [],
  };
}

function defaultSharedSettings(): SharedSettings {
  return splitUserSettings(createDefaultUserSettings()).shared;
}

function emptyCatalogSnapshot(): HistoryCatalogSnapshot {
  return {
    schemaVersion: HISTORY_CATALOG_SCHEMA_VERSION,
    revision: 0,
    mediaRevision: 0,
    entries: [],
  };
}

function toPayload(item: ClipboardItem): HistoryPayload {
  return item.files
    ? { id: item.id, type: item.type, content: item.content, files: clone(item.files) }
    : { id: item.id, type: item.type, content: item.content };
}

function materialize(
  entry: HistoryCatalogEntry,
  payload: HistoryPayload,
): ClipboardItem {
  return {
    id: entry.id,
    positionId: entry.positionId,
    timestamp: entry.timestamp,
    type: entry.type,
    content: payload.content,
    language: entry.language,
    isPinned: entry.isPinned,
    source: entry.source,
    searchableText: (entry.type === "image"
      ? entry.ocrText || ""
      : payload.content
    ).toLocaleLowerCase(),
    ocrText: entry.ocrText,
    files: clone(payload.files ?? entry.files),
    sourceApp: clone(entry.sourceApp),
    snippetTag: entry.snippetTag,
    customCategory: entry.customCategory,
    exclusiveCategory: entry.exclusiveCategory,
    sourceContext: entry.sourceContext ? clone(entry.sourceContext) : undefined,
  };
}

function toSearchDocument(
  entry: HistoryCatalogEntry,
  payload: HistoryPayload | null,
  order: number,
): StoredSearchDocument {
  return {
    id: entry.id,
    fullText:
      entry.type === "image" ? entry.ocrText || "" : payload?.content || "",
    metadataText: metadataText(entry),
    preview: entry.preview,
    isPinned: entry.isPinned,
    timestamp: entry.timestamp,
    order,
  };
}

function parseClipboardItem(value: unknown): ClipboardItem | null {
  try {
    assertClipboardItem(value);
    return clone(value);
  } catch {
    return null;
  }
}

function assertClipboardItem(value: unknown): asserts value is ClipboardItem {
  const record = asRecord(value);
  if (
    !record ||
    !isNonEmptyString(record.id) ||
    !isFiniteNonNegative(record.timestamp) ||
    !isClipboardType(record.type) ||
    typeof record.content !== "string" ||
    typeof record.isPinned !== "boolean" ||
    (record.source !== "extension" && record.source !== "desktop") ||
    (record.language !== undefined && typeof record.language !== "string") ||
    (record.searchableText !== undefined &&
      typeof record.searchableText !== "string") ||
    (record.customCategory !== undefined &&
      typeof record.customCategory !== "string") ||
    (record.exclusiveCategory !== undefined &&
      typeof record.exclusiveCategory !== "string") ||
    !isSourceContext(record.sourceContext) ||
    !hasValidClipFeatureFields(record)
  ) {
    throw new Error("Invalid clipboard item");
  }
}

function requireEntry(
  entries: HistoryCatalogEntry[],
  id: string,
): HistoryCatalogEntry {
  const entry = entries.find((candidate) => candidate.id === id);
  if (!entry) throw new Error("Clipboard item no longer exists");
  return entry;
}

function removeSlotsForItems(
  slots: QuickSlot[],
  itemIds: ReadonlySet<string>,
): void {
  for (let index = slots.length - 1; index >= 0; index -= 1) {
    if (itemIds.has(slots[index]!.itemId)) slots.splice(index, 1);
  }
}

function retainLiveTombstones(
  tombstones: Record<string, StoredUndoTombstone>,
  now: number,
): Record<string, StoredUndoTombstone> {
  return Object.fromEntries(
    Object.entries(tombstones).filter(([, value]) => value.expiresAt >= now),
  );
}

function mutationReason(
  commands: readonly DesktopHistoryCommand[],
  commandTypes: ReadonlySet<DesktopHistoryCommand["type"]>,
): HistoryMutation["reason"] {
  if (commandTypes.size !== 1) return "replace";
  switch (commands[0]!.type) {
    case "add":
      return "add";
    case "delete":
      return "delete";
    case "restore":
      return "restore";
    case "set-pinned":
      return "pin";
    case "set-language":
      return "update-language";
    case "set-ocr-text":
      return "update-ocr";
    case "set-snippet-tag":
      return "update-snippet";
    case "replace-content":
      return "replace-content";
    case "assign-slot":
    case "remove-slot":
      return "settings-change";
  }
}

function sortEntries(entries: HistoryCatalogEntry[]): void {
  entries.sort((left, right) => {
    const leftPosition = left.positionId ?? left.id;
    const rightPosition = right.positionId ?? right.id;
    return Number(right.isPinned) - Number(left.isPinned) ||
      right.timestamp - left.timestamp ||
      (leftPosition < rightPosition ? -1 : leftPosition > rightPosition ? 1 : 0) ||
      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  });
}

function contentClockKey(id: string): string {
  return `clip:${id}:content`;
}

function deleteClockKey(id: string): string {
  return `clip:${id}:delete`;
}

function pinClockKey(id: string): string {
  return `clip:${id}:pin`;
}

function languageClockKey(id: string): string {
  return `clip:${id}:language`;
}

function ocrClockKey(id: string): string {
  return `clip:${id}:ocr`;
}

function snippetClockKey(id: string): string {
  return `clip:${id}:snippet`;
}

function slotClockKey(slot: number): string {
  return `slot:${slot}`;
}

function settingClockKey(field: string): string {
  return `setting:${field}`;
}

function hasOwn(record: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function hasExactOwnKeys(
  record: object,
  expected: readonly PropertyKey[],
): boolean {
  const keys = Reflect.ownKeys(record);
  return (
    keys.length === expected.length &&
    expected.every((key) => hasOwn(record, key))
  );
}

function getOwn<T>(record: Record<string, T>, key: string): T | undefined {
  return hasOwn(record, key) ? record[key] : undefined;
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function deleteOwn<T>(record: Record<string, T>, key: string): void {
  if (hasOwn(record, key)) delete record[key];
}

function setFieldRegister(
  catalog: StoredGenerationCatalog,
  key: string,
  clock: HybridLogicalClock,
  value: unknown,
): void {
  setOwn(catalog.fieldClocks, key, clone(clock));
  setOwn(catalog.fieldValues, key, clone(value));
}

function migrateLegacyFieldValues(
  catalog: StoredGenerationCatalog,
  sharedSettings: SharedSettings,
  quickSlots: QuickSlot[],
): void {
  for (const entry of catalog.snapshot.entries) {
    const pinKey = pinClockKey(entry.id);
    if (hasOwn(catalog.fieldClocks, pinKey)) {
      setOwn(catalog.fieldValues, pinKey, entry.isPinned);
    }
    const languageKey = languageClockKey(entry.id);
    if (hasOwn(catalog.fieldClocks, languageKey)) {
      setOwn(catalog.fieldValues, languageKey, entry.language ?? null);
    }
  }
  for (let slot = 1; slot <= 9; slot += 1) {
    const key = slotClockKey(slot);
    if (!hasOwn(catalog.fieldClocks, key)) continue;
    const assignment = quickSlots.find((candidate) => candidate.slot === slot);
    setOwn(catalog.fieldValues, key, assignment?.itemId ?? null);
  }
  for (const [field, value] of Object.entries(sharedSettings)) {
    const key = settingClockKey(field);
    if (hasOwn(catalog.fieldClocks, key)) {
      setOwn(catalog.fieldValues, key, clone(value));
    }
  }
}

function applyItemFieldRegisters(
  catalog: StoredGenerationCatalog,
  item: ClipboardItem,
  initialClock: HybridLogicalClock,
): ClipboardItem {
  const result = clone(item);
  const pinKey = pinClockKey(item.id);
  const pinClock = getOwn(catalog.fieldClocks, pinKey);
  if (
    hasOwn(catalog.fieldValues, pinKey) &&
    pinClock &&
    isNewer(pinClock, initialClock)
  ) {
    result.isPinned = getOwn(catalog.fieldValues, pinKey) === true;
  } else {
    setFieldRegister(catalog, pinKey, initialClock, result.isPinned);
  }

  // Registers seed like the shared merge; OCR only materializes on images.
  const registers = [
    [languageClockKey(item.id), "language"],
    [snippetClockKey(item.id), "snippetTag"],
    [ocrClockKey(item.id), "ocrText"],
  ] as const;
  for (const [key, field] of registers) {
    const clock = getOwn(catalog.fieldClocks, key);
    if (
      hasOwn(catalog.fieldValues, key) &&
      clock &&
      isNewer(clock, initialClock)
    ) {
      const value = getOwn(catalog.fieldValues, key);
      result[field] =
        typeof value === "string" &&
        (field !== "ocrText" || result.type === "image")
          ? value
          : undefined;
    } else {
      setFieldRegister(catalog, key, initialClock, result[field] ?? null);
    }
  }
  return result;
}

/**
 * A snippet tag names one live clip: the newest tag register wins (shared
 * sync resolver), so any delivery order converges on the same holder.
 */
function resolveSnippetTags(
  catalog: StoredGenerationCatalog,
  changedIds: Set<string>,
): void {
  const tags = materializeSnippetTags(
    { clocks: catalog.fieldClocks, values: catalog.fieldValues },
    catalog.snapshot.entries,
  );
  for (const entry of catalog.snapshot.entries) {
    const effective = tags.get(entry.id);
    if (entry.snippetTag === effective) continue;
    entry.snippetTag = effective;
    changedIds.add(entry.id);
  }
}

/** Removes a clip from the live catalog without writing a delete register. */
function dropEntry(context: StagingContext, id: string): void {
  const { catalog } = context;
  const remaining = catalog.snapshot.entries.filter((entry) => entry.id !== id);
  if (remaining.length !== catalog.snapshot.entries.length) {
    context.changedIds.add(id);
  }
  catalog.snapshot.entries = remaining;
  deleteOwn(catalog.payloadRevisions, id);
  deleteOwn(catalog.thumbnailRevisions, id);
  deleteOwn(catalog.thumbnailMediaRevisions, id);
  deleteOwn(catalog.linkPreviewRevisions, id);
  context.payloads.delete(id);
  context.thumbnails.delete(id);
}

function rebuildQuickSlots(
  catalog: StoredGenerationCatalog,
  quickSlots: QuickSlot[],
): void {
  const liveIds = new Set(catalog.snapshot.entries.map(({ id }) => id));
  const candidates: Array<QuickSlot & { clock: HybridLogicalClock }> = [];
  for (let slot = 1; slot <= 9; slot += 1) {
    if (!isQuickSlotNumber(slot)) continue;
    const key = slotClockKey(slot);
    const assigned = getOwn(catalog.fieldValues, key);
    const clock = getOwn(catalog.fieldClocks, key);
    if (typeof assigned !== "string" || !clock) continue;
    // A slot holding an edited-away clip follows its live successor.
    const itemId = liveIds.has(assigned)
      ? assigned
      : replacementSuccessor(
          { clocks: catalog.fieldClocks, values: catalog.fieldValues },
          assigned,
          (id) => liveIds.has(id),
        );
    if (itemId) {
      candidates.push({ slot, itemId, clock });
    }
  }
  candidates.sort(
    (left, right) =>
      compareHybridLogicalClock(right.clock, left.clock) ||
      left.slot - right.slot,
  );

  quickSlots.splice(0, quickSlots.length);
  const assignedItems = new Set<string>();
  for (const candidate of candidates) {
    if (assignedItems.has(candidate.itemId)) continue;
    assignedItems.add(candidate.itemId);
    quickSlots.push({ slot: candidate.slot, itemId: candidate.itemId });
  }
  quickSlots.sort((left, right) => left.slot - right.slot);
}

function isNewer(
  incoming: HybridLogicalClock,
  current: HybridLogicalClock | undefined,
): boolean {
  return !current || compareHybridLogicalClock(incoming, current) > 0;
}

function isClockAfterVector(
  clock: HybridLogicalClock,
  vector: RevisionVector,
): boolean {
  const known = getOwn(vector, clock.actorId);
  return (
    !known ||
    clock.wallTime > known.wallTime ||
    (clock.wallTime === known.wallTime && clock.counter > known.counter)
  );
}

function advanceRevisionVector(
  vector: RevisionVector,
  clock: HybridLogicalClock,
): void {
  const current = getOwn(vector, clock.actorId);
  if (
    !current ||
    clock.wallTime > current.wallTime ||
    (clock.wallTime === current.wallTime && clock.counter > current.counter)
  ) {
    setOwn(vector, clock.actorId, {
      wallTime: clock.wallTime,
      counter: clock.counter,
    });
  }
}

function revisionVectorFromOperations(
  operations: readonly { clock: HybridLogicalClock }[],
): RevisionVector {
  const vector: RevisionVector = {};
  for (const operation of operations) {
    advanceRevisionVector(vector, operation.clock);
  }
  return vector;
}

function createHashHex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function digest(bytes: Uint8Array): { sha256: string; byteLength: number } {
  return { sha256: createHashHex(bytes), byteLength: bytes.byteLength };
}

function assertDigest(
  expected: { sha256: string; byteLength: number },
  bytes: Uint8Array,
  label: string,
): void {
  if (
    expected.byteLength !== bytes.byteLength ||
    expected.sha256 !== createHashHex(bytes)
  ) {
    throw new Error(`Generation ${label} digest does not match`);
  }
}

function encodeJson(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function readJson(path: string): Promise<unknown> {
  return parseJsonBytes(await readFile(path));
}

function parseJsonBytes(bytes: Uint8Array): unknown {
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as unknown;
}

async function readOptionalJson(path: string): Promise<unknown | null> {
  try {
    return await readJson(path);
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof SyntaxError) return { invalid: true };
    throw error;
  }
}

async function readOptionalBytes(path: string): Promise<Uint8Array | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function readOptionalText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function listDirectories(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map(({ name }) => name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

async function listFiles(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map(({ name }) => name);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

function isGenerationId(value: unknown): value is string {
  return typeof value === "string" && /^generation-[1-9]\d*$/.test(value);
}

function isCanonicalGenerationDirectory(value: unknown): value is string {
  return isGenerationId(value) && safeSegment(value) === value;
}

function parseOpaqueIdentifier(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  return value;
}

function recoveryPathBasename(path: string | null): string | undefined {
  return path?.split(/[\\/]/).pop();
}

function asRecord(value: unknown): Record<string, any> | null {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return isFiniteNonNegative(value) && Number.isInteger(value);
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function isSourceContext(value: unknown): boolean {
  if (value === undefined) return true;
  const record = asRecord(value);
  return Boolean(
    record &&
    typeof record.domain === "string" &&
    typeof record.pageTitle === "string" &&
    (record.faviconUrl === undefined || typeof record.faviconUrl === "string"),
  );
}

function isStringRecord(value: unknown): value is Record<string, string> {
  const record = asRecord(value);
  return Boolean(record && Object.values(record).every(isNonEmptyString));
}

function isNonNegativeIntegerRecord(
  value: unknown,
): value is Record<string, number> {
  const record = asRecord(value);
  return Boolean(record && Object.values(record).every(isNonNegativeInteger));
}

function isClockRecord(
  value: unknown,
): value is Record<string, HybridLogicalClock> {
  const record = asRecord(value);
  return Boolean(
    record &&
    Object.values(record).every((clock) => {
      const parsed = asRecord(clock);
      return Boolean(
        parsed &&
        isFiniteNonNegative(parsed.wallTime) &&
        isNonNegativeInteger(parsed.counter) &&
        isNonEmptyString(parsed.actorId),
      );
    }),
  );
}

function isFieldValueRecord(value: unknown): value is Record<string, unknown> {
  const record = asRecord(value);
  if (!record) return false;
  const defaults = defaultSharedSettings();
  return Object.entries(record).every(([key, candidate]) => {
    if (key.startsWith("clip:") && key.endsWith(":pin")) {
      return typeof candidate === "boolean";
    }
    if (key.startsWith("clip:") && key.endsWith(":language")) {
      return candidate === null || typeof candidate === "string";
    }
    if (key.startsWith("clip:") && key.endsWith(":ocr")) {
      return candidate === null || isOcrText(candidate);
    }
    if (key.startsWith("clip:") && key.endsWith(":snippet")) {
      return candidate === null || normalizeSnippetTag(candidate) === candidate;
    }
    const replacementRegister = isReplacementRegister(key, candidate);
    if (replacementRegister !== null) return replacementRegister;
    if (key.startsWith("slot:")) {
      const slot = Number(key.slice("slot:".length));
      return (
        isQuickSlotNumber(slot) &&
        (candidate === null || isQuickSlotItemId(candidate))
      );
    }
    if (key.startsWith("setting:")) {
      const field = key.slice("setting:".length);
      if (!Object.hasOwn(defaults, field)) return false;
      const normalized = mergeSharedSettings(defaults, { [field]: candidate });
      return isDeepStrictEqual(
        getOwn(normalized as unknown as Record<string, unknown>, field),
        candidate,
      );
    }
    return false;
  });
}

function isStoredTombstoneRecord(
  value: unknown,
): value is Record<string, StoredUndoTombstone> {
  const record = asRecord(value);
  return Boolean(
    record &&
    Object.entries(record).every(([token, candidate]) => {
      const tombstone = asRecord(candidate);
      return Boolean(
        isNonEmptyString(token) &&
        tombstone?.token === token &&
        isFiniteNonNegative(tombstone.expiresAt) &&
        Array.isArray(tombstone.items) &&
        tombstone.items.every((stored: unknown) => {
          const item = asRecord(stored);
          return Boolean(
            item &&
            parseCatalogEntry(item.entry) &&
            isNonEmptyString(item.payloadRevision) &&
            (item.thumbnailRevision === undefined ||
              isNonEmptyString(item.thumbnailRevision)) &&
            (item.thumbnailMediaRevision === undefined ||
              isNonNegativeInteger(item.thumbnailMediaRevision)),
          );
        }) &&
        (tombstone.replacement === undefined ||
          (asRecord(tombstone.replacement) !== null &&
            hasExactOwnKeys(tombstone.replacement, ["from", "to"]) &&
            isNonEmptyString(tombstone.replacement.from) &&
            isNonEmptyString(tombstone.replacement.to) &&
            tombstone.items.some(
              (stored: StoredUndoItem) =>
                stored.entry.id === tombstone.replacement.from,
            ))),
      );
    }),
  );
}

function isProfileKdf(
  value: unknown,
): value is Exclude<RepositoryManifest["kdf"], null> {
  const record = asRecord(value);
  return Boolean(
    record &&
    record.name === "PBKDF2-SHA-256" &&
    typeof record.salt === "string" &&
    record.salt.length > 0 &&
    isPositiveInteger(record.iterations),
  );
}

function isWrappingSlots(
  value: unknown,
): value is RepositoryManifest["wrappingSlots"] {
  return (
    Array.isArray(value) &&
    value.every((candidate) => {
      const slot = asRecord(candidate);
      return Boolean(
        slot &&
        isNonEmptyString(slot.id) &&
        (slot.kind === "passphrase" ||
          slot.kind === "recovery" ||
          slot.kind === "windows-dpapi") &&
        isNonEmptyString(slot.wrappedKey),
      );
    })
  );
}

function isMailboxKey(
  value: unknown,
): value is NonNullable<RepositoryManifest["mailboxKey"]> {
  const record = asRecord(value);
  return Boolean(
    record &&
    isNonEmptyString(record.id) &&
    isNonEmptyString(record.wrappedKey),
  );
}

function isRevisionVector(value: unknown): value is RevisionVector {
  const record = asRecord(value);
  return Boolean(
    record &&
    Object.values(record).every((candidate) => {
      const clock = asRecord(candidate);
      return Boolean(
        clock &&
        isFiniteNonNegative(clock.wallTime) &&
        isNonNegativeInteger(clock.counter),
      );
    }),
  );
}

function isDigest(value: unknown): boolean {
  const record = asRecord(value);
  return Boolean(
    record &&
    typeof record.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(record.sha256) &&
    isNonNegativeInteger(record.byteLength),
  );
}

function errorMessage(error: unknown): string | undefined {
  if (!error) return undefined;
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isOperationalFileSystemError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === "string" && code !== "ENOENT";
}

function clone<T>(value: T): T {
  return value == null ? value : structuredClone(value);
}
