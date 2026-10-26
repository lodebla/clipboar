import { randomBytes } from "node:crypto";
import {
  createNativeError,
  createNativeMessageId,
  MAX_OPERATIONS_PER_MESSAGE,
  MAX_PULL_LIMIT,
  NATIVE_ERROR_MESSAGES,
  NATIVE_PROTOCOL_VERSION,
  type NativeErrorCode,
  type NativeMessage,
} from "../../src/shared/native-protocol";
import type { SurfaceSyncStatus } from "../../src/shared/surface-client";
import type { SyncOperation } from "../../src/shared/sync-contracts";
import type { PairingService } from "../crypto/pairing-service";
import { ProfileCryptoError, type ProfileCryptoService } from "../crypto/profile-crypto";
import type { DesktopHistoryRepository } from "../repository/types";
import {
  desktopLinkEndpoint,
  MAILBOX_QUOTA_BYTES,
  writeDesktopEndpoint,
  writeLinkSecret,
  type SecretProtector,
} from "./desktop-endpoint";
import {
  createLocalIpcServer,
  type LinkSession,
  type LocalIpcServer,
  type RelayedDesktopRequest,
} from "./local-ipc-server";
import {
  acknowledgementVectors,
  drainMailbox,
  incomingMailboxBytes,
  type DeadLetterReason,
  type MailboxDrainResult,
} from "./mailbox";

/**
 * Desktop side of browser sync transport (plan Task 12). Publishes the
 * endpoint descriptor and a fresh link secret, serves authenticated native
 * hosts over the local pipe, and drains the offline mailbox the host wrote
 * while Electron was closed. Merge semantics stay in the repository
 * (`applyOperations`, Task 14 owns conflict rules).
 */

export interface DesktopSyncServiceOptions {
  profileRoot: string;
  configDir: string;
  platform: NodeJS.Platform;
  protector: SecretProtector;
  /** Desktop actor id reported in acknowledgements. */
  actorId: string;
  profileId(): string;
  repository(): DesktopHistoryRepository | null;
  /** Encrypted profile crypto, or null for a plain profile. */
  crypto(): ProfileCryptoService | null;
  isLocked(): boolean;
  /** Commits remote operations and announces the resulting invalidations. */
  applyRemote(operations: readonly SyncOperation[]): Promise<void>;
  /** Test-only checkpoint between durable remote commit and acknowledgement. */
  onPushCommitted?: () => void;
  onStatus?(status: SurfaceSyncStatus): void;
  onDeadLetter?(reason: DeadLetterReason): void;
  /**
   * Browser pairing and key handoff (Task 13); absent → pairing refused. For
   * an encrypted profile, operations are only served on a link whose handoff
   * proved a pairing that still exists.
   */
  pairing?: Pick<PairingService, "handlePairRequest" | "handleKeySession" | "isPaired">;
  drainIntervalMs?: number;
}

export interface DesktopSyncService {
  getStatus(): Promise<SurfaceSyncStatus>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Applies pending mailbox records (no-op while locked). */
  drain(): Promise<MailboxDrainResult | null>;
  notifyLockChanged(locked: boolean): void;
  /** A pairing was revoked: every browser drops its key; that browser's links close. */
  notifyPairingRevoked(pairingId: string): void;
  /**
   * Sends committed operations (bodies as persisted) to connected browsers:
   * every authenticated link for a plain profile, only links bound to a
   * pairing for an encrypted one. Browsers deduplicate by operation id.
   */
  publishOperations(operations: readonly SyncOperation[]): void;
}

export class DesktopSyncRequestError extends Error {
  constructor(readonly code: NativeErrorCode) {
    super(code);
  }
}

const DEFAULT_DRAIN_INTERVAL_MS = 15_000;

