import { createHash, randomUUID } from "node:crypto";
import { lstat, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import {
  compareHybridLogicalClock,
  parseSyncOperation,
  type RevisionVector,
  type SyncOperation,
} from "../../src/shared/sync-contracts";
import { ensureDurableDirectory, writeAtomicFile } from "../repository/atomic-file";
import { createFileLayout, safeSegment } from "../repository/file-layout";
import { sealMailboxRecord } from "./mailbox-seal";

/**
 * Offline incoming mailbox (plan Task 12).
 *
 * Writer (native host, Electron closed): one immutable file per operation,
 * published with tmp → fsync → rename. Admission is serialized across host
 * processes (one per browser) by an exclusive lock file; under it the quota
 * is checked against the files present now and only records not already
 * published count.
 *   plain:     mailbox/incoming/<actorId>/<operationId>.json (a re-send is a no-op)
 *   encrypted: mailbox/incoming/<opaque>.sealed (see mailbox-seal.ts), named by a
 *              hash of profile, actor, and operation id: a re-send is a no-op
 *              and no ID is readable on disk
 * Electron's own locked-profile writes keep the repository format
 * (mailbox/incoming/<uuid>.envelope).
 *
 * Drain (Electron): decode every record, move unreadable, invalid, or
 * unknown-schema records unchanged to mailbox/dead-letter, apply the rest in
 * clock order (the repository deduplicates by operation id), then delete
 * the applied files once their per-actor ack vectors are durable. A crash
 * before the delete replays as duplicates, which apply as no-ops.
 */

export class MailboxFullError extends Error {
  constructor() {
    super("MAILBOX_FULL");
  }
}

export class MailboxBusyError extends Error {
  constructor() {
    super("MAILBOX_BUSY");
  }
}

const LOCK_FILE = ".admission.lock";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

/** Runs `work` while holding the cross-process admission lock. */
export async function withAdmissionLock<T>(mailboxDir: string, work: () => Promise<T>): Promise<T> {
  await ensureDurableDirectory(mailboxDir);
  const lock = path.join(mailboxDir, LOCK_FILE);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.writeFile(String(process.pid));
      await handle.close();
      break;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
      // Never steal a long-running migration's lock from a live owner.
      const owner = await readFile(lock, "utf8").then(value => Number(value), () => 0);
      let ownerAlive = false;
      if (Number.isSafeInteger(owner) && owner > 0) {
        try { process.kill(owner, 0); ownerAlive = true; }
        catch (failure) { ownerAlive = (failure as NodeJS.ErrnoException).code !== "ESRCH"; }
      }
      const age = await lstat(lock).then((info) => Date.now() - info.mtimeMs, () => 0);
      if (!ownerAlive && (owner > 0 || age > LOCK_STALE_MS)) await unlink(lock).catch(() => undefined);
      else if (Date.now() > deadline) throw new MailboxBusyError();
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return await work();
  } finally {
    await unlink(lock).catch(() => undefined);
  }
}

export interface MailboxWriterOptions {
  profileRoot: string;
  profileId: string;
  mode: "plain" | "encrypted";
  /** Required for encrypted profiles: the descriptor's mailbox public key. */
  publicKey?: Uint8Array;
  quotaBytes: number;
}

export interface MailboxWriter {
  /** Durably queues every operation, or none when the quota would be exceeded. */
  write(operations: readonly SyncOperation[]): Promise<void>;
}

