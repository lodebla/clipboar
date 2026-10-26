import { stat } from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import {
  createNativeMessageId,
  NATIVE_PROTOCOL_VERSION,
  type NativeProfileMode,
} from "../src/shared/native-protocol";
import {
  DESKTOP_LINK_SECRET_FILE,
  readDesktopEndpoint,
  readLinkSecret,
  type DesktopEndpointDescriptor,
  type SecretProtector,
} from "../src-electron/sync/desktop-endpoint";
import {
  createLinkNonce,
  LINK_AUTH_TIMEOUT_MS,
  LinkConnection,
  linkProof,
  verifyLinkProof,
} from "../src-electron/sync/desktop-link";
import {
  createMailboxWriter,
  MailboxBusyError,
  MailboxFullError,
  type MailboxWriter,
} from "../src-electron/sync/mailbox";
import { DesktopRelayError, type DesktopRelay, type RelayedRequest } from "./host-runtime";

/**
 * Host → desktop relay (plan Task 12). Live while an authenticated link to
 * Electron's pipe is up (retried every few seconds); otherwise `PUSH_OPERATIONS`
 * are written to the profile's offline mailbox (sealed for encrypted
 * profiles, within the quota) and acknowledged as durably queued, and every
 * other request answers `DESKTOP_UNAVAILABLE`.
 */

export interface LocalDesktopRelayOptions {
  configDir: string;
  protector: SecretProtector;
  retryMs?: number;
  /** Deadline stamped on live requests (below the host's own timeout). */
  requestDeadlineMs?: number;
  /** How long creation waits for the first link attempt. */
  initialConnectMs?: number;
  now?: () => number;
}

interface PendingRequest {
  resolve(message: unknown): void;
  reject(error: DesktopRelayError): void;
  timer: ReturnType<typeof setTimeout>;
}

/** Actor id reported when the offline mailbox (not the desktop) acknowledges. */
export const MAILBOX_ACK_ACTOR = "offline-mailbox";

