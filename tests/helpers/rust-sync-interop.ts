import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, inject } from "vitest";
import type { EncryptedEnvelope, SyncOperation } from "../../src/shared/sync-contracts";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const activeClients = new Set<RustSyncInterop>();

afterEach(async () => {
  await Promise.all([...activeClients].map((client) => client.close()));
});

export interface RustHistoryCommand {
  type: string;
  [key: string]: unknown;
}
export interface RustCommit {
  operations: SyncOperation[];
  ids: string[];
  revision: number;
  replacement?: { from: string; to: string };
  [key: string]: unknown;
}

export interface RustCatalogEntry {
  id: string;
  timestamp: number;
  isPinned: boolean;
  language?: string;
  ocrText?: string;
  snippetTag?: string;
  positionId?: string;
  [key: string]: unknown;
}

export interface RustHistoryPayload {
  id: string;
  content: string;
  [key: string]: unknown;
}

export interface RustCatalogSnapshot {
  revision: number;
  entries: RustCatalogEntry[];
  [key: string]: unknown;
}

export interface RustQuickSlot {
  slot: number;
  itemId: string;
}

export interface RustHistorySnapshot {
  entries: Array<{
    id: string;
    content: string | undefined;
    isPinned: boolean;
    language: string | undefined;
    ocrText: string | undefined;
    snippetTag: string | undefined;
    positionId: string | undefined;
  }>;
  slots: RustQuickSlot[];
  settings: Record<string, unknown>;
  vector: Record<string, unknown>;
}

export class RustInteropError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RustInteropError";
  }
}

export interface RustSyncInteropOptions {
  profileId?: string;
  actorId?: string;
  encrypted?: boolean;
  deduplicateContent?: boolean;
}

interface RustResponse {
  id: number;
  result?: unknown;
  error?: { code: string; message: string };
}

function parseRustResponse(value: unknown): RustResponse {
  if (typeof value !== "object" || value === null || !("id" in value) || typeof value.id !== "number") {
    throw new Error("Rust interop returned a response without a numeric id");
  }
  if ("error" in value && value.error !== undefined) {
    if (
      typeof value.error !== "object" ||
      value.error === null ||
      !("code" in value.error) ||
      typeof value.error.code !== "string" ||
      !("message" in value.error) ||
      typeof value.error.message !== "string"
    ) {
      throw new Error("Rust interop returned a malformed error response");
    }
  } else if (!("result" in value)) {
    throw new Error("Rust interop returned neither a result nor an error");
  }
  return value as RustResponse;
}

export class RustSyncInterop {
  readonly profileId: string;
  readonly actorId: string;
  masterKey: Uint8Array | null = null;
  readonly root: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly responses = new EventEmitter();
  private readonly pending = new Set<number>();
  private readonly exited: Promise<void>;
  private output = "";
  private stderr = "";
  private nextId = 0;
  private processExited = false;
  private closing: Promise<void> | null = null;