export function createMailboxWriter(options: MailboxWriterOptions): MailboxWriter {
  if (options.mode === "encrypted" && options.publicKey?.byteLength !== 32) {
    throw new Error("MAILBOX_PUBLIC_KEY_REQUIRED");
  }
  const layout = createFileLayout(options.profileRoot);
  const incoming = layout.mailboxIncoming;

  const record = (operation: SyncOperation) => {
    const plaintext = new TextEncoder().encode(JSON.stringify(operation));
    if (options.mode === "plain") {
      return {
        file: path.join(incoming, safeSegment(operation.actorId), `${safeSegment(operation.operationId)}.json`),
        bytes: plaintext,
      };
    }
    const name = createHash("sha256")
      .update(`clipboard-manager/mailbox-name/v1\n${options.profileId}\n${operation.actorId}\n${operation.operationId}`)
      .digest("base64url");
    return {
      file: path.join(incoming, `${name}.sealed`),
      bytes: sealMailboxRecord({
        profileId: options.profileId,
        recipientPublicKey: options.publicKey!,
        plaintext,
      }),
    };
  };

  return {
    async write(operations) {
      const records = operations.map(record);
      await withAdmissionLock(layout.mailbox, async () => {
        // A cached plain host descriptor must not write plaintext after cutover.
        const manifest = await readFile(layout.manifest, "utf8").then(
          value => JSON.parse(value) as { cipherSuite?: string },
          (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; },
        );
        if (options.mode === "plain" && manifest?.cipherSuite === "aes-256-gcm") throw new MailboxBusyError();
        const fresh = [];
        for (const entry of records) {
          if (!(await exists(entry.file))) fresh.push(entry);
        }
        // Current usage: the desktop may have drained since the last write.
        const used = await directoryBytes(incoming);
        const added = fresh.reduce((total, entry) => total + entry.bytes.byteLength, 0);
        if (used + added > options.quotaBytes) throw new MailboxFullError();
        for (const entry of fresh) await writeAtomicFile(entry.file, entry.bytes);
      });
    },
  };
}

export interface IncomingRecord {
  /** Absolute path. */
  file: string;
  /** Path relative to mailbox/incoming with "/" separators. */
  name: string;
  kind: "sealed" | "envelope" | "plain";
}

/** Published incoming records (temporary files are never listed). */
export async function listIncomingRecords(profileRoot: string): Promise<IncomingRecord[]> {
  const incoming = createFileLayout(profileRoot).mailboxIncoming;
  const records: IncomingRecord[] = [];
  for (const entry of await readdirSafe(incoming)) {
    const file = path.join(incoming, entry.name);
    if (entry.isDirectory()) {
      for (const nested of await readdirSafe(file)) {
        if (nested.isFile() && nested.name.endsWith(".json")) {
          records.push({ file: path.join(file, nested.name), name: `${entry.name}/${nested.name}`, kind: "plain" });
        }
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".sealed")) records.push({ file, name: entry.name, kind: "sealed" });
    else if (entry.name.endsWith(".envelope")) records.push({ file, name: entry.name, kind: "envelope" });
  }
  return records.sort((a, b) => a.name.localeCompare(b.name));
}

export type DeadLetterReason = "UNREADABLE" | "INVALID_OPERATION" | "UNSUPPORTED_SCHEMA";

export interface MailboxDrainDependencies {
  profileRoot: string;
  /** Decodes a repository-format record (`.envelope`, storage id = file stem). */
  decodeEnvelope(bytes: Uint8Array, storageId: string): Promise<unknown>;
  /** Opens a host-sealed record (encrypted profiles). */
  openSealed(bytes: Uint8Array): Promise<unknown>;
  /** Commits operations (deduplicated by the repository); throws to defer. */
  apply(operations: SyncOperation[]): Promise<void>;
  acknowledge(actorId: string, vector: RevisionVector): Promise<void>;
  /**
   * Whether a decode failure proves the record itself is bad (tampered,
   * another profile). Anything else — key store unavailable, profile locked —
   * leaves the record in place for a later drain. Default: always proven.
   */
  isRecordFailure?(error: unknown): boolean;
  onDeadLetter?(reason: DeadLetterReason): void;
  batchSize?: number;
  /** Test-only durable-state checkpoint; may abruptly terminate the process. */
  onDrainPoint?: (point: "after-apply" | "after-ack" | "mid-batch") => void;
}

export interface MailboxDrainResult {
  applied: number;
  deadLettered: number;
  /** Records left in place: unreadable for now, or applying/acknowledging failed. */
  deferred: number;
}