export async function createLocalDesktopRelay(options: LocalDesktopRelayOptions): Promise<DesktopRelay> {
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? 5_000;
  const deadlineMs = options.requestDeadlineMs ?? 14_000;
  let descriptor: DesktopEndpointDescriptor | null = null;
  let writer: { descriptor: DesktopEndpointDescriptor; mailbox: MailboxWriter } | null = null;
  let mailboxFull = false;
  let link: LinkConnection | null = null;
  let live = false;
  let liveMode: NativeProfileMode = "unknown";
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let secretCache: { key: string; secret: Uint8Array } | null = null;
  const pending = new Map<string, PendingRequest>();
  const listeners = new Set<(message: unknown) => void>();
  let firstAttempt: (() => void) | null = null;

  const emit = (message: unknown) => {
    for (const listener of listeners) listener(message);
  };
  /** Asks the host runtime to re-issue its STATUS (link or mode changed). */
  const statusChanged = () =>
    emit({
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      id: createNativeMessageId(),
      type: "STATUS",
      status: { hostVersion: "relay", desktop: live ? "live" : "offline", mailbox: "available", profile: liveMode },
    });

  const loadSecret = async (): Promise<Uint8Array | null> => {
    // Unprotecting may start PowerShell (DPAPI): only redo it when the file changed.
    let key: string;
    try {
      const info = await stat(path.join(options.configDir, DESKTOP_LINK_SECRET_FILE));
      key = `${info.mtimeMs}:${info.size}`;
    } catch {
      return null;
    }
    if (secretCache?.key === key) return secretCache.secret;
    const secret = await readLinkSecret(options.configDir, options.protector);
    secretCache = secret ? { key, secret } : null;
    return secret;
  };

  const scheduleRetry = () => {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void attempt();
    }, retryMs);
    retryTimer.unref?.();
  };

  const settleFirstAttempt = () => {
    firstAttempt?.();
    firstAttempt = null;
  };

  async function attempt(): Promise<void> {
    if (closed || link) return;
    descriptor = await readDesktopEndpoint(options.configDir);
    const secret = descriptor ? await loadSecret() : null;
    if (!descriptor || !secret || closed) {
      settleFirstAttempt();
      scheduleRetry();
      return;
    }
    const clientNonce = createLinkNonce();
    let serverNonce: string | null = null;
    const socket = createConnection(descriptor.endpoint);
    // A peer that accepts but never completes the handshake must not block retries.
    const handshakeTimer = setTimeout(() => {
      if (!live && link === connection) connection.close();
    }, LINK_AUTH_TIMEOUT_MS);
    handshakeTimer.unref?.();
    const connection: LinkConnection = new LinkConnection(
      socket,
      (message) => {
        if (!live) {
          if (message.type === "challenge" && serverNonce === null) {
            serverNonce = message.nonce;
            connection.send({
              link: 1,
              type: "auth",
              clientNonce,
              proof: linkProof(secret, "client", message.nonce, clientNonce),
            });
          } else if (
            message.type === "ready" &&
            serverNonce !== null &&
            verifyLinkProof(secret, "server", serverNonce, clientNonce, message.proof)
          ) {
            clearTimeout(handshakeTimer);
            live = true;
            liveMode = message.profileMode;
            mailboxFull = false;
            settleFirstAttempt();
            statusChanged();
          } else {
            connection.close();
          }
          return;
        }
        if (message.type === "response") {
          const request = pending.get(message.requestId);
          if (!request) return;
          pending.delete(message.requestId);
          clearTimeout(request.timer);
          request.resolve(message.message);
        } else if (message.type === "event") {
          emit(message.message);
        } else {
          connection.close();
        }
      },
      () => {
        clearTimeout(handshakeTimer);
        if (link === connection) link = null;
        const wasLive = live;
        live = false;
        liveMode = "unknown";
        for (const [id, request] of pending) {
          pending.delete(id);
          clearTimeout(request.timer);
          request.reject(new DesktopRelayError("DESKTOP_UNAVAILABLE", true));
        }
        settleFirstAttempt();
        if (wasLive) statusChanged();
        scheduleRetry();
      },
    );
    link = connection;
  }

  const mailboxWriter = async (): Promise<MailboxWriter | null> => {
    descriptor = (await readDesktopEndpoint(options.configDir)) ?? descriptor;
    if (!descriptor) return null;
    if (writer?.descriptor === descriptor) return writer.mailbox;
    writer = {
      descriptor,
      mailbox: createMailboxWriter({
        profileRoot: descriptor.profileRoot,
        profileId: descriptor.profileId,
        mode: descriptor.profileMode,
        ...(descriptor.mailboxPublicKey
          ? { publicKey: new Uint8Array(Buffer.from(descriptor.mailboxPublicKey, "base64url")) }
          : {}),
        quotaBytes: descriptor.mailboxQuotaBytes,
      }),
    };
    return writer.mailbox;
  };

  const relay: DesktopRelay = {
    state: () => (live ? "live" : "offline"),
    mailbox: () => (!descriptor ? "unavailable" : mailboxFull ? "full" : "available"),
    profileMode: () => (live ? liveMode : (descriptor?.profileMode ?? "unknown")),
    async forward(request: RelayedRequest) {
      const connection = link;
      if (live && connection) {
        const requestId = createNativeMessageId();
        return new Promise<unknown>((resolve, reject) => {
          // Past its deadline the desktop answers TIMEOUT or nothing: stop tracking it.
          const timer = setTimeout(() => {
            if (!pending.delete(requestId)) return;
            reject(new DesktopRelayError("TIMEOUT", true));
          }, deadlineMs + 1_000);
          timer.unref?.();
          pending.set(requestId, { resolve, reject, timer });
          const sent = connection.send({
            link: 1,
            type: "request",
            requestId,
            deadline: now() + deadlineMs,
            message: request,
          });
          if (!sent) {
            pending.delete(requestId);
            clearTimeout(timer);
            reject(new DesktopRelayError("RESPONSE_TOO_LARGE", false));
          }
        });
      }
      if (request.type !== "PUSH_OPERATIONS") throw new DesktopRelayError("DESKTOP_UNAVAILABLE", true);
      const mailbox = await mailboxWriter();
      if (!mailbox) throw new DesktopRelayError("DESKTOP_UNAVAILABLE", true);
      try {
        await mailbox.write(request.operations);
        mailboxFull = false;
      } catch (error) {
        if (error instanceof MailboxFullError) {
          mailboxFull = true;
          throw new DesktopRelayError("MAILBOX_FULL", false);
        }
        if (error instanceof MailboxBusyError) throw new DesktopRelayError("DESKTOP_UNAVAILABLE", true);
        throw new DesktopRelayError("INTERNAL", true);
      }
      return {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        id: createNativeMessageId(),
        type: "ACK",
        ack: {
          actorId: MAILBOX_ACK_ACTOR,
          vector: {},
          operationIds: request.operations.map((operation) => operation.operationId),
        },
      };
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      link?.close();
    },
  };

  // Wait briefly for the first attempt so the first HELLO reports real state.
  await new Promise<void>((resolve) => {
    firstAttempt = resolve;
    const timer = setTimeout(settleFirstAttempt, options.initialConnectMs ?? 1_500);
    timer.unref?.();
    void attempt();
  });
  return relay;
}
