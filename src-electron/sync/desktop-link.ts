import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";
import {
  MAX_TRANSFER_BYTES,
  NativeMessageParser,
  type NativeProfileMode,
} from "../../src/shared/native-protocol";

/**
 * Local link between the native host and Electron (plan Task 12): a named
 * pipe / Unix socket carrying 4-byte little-endian length-prefixed JSON.
 *
 * Handshake (mutual proof of the per-start installation secret):
 *   server → { link: 1, type: "challenge", nonce }
 *   client → { link: 1, type: "auth", clientNonce, proof: HMAC(secret, "client"‖nonce‖clientNonce) }
 *   server → { link: 1, type: "ready", proof: HMAC(secret, "server"‖nonce‖clientNonce), profileMode }
 * Then requests carry id, deadline (epoch ms), and one native-protocol
 * message (validated by the receiver); responses echo the id; events are
 * unsolicited desktop messages. Frames are bounded to one reassembled
 * native transfer plus envelope slack.
 */

export const DESKTOP_LINK_VERSION = 1;
export const MAX_LINK_FRAME_BYTES = MAX_TRANSFER_BYTES + 64 * 1024;
export const LINK_AUTH_TIMEOUT_MS = 5_000;
const NONCE_BYTES = 32;
const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export type LinkMessage =
  | { link: 1; type: "challenge"; nonce: string }
  | { link: 1; type: "auth"; clientNonce: string; proof: string }
  | { link: 1; type: "ready"; proof: string; profileMode: NativeProfileMode }
  | { link: 1; type: "request"; requestId: string; deadline: number; message: unknown }
  | { link: 1; type: "response"; requestId: string; message: unknown }
  | { link: 1; type: "event"; message: unknown };

export function createLinkNonce(): string {
  return randomBytes(NONCE_BYTES).toString("base64url");
}

export function linkProof(
  secret: Uint8Array,
  role: "client" | "server",
  serverNonce: string,
  clientNonce: string,
): string {
  return createHmac("sha256", secret).update(`${role}\n${serverNonce}\n${clientNonce}`).digest("base64url");
}

export function verifyLinkProof(
  secret: Uint8Array,
  role: "client" | "server",
  serverNonce: string,
  clientNonce: string,
  proof: string,
): boolean {
  const expected = Buffer.from(linkProof(secret, role, serverNonce, clientNonce));
  const actual = Buffer.from(proof);
  return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
}

export function parseLinkMessage(value: unknown): LinkMessage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.link !== DESKTOP_LINK_VERSION) return null;
  const keys = Object.keys(record).sort().join(",");
  const isNonce = (candidate: unknown) =>
    typeof candidate === "string" && /^[A-Za-z0-9_-]{43}$/.test(candidate);
  switch (record.type) {
    case "challenge":
      return keys === "link,nonce,type" && isNonce(record.nonce)
        ? { link: 1, type: "challenge", nonce: record.nonce as string }
        : null;
    case "auth":
      return keys === "clientNonce,link,proof,type" && isNonce(record.clientNonce) && isNonce(record.proof)
        ? { link: 1, type: "auth", clientNonce: record.clientNonce as string, proof: record.proof as string }
        : null;
    case "ready":
      return keys === "link,profileMode,proof,type" &&
        isNonce(record.proof) &&
        ["plain", "encrypted", "unknown"].includes(record.profileMode as string)
        ? {
            link: 1,
            type: "ready",
            proof: record.proof as string,
            profileMode: record.profileMode as NativeProfileMode,
          }
        : null;
    case "request":
      return keys === "deadline,link,message,requestId,type" &&
        typeof record.requestId === "string" &&
        ID_PATTERN.test(record.requestId) &&
        Number.isSafeInteger(record.deadline)
        ? {
            link: 1,
            type: "request",
            requestId: record.requestId,
            deadline: record.deadline as number,
            message: record.message,
          }
        : null;
    case "response":
      return keys === "link,message,requestId,type" &&
        typeof record.requestId === "string" &&
        ID_PATTERN.test(record.requestId)
        ? { link: 1, type: "response", requestId: record.requestId, message: record.message }
        : null;
    case "event":
      return keys === "link,message,type" ? { link: 1, type: "event", message: record.message } : null;
    default:
      return null;
  }
}

/**
 * Framed JSON over a socket. Invalid frames or oversized output close the
 * connection: a link peer is trusted only after authentication and never
 * needs lenient recovery.
 */
export class LinkConnection {
  private readonly parser = new NativeMessageParser({ maxBytes: MAX_LINK_FRAME_BYTES });
  private closed = false;

  constructor(
    readonly socket: Socket,
    onMessage: (message: LinkMessage) => void,
    onClose: () => void,
  ) {
    socket.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      for (const frame of this.parser.push(chunk)) {
        const message = frame.ok ? parseLinkMessage(frame.value) : null;
        if (!message) {
          this.close();
          return;
        }
        onMessage(message);
        if (this.closed) return;
      }
    });
    socket.on("error", () => this.close());
    socket.on("close", () => {
      if (!this.closed) this.closed = true;
      onClose();
    });
  }

  send(message: LinkMessage): boolean {
    if (this.closed) return false;
    const body = Buffer.from(JSON.stringify(message), "utf8");
    if (body.byteLength > MAX_LINK_FRAME_BYTES) return false;
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.byteLength, 0);
    this.socket.write(Buffer.concat([header, body]));
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
  }

  get isClosed(): boolean {
    return this.closed;
  }
}
