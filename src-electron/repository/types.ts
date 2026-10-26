import type { TRIGRAM_ENGINE_VERSION } from "../../src-bex/history-search-trigram";
import type { WindowsKeyStore } from "../crypto/windows-key-store";
import type {
  PersistedSharedDensityMigration,
  SharedSettings,
} from "../../src/shared/desktop-settings";
import type { RepositoryRecordType as CryptoRepositoryRecordType } from "../../src/shared/crypto-envelope";
import type {
  CryptoProfileMetadata,
  HybridLogicalClock,
  RevisionVector,
  SyncOperation,
} from "../../src/shared/sync-contracts";
import type {
  HistoryCatalogEntry,
  HistoryCatalogSnapshot,
  HistoryMutation,
  HistoryPayload,
  HistoryThumbnail,
} from "../../src/shared/history-repository";
import type { LinkPreview } from "../../src/shared/link-preview";
import type { HistoryPage, HistoryQuery } from "../../src/shared/history-query";
import type { QuickSlotNumber, QuickSlot } from "../../src/shared/quick-slots";
import type { ClipboardItem } from "../../src/shared/types";
import type { ProfileCryptoService } from "../crypto/profile-crypto";

export type DesktopHistoryCommand =
  | { type: "add"; item: ClipboardItem }
  /** `all` deletes every clip present when the transaction runs (clear history). */
  | { type: "delete"; ids: string[]; all?: boolean }
  | { type: "restore"; undoToken: string }
  | { type: "set-pinned"; id: string; isPinned: boolean }
  | { type: "set-language"; id: string; language: string }
  /** Metadata-only: never changes the clip timestamp or history order. */
  | { type: "set-ocr-text"; id: string; text: string }
  /**
   * Edits a clip into a new content-derived id that keeps the original pin,
   * Quick Slot, snippet tag, source, categories and timestamp. Undo
   * (`restore`) removes the replacement and restores the original.
   */
  | { type: "replace-content"; id: string; content: string }
  /** `null` clears; a tag already held by another clip is a conflict. */
  | { type: "set-snippet-tag"; id: string; tag: string | null }
  | {
      type: "assign-slot";
      slot: QuickSlotNumber;
      itemId: string;
      replace: boolean;
    }
  | { type: "remove-slot"; slot: QuickSlotNumber };

export interface DesktopRepositorySnapshot {
  generation: string;
  revision: number;
  revisionVector: RevisionVector;
}

export interface DesktopCommit {
  generation: string;
  revision: number;
  mutation: HistoryMutation;
  operations: SyncOperation[];
}

export interface DesktopHistoryRepository {
  open(): Promise<DesktopRepositorySnapshot>;
  query(query: HistoryQuery): Promise<HistoryPage>;
  getPayload(id: string): Promise<HistoryPayload | null>;
  getThumbnail(id: string): Promise<HistoryThumbnail | null>;
  getLinkPreview(id: string): Promise<LinkPreview | null>;
  saveLinkPreview(id: string, preview: LinkPreview): Promise<boolean>;
  transact(commands: readonly DesktopHistoryCommand[]): Promise<DesktopCommit>;
  setOcrText(id: string, text: string): Promise<DesktopCommit>;
  replaceItemContent(id: string, newContent: string): Promise<DesktopCommit>;
  setSnippetTag(id: string, tag: string | null): Promise<DesktopCommit>;
  getItemBySnippetTag(tag: string): Promise<ClipboardItem | null>;
  /** Operations after `after` in clock order; `limit` pages before reading bodies. */
  exportOperations(after: RevisionVector, limit?: number): Promise<SyncOperation[]>;
  applyOperations(operations: readonly SyncOperation[]): Promise<DesktopCommit>;
  rotatePassphrase(
    currentPassphrase: string,
    replacementPassphrase: string,
  ): Promise<void>;
  enableEncryption(passphrase: string, recoveryKey: string, keyStore: WindowsKeyStore): Promise<void>;
  resetPassphrase(recoveryKey: string, replacementPassphrase: string): Promise<void>;
  persistMailboxOperation(
    operation: SyncOperation,
    namespace?: "incoming" | "outgoing" | "dead-letter",
  ): Promise<string>;
  persistMailboxAcknowledgement(
    actorId: string,
    revisionVector: RevisionVector,
  ): Promise<string>;
  close(): Promise<void>;
}

export type RepositoryFailPoint =
  | "after-journal"
  | "after-operations"
  | "after-object"
  | "after-generation"
  | "before-current"
  | "after-current-publication"
  | "journal-cleanup"
  | "after-journal-cleanup"
  | "before-retention"
  | "after-retention"
  | "recovery-repair"
  | "rotation-before-wrap"
  | "rotation-manifest"
  | "rotation-after-manifest"
  | "encryption-after-stage"
  | "encryption-before-manifest"
  | "encryption-after-manifest"
  | "encryption-after-cleanup";

