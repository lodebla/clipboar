import { unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import {
  createNativeError,
  createNativeMessageId,
  NATIVE_ERROR_MESSAGES,
  parseNativeMessage,
  type NativeMessage,
  type NativeProfileMode,
} from "../../src/shared/native-protocol";
import {
  createLinkNonce,
  LINK_AUTH_TIMEOUT_MS,
  LinkConnection,
  linkProof,
  verifyLinkProof,
} from "./desktop-link";

/**
 * Electron end of the authenticated local link (plan Task 12). Accepts
 * native-host connections on the per-profile pipe/socket, requires the
 * mutual HMAC handshake before any request, enforces request deadlines,
 * validates every relayed message, and dispatches it to `handle`.
 */

export type RelayedDesktopRequest = Extract<
  NativeMessage,
  { type: "PAIR_REQUEST" | "OPEN_KEY_SESSION" | "PUSH_OPERATIONS" | "PULL_OPERATIONS" | "ACK" | "LOCK" }
>;

/**
 * One authenticated host connection (one browser). A successful key handoff
 * binds it to that browser's pairing; revoking the pairing closes it.
 */
export interface LinkSession {
  readonly pairingId: string | null;
  bind(pairingId: string): void;
}

export interface LocalIpcServerOptions {
  endpoint: string;
  secret: Uint8Array;
  profileMode(): NativeProfileMode;
  /** Returns the reply (a native message without replyTo). */
  handle(request: RelayedDesktopRequest, session: LinkSession): Promise<NativeMessage>;
  onSessionsChanged?(count: number): void;
  now?: () => number;
}

export interface LocalIpcServer {
  start(): Promise<void>;
  /** Sends an unsolicited event to every authenticated host (optionally filtered). */
  broadcast(message: NativeMessage, to?: (session: LinkSession) => boolean): void;
  sessions(): number;
  /** Closes every authenticated session bound to `pairingId`. */
  closePairingSessions(pairingId: string): void;
  close(): Promise<void>;
}

const RELAYED_TYPES = new Set(["PAIR_REQUEST", "OPEN_KEY_SESSION", "PUSH_OPERATIONS", "PULL_OPERATIONS", "ACK", "LOCK"]);

export function createLocalIpcServer(options: LocalIpcServerOptions): LocalIpcServer {
  const now = options.now ?? Date.now;
  const authenticated = new Set<LinkConnection>();
  const bindings = new Map<LinkConnection, string>();
  const sessions = new Map<LinkConnection, LinkSession>();
  const connections = new Set<LinkConnection>();
  let server: Server | null = null;

  const changed = () => options.onSessionsChanged?.(authenticated.size);

  const errorReply = (code: "TIMEOUT" | "INVALID_MESSAGE" | "INTERNAL", retryable: boolean) =>
    createNativeError(createNativeMessageId(), { code, message: NATIVE_ERROR_MESSAGES[code], retryable });

  const accept = (socket: Socket): void => {
    const nonce = createLinkNonce();
    let ready = false;
    const session: LinkSession = {
      get pairingId() {
        return bindings.get(connection) ?? null;
      },
      bind(pairingId) {
        bindings.set(connection, pairingId);
      },
    };
    const connection: LinkConnection = new LinkConnection(
      socket,
      (message) => {
        if (!ready) {
          if (
            message.type !== "auth" ||
            !verifyLinkProof(options.secret, "client", nonce, message.clientNonce, message.proof)
          ) {
            connection.close();
            return;
          }
          ready = true;
          clearTimeout(authTimer);
          authenticated.add(connection);
          connection.send({
            link: 1,
            type: "ready",
            proof: linkProof(options.secret, "server", nonce, message.clientNonce),
            profileMode: options.profileMode(),
          });
          changed();
          return;
        }
        if (message.type !== "request") {
          connection.close();
          return;
        }
        const { requestId, deadline } = message;
        const respond = (reply: NativeMessage) =>
          connection.send({ link: 1, type: "response", requestId, message: reply });
        if (now() > deadline) {
          respond(errorReply("TIMEOUT", true));
          return;
        }
        const parsed = parseNativeMessage(message.message, "to-host", {
          requireEncryptedBodies: options.profileMode() === "encrypted",
        });
        if (!parsed.ok || !RELAYED_TYPES.has(parsed.message.type)) {
          respond(parsed.ok ? errorReply("INVALID_MESSAGE", false) : createNativeError(createNativeMessageId(), parsed.error));
          return;
        }
        options.handle(parsed.message as RelayedDesktopRequest, session).then(
          (reply) => {
            // A reply after the deadline is useless to the host: it already timed out.
            respond(now() > deadline ? errorReply("TIMEOUT", true) : reply);
          },
          () => respond(errorReply("INTERNAL", true)),
        );
      },
      () => {
        clearTimeout(authTimer);
        connections.delete(connection);
        bindings.delete(connection);
        sessions.delete(connection);
        if (authenticated.delete(connection)) changed();
      },
    );
    connections.add(connection);
    sessions.set(connection, session);
    const authTimer = setTimeout(() => {
      if (!ready) connection.close();
    }, LINK_AUTH_TIMEOUT_MS);
    connection.send({ link: 1, type: "challenge", nonce });
  };

  return {
    async start() {
      if (server) return;
      if (process.platform !== "win32") await unlink(options.endpoint).catch(() => undefined);
      const created = createServer(accept);
      await new Promise<void>((resolve, reject) => {
        created.once("error", reject);
        created.listen(options.endpoint, () => {
          created.off("error", reject);
          resolve();
        });
      });
      server = created;
    },
    broadcast(message, to) {
      for (const connection of authenticated) {
        const session = sessions.get(connection);
        if (to && (!session || !to(session))) continue;
        connection.send({ link: 1, type: "event", message });
      }
    },
    sessions: () => authenticated.size,
    closePairingSessions(pairingId) {
      for (const [connection, bound] of bindings) if (bound === pairingId) connection.close();
    },
    async close() {
      const current = server;
      server = null;
      for (const connection of connections) connection.close();
      connections.clear();
      if (authenticated.size > 0) {
        authenticated.clear();
        changed();
      }
      if (!current) return;
      await new Promise<void>((resolve) => current.close(() => resolve()));
      if (process.platform !== "win32") await unlink(options.endpoint).catch(() => undefined);
    },
  };
}