export function createDesktopSyncService(options: DesktopSyncServiceOptions): DesktopSyncService {
  let status: SurfaceSyncStatus = "offline";
  let server: LocalIpcServer | null = null;
  let drainTimer: ReturnType<typeof setInterval> | null = null;
  let draining: Promise<MailboxDrainResult | null> | null = null;
  let mode: "plain" | "encrypted" = "plain";

  const setStatus = (next: SurfaceSyncStatus) => {
    if (next === status) return;
    status = next;
    options.onStatus?.(next);
  };

  const message = <T extends NativeMessage["type"]>(type: T, body: object): NativeMessage =>
    ({ protocolVersion: NATIVE_PROTOCOL_VERSION, id: createNativeMessageId(), type, ...body }) as NativeMessage;

  const failure = (code: NativeErrorCode, retryable: boolean): NativeMessage =>
    createNativeError(createNativeMessageId(), { code, message: NATIVE_ERROR_MESSAGES[code], retryable });

  const requireRepository = (): DesktopHistoryRepository => {
    const repository = options.repository();
    if (!repository) throw new DesktopSyncRequestError("DESKTOP_UNAVAILABLE");
    return repository;
  };

  const acknowledge = async (repository: DesktopHistoryRepository, operations: readonly SyncOperation[]) => {
    for (const [actorId, vector] of acknowledgementVectors(operations)) {
      await repository.persistMailboxAcknowledgement(actorId, vector);
    }
  };

  const statusEvent = (): NativeMessage =>
    message("STATUS", {
      // The host re-issues STATUS with its own version and link state.
      status: { hostVersion: "desktop", desktop: "live", mailbox: "available", profile: mode },
    });

  /** Encrypted profiles serve operations only to a link bound to a live pairing. */
  const authorized = async (session: LinkSession): Promise<boolean> => {
    if (mode !== "encrypted") return true;
    if (!options.pairing || !session.pairingId) return false;
    return options.pairing.isPaired(session.pairingId);
  };

  const handle = async (request: RelayedDesktopRequest, session: LinkSession): Promise<NativeMessage> => {
    try {
      if (
        (request.type === "PUSH_OPERATIONS" || request.type === "PULL_OPERATIONS" || request.type === "ACK") &&
        !(await authorized(session))
      ) {
        return failure("NOT_PAIRED", false);
      }
      switch (request.type) {
        case "PUSH_OPERATIONS": {
          const repository = requireRepository();
          const operationIds = request.operations.map((operation) => operation.operationId);
          if (options.isLocked()) {
            // Locked: keep them encrypted in the incoming mailbox (same quota as the
            // host's offline writes; envelopes add under 2x plus fixed overhead).
            const estimate = request.operations.reduce(
              (total, operation) => total + JSON.stringify(operation).length * 2 + 1024,
              0,
            );
            if ((await incomingMailboxBytes(options.profileRoot)) + estimate > MAILBOX_QUOTA_BYTES) {
              return failure("MAILBOX_FULL", false);
            }
            for (const operation of request.operations) {
              await repository.persistMailboxOperation(operation, "incoming");
            }
            return message("ACK", { ack: { actorId: options.actorId, vector: {}, operationIds } });
          }
          if (request.operations.length > 0) {
            await options.applyRemote(request.operations);
            options.onPushCommitted?.();
            await acknowledge(repository, request.operations);
          }
          const snapshot = await repository.open();
          return message("ACK", {
            ack: { actorId: options.actorId, vector: snapshot.revisionVector, operationIds },
          });
        }
        case "PULL_OPERATIONS": {
          if (options.isLocked()) return failure("PROFILE_LOCKED", true);
          const operations = await requireRepository().exportOperations(
            request.since,
            Math.min(request.limit, MAX_PULL_LIMIT),
          );
          return message("PUSH_OPERATIONS", { operations });
        }
        case "ACK":
          await requireRepository().persistMailboxAcknowledgement(request.ack.actorId, request.ack.vector);
          return statusEvent();
        case "LOCK":
          return statusEvent();
        case "PAIR_REQUEST":
          return message("PAIR_RESULT", {
            result: options.pairing
              ? await options.pairing.handlePairRequest(request.pairing)
              : { status: "rejected" },
          });
        case "OPEN_KEY_SESSION": {
          if (!options.pairing) return failure("NOT_PAIRED", false);
          const outcome = await options.pairing.handleKeySession(request.session);
          if (!outcome.ok) return failure(outcome.code, outcome.code === "PROFILE_LOCKED");
          session.bind(request.session.pairingId);
          return message("OPEN_KEY_SESSION", { session: { ...request.session, ...outcome.reply } });
        }
      }
    } catch (error) {
      if (error instanceof DesktopSyncRequestError) return failure(error.code, true);
      if ((error as { code?: unknown } | null)?.code === "PROFILE_LOCKED") return failure("PROFILE_LOCKED", true);
      return failure("INTERNAL", true);
    }
  };

  const drain = (): Promise<MailboxDrainResult | null> => {
    if (draining) return draining;
    draining = (async () => {
      const repository = options.repository();
      if (!repository || options.isLocked()) return null;
      const crypto = options.crypto();
      return drainMailbox({
        profileRoot: options.profileRoot,
        decodeEnvelope: (bytes, storageId) =>
          crypto
            ? crypto.decodeMailbox(bytes, "mailbox-operation", storageId)
            : Promise.resolve(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))),
        openSealed: (bytes) =>
          crypto ? crypto.openSealedMailbox(bytes) : Promise.reject(new Error("SEALED_RECORD_IN_PLAIN_PROFILE")),
        apply: (operations) => options.applyRemote(operations),
        acknowledge: async (actorId, vector) => {
          await repository.persistMailboxAcknowledgement(actorId, vector);
        },
        // Only proof against the record dead-letters it; key-store trouble waits.
        isRecordFailure: (error) =>
          !(error instanceof ProfileCryptoError) ||
          ["AUTHENTICATION_FAILED", "PROFILE_MISMATCH", "WRONG_KEY_VERSION"].includes(error.code),
        onDeadLetter: options.onDeadLetter,
      });
    })().finally(() => {
      draining = null;
    });
    return draining;
  };

  return {
    getStatus: async () => status,
    async start() {
      const crypto = options.crypto();
      mode = crypto?.mode === "encrypted" ? "encrypted" : "plain";
      const endpoint = desktopLinkEndpoint({
        platform: options.platform,
        configDir: options.configDir,
        profileRoot: options.profileRoot,
      });
      try {
        const mailboxPublicKey =
          mode === "encrypted" && crypto
            ? Buffer.from(await crypto.mailboxSealingPublicKey()).toString("base64url")
            : undefined;
        await writeDesktopEndpoint(options.configDir, {
          schemaVersion: 1,
          profileId: options.profileId(),
          profileRoot: options.profileRoot,
          profileMode: mode,
          endpoint,
          ...(mailboxPublicKey ? { mailboxPublicKey } : {}),
          mailboxQuotaBytes: MAILBOX_QUOTA_BYTES,
        });
        const secret = new Uint8Array(randomBytes(32));
        await writeLinkSecret(options.configDir, secret, options.protector);
        const created = createLocalIpcServer({
          endpoint,
          secret,
          profileMode: () => mode,
          handle,
          onSessionsChanged: (count) => {
            setStatus(count > 0 ? "live" : "offline");
            // A host that just (re)connected may have queued mailbox records.
            if (count > 0) void drain().catch(() => undefined);
          },
        });
        await created.start();
        server = created;
      } catch {
        setStatus("error");
      }
      void drain().catch(() => undefined);
      drainTimer = setInterval(() => void drain().catch(() => undefined), options.drainIntervalMs ?? DEFAULT_DRAIN_INTERVAL_MS);
      drainTimer.unref?.();
    },
    async stop() {
      if (drainTimer) clearInterval(drainTimer);
      drainTimer = null;
      const current = server;
      server = null;
      await current?.close();
      await draining?.catch(() => undefined);
      setStatus("offline");
    },
    drain,
    publishOperations(operations) {
      if (!server || operations.length === 0) return;
      const to = (session: LinkSession) => mode !== "encrypted" || session.pairingId !== null;
      for (let start = 0; start < operations.length; start += MAX_OPERATIONS_PER_MESSAGE) {
        server.broadcast(
          message("PUSH_OPERATIONS", { operations: operations.slice(start, start + MAX_OPERATIONS_PER_MESSAGE) }),
          to,
        );
      }
    },
    notifyPairingRevoked(pairingId) {
      server?.broadcast(message("LOCK", { reason: "revoked" }));
      server?.closePairingSessions(pairingId);
    },
    notifyLockChanged(locked) {
      server?.broadcast(statusEvent());
      if (locked) server?.broadcast(message("LOCK", { reason: "desktop-locked" }));
      else void drain().catch(() => undefined);
    },
  };
}