export interface DesktopThumbnailGenerator {
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxBytes?: number;
  generate(
    payload: HistoryPayload,
    mediaRevision: number,
  ): Promise<HistoryThumbnail>;
}
export interface DesktopHistoryRepositoryOptions {
  root: string;
  profileId?: string;
  actorId: string;
  /** Optional convergent normalized-content replacement policy. */
  deduplicateContent?: boolean;
  thumbnailGenerator?: DesktopThumbnailGenerator;
  now?: () => number;
  createId?: () => string;
  failPoint?: RepositoryFailPoint;
  /** Test-only crash callback; unlike the legacy string fail point it may SIGKILL. */
  onFailPoint?: (point: RepositoryFailPoint) => void;
  cryptoProfile?: ProfileCryptoService;
}

export const DESKTOP_REPOSITORY_SCHEMA_VERSION = 1 as const;
export const DESKTOP_REPOSITORY_ENVELOPE_SCHEMA_VERSION = 1 as const;

export type RepositoryRecordType = CryptoRepositoryRecordType;

export interface RepositoryRecordAuthentication {
  profileId: string;
  recordType: RepositoryRecordType;
  recordId: string;
  objectRevision: string;
}

export interface PlainRepositoryEnvelope<T> {
  schemaVersion: typeof DESKTOP_REPOSITORY_ENVELOPE_SCHEMA_VERSION;
  mode: "none";
  authentication: RepositoryRecordAuthentication;
  body: T;
}

export interface StoredUndoItem {
  entry: HistoryCatalogEntry;
  payloadRevision: string;
  thumbnailRevision?: string;
  thumbnailMediaRevision?: number;
}
export interface StoredUndoTombstone {
  token: string;
  expiresAt: number;
  items: StoredUndoItem[];
  /** Content edit to undo: `to` is removed and `from` restored. */
  replacement?: { from: string; to: string };
}

/** A snippet tag names one clip; the stable message matches the browser surface. */
export class SnippetTagConflictError extends Error {
  constructor() {
    super("SNIPPET_TAG_CONFLICT");
    this.name = "SnippetTagConflictError";
  }
}

export interface StoredGenerationCatalog {
  generation: string;
  previousGeneration: string | null;
  snapshot: HistoryCatalogSnapshot;
  payloadRevisions: Record<string, string>;
  thumbnailRevisions: Record<string, string>;
  thumbnailMediaRevisions: Record<string, number>;
  linkPreviewRevisions: Record<string, string>;
  undoTombstones: Record<string, StoredUndoTombstone>;
  appliedOperationIds: string[];
  operationLog: Array<{
    operationId: string;
    actorId: string;
    clock: HybridLogicalClock;
    /** Opaque at-rest mailbox filename for encrypted profiles. */
    storageId?: string;
  }>;
  fieldClocks: Record<string, HybridLogicalClock>;
  fieldValues: Record<string, unknown>;
}

export interface StoredSearchDocument {
  id: string;
  fullText: string;
  metadataText: string;
  preview: string;
  isPinned: boolean;
  timestamp: number;
  order: number;
}

export interface StoredSearchIndex {
  version: typeof TRIGRAM_ENGINE_VERSION;
  revision: number;
  documents: StoredSearchDocument[];
  documentsDigest: string;
}

export interface RepositoryManifest {
  schemaVersion: typeof DESKTOP_REPOSITORY_SCHEMA_VERSION;
  profileId: string;
  committedGeneration: string;
  revisionVector: RevisionVector;
  cipherSuite: "none" | "aes-256-gcm";
  kdf: CryptoProfileMetadata["kdf"] | null;
  keyVersion: number;
  wrappingSlots: CryptoProfileMetadata["wrappingSlots"];
  mailboxKey?: CryptoProfileMetadata["mailboxKey"];
}

export interface GenerationFileDigest {
  sha256: string;
  byteLength: number;
}

export interface GenerationCommitMarker {
  schemaVersion: typeof DESKTOP_REPOSITORY_SCHEMA_VERSION;
  generation: string;
  previousGeneration: string | null;
  revision: number;
  files: {
    catalog: GenerationFileDigest;
    sharedSettings: GenerationFileDigest;
    quickSlots: GenerationFileDigest;
  };
  counts: {
    entries: number;
    payloads: number;
    thumbnails: number;
    linkPreviews?: number;
    slots: number;
  };
}

export interface LoadedGeneration {
  catalog: StoredGenerationCatalog;
  sharedSettings: SharedSettings;
  quickSlots: QuickSlot[];
  searchIndex: StoredSearchIndex;
  /** The generation still carries a legacy density winner whose compact reset is not recorded yet. */
  densityReset?: NonNullable<PersistedSharedDensityMigration["reset"]>;
}