export async function drainMailbox(deps: MailboxDrainDependencies): Promise<MailboxDrainResult> {
  const layout = createFileLayout(deps.profileRoot);
  const batchSize = deps.batchSize ?? 256;
  const valid: Array<{ record: IncomingRecord; operation: SyncOperation }> = [];
  let deadLettered = 0;
  let unavailable = 0;
  const isRecordFailure = deps.isRecordFailure ?? (() => true);

  const deadLetter = async (record: IncomingRecord, reason: DeadLetterReason) => {
    await ensureDurableDirectory(layout.mailboxDeadLetter);
    // Bytes move unchanged (sealed/encrypted records stay encrypted); names carry no IDs.
    const extension = path.extname(record.file);
    await rename(record.file, path.join(layout.mailboxDeadLetter, `${randomUUID()}${extension}`));
    deadLettered += 1;
    deps.onDeadLetter?.(reason);
  };

  for (const record of await listIncomingRecords(deps.profileRoot)) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(record.file));
    } catch {
      unavailable += 1; // e.g. briefly locked by another process: retry later
      continue;
    }
    let value: unknown;
    try {
      value =
        record.kind === "sealed"
          ? await deps.openSealed(bytes)
          : record.kind === "envelope"
            ? await deps.decodeEnvelope(bytes, path.basename(record.file, ".envelope"))
            : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch (error) {
      if (record.kind !== "plain" && !isRecordFailure(error)) {
        unavailable += 1;
        continue;
      }
      await deadLetter(record, "UNREADABLE");
      continue;
    }
    const schemaVersion = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
    if (typeof schemaVersion === "number" && schemaVersion !== 1) {
      await deadLetter(record, "UNSUPPORTED_SCHEMA");
      continue;
    }
    const operation = parseSyncOperation(value);
    if (!operation) {
      await deadLetter(record, "INVALID_OPERATION");
      continue;
    }
    valid.push({ record, operation });
  }

  valid.sort((a, b) => compareHybridLogicalClock(a.operation.clock, b.operation.clock));
  let applied = 0;
  for (let start = 0; start < valid.length; start += batchSize) {
    const batch = valid.slice(start, start + batchSize);
    try {
      await deps.apply(batch.map((entry) => entry.operation));
    } catch {
      return { applied, deadLettered, deferred: valid.length - start + unavailable };
    }
    deps.onDrainPoint?.("after-apply");
    try {
      for (const [actorId, vector] of acknowledgementVectors(batch.map((entry) => entry.operation))) {
        await deps.acknowledge(actorId, vector);
      }
    } catch {
      // Applied but not yet acknowledged: keep the files; replay re-acks as a no-op apply.
      return { applied, deadLettered, deferred: valid.length - start + unavailable };
    }
    deps.onDrainPoint?.("after-ack");
    for (const { record } of batch) await unlink(record.file).catch(() => undefined);
    applied += batch.length;
    if (start + batchSize < valid.length) deps.onDrainPoint?.("mid-batch");
  }
  return { applied, deadLettered, deferred: unavailable };
}

/** Bytes currently queued in the incoming mailbox. */
export function incomingMailboxBytes(profileRoot: string): Promise<number> {
  return directoryBytes(createFileLayout(profileRoot).mailboxIncoming);
}

/** Highest clock per actor: the ack vector for a set of applied operations. */
export function acknowledgementVectors(operations: readonly SyncOperation[]): Map<string, RevisionVector> {
  const latest = new Map<string, SyncOperation["clock"]>();
  for (const operation of operations) {
    const previous = latest.get(operation.actorId);
    if (!previous || compareHybridLogicalClock(previous, operation.clock) < 0) {
      latest.set(operation.actorId, operation.clock);
    }
  }
  const vectors = new Map<string, RevisionVector>();
  for (const [actorId, clock] of latest) {
    vectors.set(actorId, { [actorId]: { wallTime: clock.wallTime, counter: clock.counter } });
  }
  return vectors;
}

async function readdirSafe(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
}

async function directoryBytes(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdirSafe(directory)) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(file);
    else if (entry.isFile()) total += (await lstat(file)).size;
  }
  return total;
}