  private constructor(
    child: ChildProcessWithoutNullStreams,
    root: string,
    profileId: string,
    actorId: string,
  ) {
    this.child = child;
    this.root = root;
    this.profileId = profileId;
    this.actorId = actorId;
    this.exited = new Promise<void>((resolve) => {
      child.once("close", () => {
        this.processExited = true;
        this.failPending("PROCESS_EXITED", `Rust interop exited before replying: ${this.stderr.trim()}`);
        resolve();
      });
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.readOutput(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderr = `${this.stderr}${chunk}`.slice(-8_000);
    });
    child.on("error", (error) => this.failPending("PROCESS_FAILED", error.message));
  }

  static async start(options: RustSyncInteropOptions = {}): Promise<RustSyncInterop> {
    const root = await mkdtemp(join(tmpdir(), "kb-rust-sync-interop-"));
    const profileId = options.profileId ?? "profile-1";
    const actorId = options.actorId ?? "desktop-app";
    const child = spawn(inject("syncInteropBinary"), [], {
      cwd: repositoryRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new RustSyncInterop(child, root, profileId, actorId);
    activeClients.add(client);
    try {
      const info = await client.request<{ masterKey: string | null }>("init", {
        root: join(root, "profile"),
        profileId,
        actorId,
        encrypted: options.encrypted ?? false,
        deduplicateContent: options.deduplicateContent ?? false,
      });
      client.masterKey =
        typeof info.masterKey === "string" ? new Uint8Array(Buffer.from(info.masterKey, "base64url")) : null;
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  request<T = unknown>(command: string, args: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    const response = once(this.responses, `response:${id}`).then(([value]) => parseRustResponse(value));
    this.pending.add(id);
    this.child.stdin.write(
      `${JSON.stringify({ id, command, args: { nowMs: Date.now(), ...args } })}\n`,
      (error) => {
        if (error) {
          this.resolveRequest(id, {
            id,
            error: { code: "PROCESS_WRITE_FAILED", message: error.message },
          });
        }
      },
    );
    return response.then((message) => {
      if (message.error) throw new RustInteropError(message.error.code, message.error.message);
      return message.result as T;
    });
  }

  applyOperations(operations: readonly SyncOperation[]): Promise<unknown> {
    return this.request("apply", { operations });
  }

  exportOperations(since: Record<string, unknown> = {}, limit?: number): Promise<SyncOperation[]> {
    return this.request("export", { since, ...(limit === undefined ? {} : { limit }) });
  }

  transact(commands: readonly RustHistoryCommand[]): Promise<RustCommit> {
    return this.request("transact", { commands });
  }

  getCatalogSnapshot(): Promise<RustCatalogSnapshot> {
    return this.request("catalog");
  }

  getPayload(id: string): Promise<RustHistoryPayload | null> {
    return this.request("payload", { id });
  }

  getQuickSlots(): Promise<RustQuickSlot[]> {
    return this.request("slots");
  }

  getSharedSettings<T extends Record<string, unknown> = Record<string, unknown>>(): Promise<T> {
    return this.request("settings");
  }

  getRevisionVector(): Promise<Record<string, unknown>> {
    return this.request("vector");
  }

  setOcrText(id: string, text: string): Promise<RustCommit> {
    return this.transact([{ type: "set-ocr-text", id, text }]);
  }

  setSnippetTag(id: string, tag: string | null): Promise<RustCommit> {
    return this.transact([{ type: "set-snippet-tag", id, tag }]);
  }

  replaceItemContent(id: string, content: string): Promise<RustCommit> {
    return this.transact([{ type: "replace-content", id, content }]);
  }

  getItemBySnippetTag(tag: string): Promise<Record<string, unknown> | null> {
    return this.request("snippet-tag", { tag });
  }

  async historySnapshot(): Promise<RustHistorySnapshot> {
    const catalog = await this.getCatalogSnapshot();
    const entries = await Promise.all(
      catalog.entries.map(async (entry) => ({
        id: entry.id,
        content: (await this.getPayload(entry.id))?.content,
        isPinned: entry.isPinned,
        language: entry.language,
        ocrText: entry.ocrText,
        snippetTag: entry.snippetTag,
        positionId: entry.positionId,
      })),
    );
    return {
      entries: entries.sort((left, right) => left.id.localeCompare(right.id)),
      slots: await this.getQuickSlots(),
      settings: await this.getSharedSettings(),
      vector: await this.getRevisionVector(),
    };
  }

  clipId(type: string, content: string): Promise<string> {
    return this.request("clip-id", { type, content });
  }

  encryptSyncBody(kind: string, targetId: string, body: unknown): Promise<EncryptedEnvelope> {
    return this.request("sync-encrypt", { kind, targetId, body });
  }

  decryptSyncBody(operation: SyncOperation): Promise<unknown> {
    return this.request("sync-decrypt", { operation });
  }

  startPairing(): Promise<{ code: string; expiresAt: number }> {
    return this.request("pairing-start");
  }

  pairingState(): Promise<{
    desktopFingerprint: string | null;
    pending: Array<{ pairingId: string; fingerprint: string }>;
    paired: Array<{ pairingId: string }>;
  }> {
    return this.request("pairing-state");
  }

  approvePairing(pairingId: string): Promise<void> {
    return this.request("pairing-approve", { pairingId });
  }

  revokePairing(pairingId: string): Promise<void> {
    return this.request("pairing-revoke", { pairingId });
  }

  handlePairRequest(pairing: unknown): Promise<Record<string, unknown>> {
    return this.request("pairing-request", { pairing });
  }

  handleKeySession(session: unknown): Promise<Record<string, unknown>> {
    return this.request("key-session", { session });
  }

  lockProfile(): Promise<void> {
    return this.request("profile-lock");
  }

  unlockProfile(): Promise<unknown> {
    return this.request("profile-unlock");
  }

  private readOutput(chunk: string): void {
    this.output += chunk;
    for (;;) {
      const end = this.output.indexOf("\n");
      if (end < 0) return;
      const line = this.output.slice(0, end);
      this.output = this.output.slice(end + 1);
      if (!line) continue;
      const decoded: unknown = JSON.parse(line);
      const response = parseRustResponse(decoded);
      this.resolveRequest(response.id, response);
    }
  }

  private resolveRequest(id: number, response: RustResponse): void {
    if (!this.pending.delete(id)) return;
    this.responses.emit(`response:${id}`, response);
  }

  private failPending(code: string, message: string): void {
    for (const id of this.pending) this.resolveRequest(id, { id, error: { code, message } });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      try {
        if (!this.processExited) await this.request("shutdown");
      } catch {
        // Process startup errors are reported by the request that created it.
      }
      this.child.stdin.end();
      if (!this.processExited) {
        await Promise.race([this.exited, delay(2_000)]);
      }
      if (!this.processExited) this.child.kill();
      await this.exited;
      activeClients.delete(this);
      await rm(this.root, { recursive: true, force: true });
    })();
    return this.closing;
  }
}

export async function createRustSyncInterop(options: RustSyncInteropOptions = {}): Promise<RustSyncInterop> {
  return RustSyncInterop.start(options);
}
