import {
  decodeBase64Url,
  parseSyncOperation,
  type RevisionVector,
  type SyncOperation,
} from "./sync-contracts";
import { isRecord } from "./type-guards";


/**
 * Versioned native-messaging protocol (plan Task 11) spoken between the
 * browser extension and the native host, which relays requests to the
 * desktop app (live IPC or offline mailbox, Task 12).
 *
 * Every message is a JSON object `{ protocolVersion, id, type, replyTo?, … }`
 * with an exact key set per type. Replies echo the request id in `replyTo`;
 * unsolicited events carry no `replyTo`. Validation is direction-aware:
 * a side only accepts the message types the other side may send. When the
 * profile is encrypted, no message may carry a plaintext (`mode: "none"`)
 * sync body in either direction.
 *
 * Framing follows the WebExtension native-messaging wire format: a 4-byte
 * little-endian length followed by UTF-8 JSON. This protocol caps a frame at
 * 1 MiB (stricter than the browser's own limits). A larger logical message
 * (e.g. an operation carrying an image) travels as consecutive `CHUNK`
 * messages that the receiver reassembles, bounded to 64 MiB, and then
 * validates like any other message.
 */

export const NATIVE_HOST_NAME = "com.lorenzo.clipboard_manager";
export const NATIVE_PROTOCOL_VERSION = 1 as const;
export const SUPPORTED_NATIVE_PROTOCOL_VERSIONS: readonly number[] = [NATIVE_PROTOCOL_VERSION];
export const MAX_NATIVE_MESSAGE_BYTES = 1_048_576;
export const MAX_OPERATIONS_PER_MESSAGE = 256;
export const MAX_PULL_LIMIT = MAX_OPERATIONS_PER_MESSAGE;
/** Raw bytes per CHUNK (Base64URL-encoded, the frame stays below 1 MiB). */
export const MAX_CHUNK_DATA_BYTES = 512 * 1024;
export const MAX_TRANSFER_CHUNKS = 128;
export const MAX_TRANSFER_BYTES = MAX_CHUNK_DATA_BYTES * MAX_TRANSFER_CHUNKS;

const ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_ACTOR_ID_CHARS = 128;
const MAX_VECTOR_ENTRIES = 1024;
const MAX_KEY_MATERIAL_CHARS = 2048;
const MAX_LABEL_CHARS = 64;
const MAX_VERSION_CHARS = 32;
const MAX_DIAGNOSTIC_ENTRIES = 32;
const MAX_DIAGNOSTIC_STRING_CHARS = 128;
const DIAGNOSTIC_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;
const PAIRING_CODE_PATTERN = /^[A-Z0-9]{6,12}$/;
const MAX_CHUNK_DATA_CHARS = Math.ceil((MAX_CHUNK_DATA_BYTES * 4) / 3) + 4;

export type NativeErrorCode =
  | "FRAME_TOO_LARGE"
  | "MALFORMED_JSON"
  | "INVALID_MESSAGE"
  | "INVALID_ID"
  | "UNKNOWN_TYPE"
  | "UNSUPPORTED_VERSION"
  | "HANDSHAKE_REQUIRED"
  | "PROFILE_UNKNOWN"
  | "TRANSFER_INVALID"
  | "PLAINTEXT_IN_ENCRYPTED_PROFILE"
  | "DESKTOP_UNAVAILABLE"
  | "PROFILE_LOCKED"
  | "NOT_PAIRED"
  | "MAILBOX_FULL"
  | "RESPONSE_TOO_LARGE"
  | "TIMEOUT"
  | "INTERNAL";

const NATIVE_ERROR_CODES: readonly NativeErrorCode[] = [
  "FRAME_TOO_LARGE",
  "MALFORMED_JSON",
  "INVALID_MESSAGE",
  "INVALID_ID",
  "UNKNOWN_TYPE",
  "UNSUPPORTED_VERSION",
  "HANDSHAKE_REQUIRED",
  "PROFILE_UNKNOWN",
  "TRANSFER_INVALID",
  "PLAINTEXT_IN_ENCRYPTED_PROFILE",
  "DESKTOP_UNAVAILABLE",
  "PROFILE_LOCKED",
  "NOT_PAIRED",
  "MAILBOX_FULL",
  "RESPONSE_TOO_LARGE",
  "TIMEOUT",
  "INTERNAL",
];

/**
 * Fixed description per code. Relayed errors are re-issued with these texts,
 * so no free-form (possibly content-bearing) string crosses the relay.
 */
export const NATIVE_ERROR_MESSAGES: Readonly<Record<NativeErrorCode, string>> = {
  FRAME_TOO_LARGE: "Frame exceeds 1 MiB",
  MALFORMED_JSON: "Invalid JSON message",
  INVALID_MESSAGE: "Malformed message",
  INVALID_ID: "Message id is missing or malformed",
  UNKNOWN_TYPE: "Unknown or unexpected message type",
  UNSUPPORTED_VERSION: "Protocol version is not supported",
  HANDSHAKE_REQUIRED: "Send HELLO before other requests",
  PROFILE_UNKNOWN: "The profile encryption mode is not known yet",
  TRANSFER_INVALID: "Chunked transfer is out of order or too large",
  PLAINTEXT_IN_ENCRYPTED_PROFILE: "Encrypted profiles never relay plaintext sync bodies",
  DESKTOP_UNAVAILABLE: "The desktop app is not reachable",
  PROFILE_LOCKED: "The desktop profile is locked",
  NOT_PAIRED: "This browser is not paired with the desktop app",
  MAILBOX_FULL: "The offline mailbox is full",
  RESPONSE_TOO_LARGE: "Reply exceeds the transfer limit",
  TIMEOUT: "The request timed out",
  INTERNAL: "Internal relay error",
};

export interface NativeError {
  code: NativeErrorCode;
  /** Short reason; `NATIVE_ERROR_MESSAGES[code]` whenever it crossed the relay. */
  message: string;
  retryable: boolean;
  supportedVersions?: number[];
}

interface MessageBase<T extends NativeMessageType> {
  protocolVersion: typeof NATIVE_PROTOCOL_VERSION;
  id: string;
  type: T;
  replyTo?: string;
}

export type NativeClientKind = "chrome" | "edge" | "firefox" | "probe";
export type DesktopLinkState = "live" | "offline";
export type MailboxState = "available" | "full" | "unavailable";
/** Encryption mode of the profile served, as far as the host knows it. */
export type NativeProfileMode = "plain" | "encrypted" | "unknown";

export interface HelloMessage extends MessageBase<"HELLO"> {
  client: { kind: NativeClientKind; actorId?: string; extensionVersion?: string };
  /** Declared profile; `encrypted` enables the plaintext guard for the session. */
  profile?: { profileId: string; mode: "plain" | "encrypted" };
}

export interface StatusMessage extends MessageBase<"STATUS"> {
  status: {
    hostVersion: string;
    desktop: DesktopLinkState;
    mailbox: MailboxState;
    /** `encrypted` makes both sides reject plaintext sync bodies. */
    profile: NativeProfileMode;
  };
}

export interface PairRequestMessage extends MessageBase<"PAIR_REQUEST"> {
  /**
   * Browser identity public key (Base64URL SPKI), a display label, and the
   * short-lived code the desktop displays (proof the user saw both surfaces).
   */
  pairing: { browserIdentityKey: string; browserLabel: string; pairingCode: string };
}

export interface PairResultMessage extends MessageBase<"PAIR_RESULT"> {
  result: {
    status: "pending" | "approved" | "rejected" | "revoked";
    pairingId?: string;
    desktopIdentityKey?: string;
    pairingGeneration?: number;
    /** Desktop profile the pairing belongs to (required once approved). */
    profileId?: string;
    /** Expiry of a pending pairing (its code). */
    expiresAt?: number;
  };
}

/**
 * Key handoff (Task 13). The request carries the browser's ephemeral ECDH
 * key and a nonce bound to profile and pairing, signed by the browser's
 * paired identity key (`browserSignature`); the reply echoes them and
 * adds the desktop's ephemeral key, the wrapped profile key, the desktop
 * signature over the transcript, and its expiry. The relay only sees public
 * keys and ciphertext.
 */
export interface OpenKeySessionMessage extends MessageBase<"OPEN_KEY_SESSION"> {
  session: {
    profileId: string;
    pairingId: string;
    browserEphemeralKey: string;
    nonce: string;
    browserSignature: string;
    desktopEphemeralKey?: string;
    wrappedKey?: string;
    signature?: string;
    expiresAt?: number;
  };
}

export interface PushOperationsMessage extends MessageBase<"PUSH_OPERATIONS"> {
  operations: SyncOperation[];
}

export interface PullOperationsMessage extends MessageBase<"PULL_OPERATIONS"> {
  since: RevisionVector;
  limit: number;
}

export interface AckMessage extends MessageBase<"ACK"> {
  ack: { actorId: string; vector: RevisionVector; operationIds?: string[] };
}

export interface LockMessage extends MessageBase<"LOCK"> {
  reason?: "user" | "revoked" | "desktop-locked";
}

export interface DiagnosticsMessage extends MessageBase<"DIAGNOSTICS"> {
  /** Present in replies only: flat, content-free counters and codes. */
  diagnostics?: Record<string, string | number | boolean>;
}

export interface ErrorMessage extends MessageBase<"ERROR"> {
  error: NativeError;
}

/** One slice of a logical message too large for a single frame. */
export interface ChunkMessage extends MessageBase<"CHUNK"> {
  chunk: { transferId: string; index: number; count: number; data: string };
}

export type NativeMessage =
  | HelloMessage
  | StatusMessage
  | PairRequestMessage
  | PairResultMessage
  | OpenKeySessionMessage
  | PushOperationsMessage
  | PullOperationsMessage
  | AckMessage
  | LockMessage
  | DiagnosticsMessage
  | ErrorMessage
  | ChunkMessage;

export type NativeMessageType =
  | "HELLO"
  | "STATUS"
  | "PAIR_REQUEST"
  | "PAIR_RESULT"
  | "OPEN_KEY_SESSION"
  | "PUSH_OPERATIONS"
  | "PULL_OPERATIONS"
  | "ACK"
  | "LOCK"
  | "DIAGNOSTICS"
  | "ERROR"
  | "CHUNK";

/** `to-host`: browser → host (→ desktop). `to-browser`: host (desktop) → browser. */
export type NativeDirection = "to-host" | "to-browser";

const TYPES_BY_DIRECTION: Record<NativeDirection, readonly NativeMessageType[]> = {
  "to-host": [
    "HELLO",
    "PAIR_REQUEST",
    "OPEN_KEY_SESSION",
    "PUSH_OPERATIONS",
    "PULL_OPERATIONS",
    "ACK",
    "LOCK",
    "DIAGNOSTICS",
    "CHUNK",
  ],
  "to-browser": [
    "STATUS",
    "PAIR_RESULT",
    "OPEN_KEY_SESSION",
    "PUSH_OPERATIONS",
    "ACK",
    "LOCK",
    "DIAGNOSTICS",
    "ERROR",
    "CHUNK",
  ],
};

/** Reply type the desktop/host must answer each request with (ERROR aside). */
export const NATIVE_REPLY_TYPE: Readonly<
  Record<Exclude<NativeMessageType, "STATUS" | "PAIR_RESULT" | "ERROR" | "CHUNK">, NativeMessageType>
> = {
  HELLO: "STATUS",
  PAIR_REQUEST: "PAIR_RESULT",
  OPEN_KEY_SESSION: "OPEN_KEY_SESSION",
  PUSH_OPERATIONS: "ACK",
  PULL_OPERATIONS: "PUSH_OPERATIONS",
  ACK: "STATUS",
  LOCK: "STATUS",
  DIAGNOSTICS: "DIAGNOSTICS",
};

const ALL_TYPES = new Set<string>([...TYPES_BY_DIRECTION["to-host"], ...TYPES_BY_DIRECTION["to-browser"]]);

const BODY_KEYS: Record<NativeMessageType, readonly string[]> = {
  HELLO: ["client", "profile"],
  STATUS: ["status"],
  PAIR_REQUEST: ["pairing"],
  PAIR_RESULT: ["result"],
  OPEN_KEY_SESSION: ["session"],
  PUSH_OPERATIONS: ["operations"],
  PULL_OPERATIONS: ["since", "limit"],
  ACK: ["ack"],
  LOCK: ["reason"],
  DIAGNOSTICS: ["diagnostics"],
  ERROR: ["error"],
  CHUNK: ["chunk"],
};

export type NativeParseResult =
  | { ok: true; message: NativeMessage }
  | { ok: false; error: NativeError; replyTo?: string };

export interface NativeParseOptions {
  /** The session's profile is encrypted: reject plaintext sync bodies. */
  requireEncryptedBodies?: boolean;
}

export function parseNativeMessage(
  value: unknown,
  direction: NativeDirection,
  options: NativeParseOptions = {},
): NativeParseResult {
  if (!isRecord(value)) return fail("INVALID_MESSAGE", "Message must be a JSON object");
  const replyTo = typeof value.id === "string" && ID_PATTERN.test(value.id) ? value.id : undefined;
  if (!isInteger(value.protocolVersion) || value.protocolVersion < 1) {
    return fail("INVALID_MESSAGE", "Missing protocol version", replyTo);
  }
  if (!SUPPORTED_NATIVE_PROTOCOL_VERSIONS.includes(value.protocolVersion)) {
    return {
      ok: false,
      replyTo,
      error: {
        code: "UNSUPPORTED_VERSION",
        message: `Protocol version ${value.protocolVersion} is not supported`,
        retryable: false,
        supportedVersions: [...SUPPORTED_NATIVE_PROTOCOL_VERSIONS],
      },
    };
  }
  if (replyTo === undefined) return fail("INVALID_ID", "Message id is missing or malformed");
  const type = value.type;
  if (typeof type !== "string" || !ALL_TYPES.has(type)) {
    return fail("UNKNOWN_TYPE", "Unknown message type", replyTo);
  }
  if (!TYPES_BY_DIRECTION[direction].includes(type as NativeMessageType)) {
    return fail("UNKNOWN_TYPE", `${type} is not accepted in this direction`, replyTo);
  }
  const messageType = type as NativeMessageType;
  if (value.replyTo !== undefined && !(typeof value.replyTo === "string" && ID_PATTERN.test(value.replyTo))) {
    return fail("INVALID_ID", "replyTo is malformed", replyTo);
  }
  const allowed = new Set(["protocolVersion", "id", "type", "replyTo", ...BODY_KEYS[messageType]]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    return fail("INVALID_MESSAGE", `Unexpected field in ${messageType}`, replyTo);
  }
  const header = {
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    id: value.id as string,
    ...(value.replyTo === undefined ? {} : { replyTo: value.replyTo as string }),
  };
  const message = parseBody(messageType, value, direction, header);
  if (!message) return fail("INVALID_MESSAGE", `Malformed ${messageType}`, replyTo);
  if (
    options.requireEncryptedBodies &&
    message.type === "PUSH_OPERATIONS" &&
    message.operations.some((operation) => operation.encryptedBody.mode === "none")
  ) {
    return fail(
      "PLAINTEXT_IN_ENCRYPTED_PROFILE",
      "Encrypted profiles never relay plaintext sync bodies",
      replyTo,
    );
  }
  return { ok: true, message };
}

type Header = Pick<MessageBase<NativeMessageType>, "protocolVersion" | "id" | "replyTo">;

function parseBody(
  type: NativeMessageType,
  value: Record<string, unknown>,
  direction: NativeDirection,
  header: Header,
): NativeMessage | null {
  switch (type) {
    case "HELLO": {
      const client = value.client;
      if (!isRecord(client) || !hasOnlyKeys(client, ["kind", "actorId", "extensionVersion"])) return null;
      if (!["chrome", "edge", "firefox", "probe"].includes(client.kind as string)) return null;
      if (client.actorId !== undefined && !isBoundedString(client.actorId, MAX_ACTOR_ID_CHARS)) return null;
      if (client.extensionVersion !== undefined && !isBoundedString(client.extensionVersion, MAX_VERSION_CHARS)) {
        return null;
      }
      let profile: HelloMessage["profile"];
      if (value.profile !== undefined) {
        const candidate = value.profile;
        if (!isRecord(candidate) || !hasOnlyKeys(candidate, ["profileId", "mode"])) return null;
        if (!isBoundedString(candidate.profileId, MAX_ACTOR_ID_CHARS)) return null;
        if (candidate.mode !== "plain" && candidate.mode !== "encrypted") return null;
        profile = { profileId: candidate.profileId, mode: candidate.mode };
      }
      return {
        ...header,
        type,
        client: {
          kind: client.kind as NativeClientKind,
          ...(client.actorId === undefined ? {} : { actorId: client.actorId as string }),
          ...(client.extensionVersion === undefined
            ? {}
            : { extensionVersion: client.extensionVersion as string }),
        },
        ...(profile ? { profile } : {}),
      };
    }
    case "STATUS": {
      const status = value.status;
      if (!isRecord(status) || !hasExactKeys(status, ["hostVersion", "desktop", "mailbox", "profile"])) {
        return null;
      }
      if (!isBoundedString(status.hostVersion, MAX_VERSION_CHARS)) return null;
      if (status.desktop !== "live" && status.desktop !== "offline") return null;
      if (!["available", "full", "unavailable"].includes(status.mailbox as string)) return null;
      if (!["plain", "encrypted", "unknown"].includes(status.profile as string)) return null;
      return {
        ...header,
        type,
        status: {
          hostVersion: status.hostVersion,
          desktop: status.desktop,
          mailbox: status.mailbox as MailboxState,
          profile: status.profile as NativeProfileMode,
        },
      };
    }
    case "PAIR_REQUEST": {
      const pairing = value.pairing;
      if (!isRecord(pairing) || !hasExactKeys(pairing, ["browserIdentityKey", "browserLabel", "pairingCode"])) {
        return null;
      }
      if (!isKeyMaterial(pairing.browserIdentityKey)) return null;
      if (!isBoundedString(pairing.browserLabel, MAX_LABEL_CHARS)) return null;
      if (typeof pairing.pairingCode !== "string" || !PAIRING_CODE_PATTERN.test(pairing.pairingCode)) return null;
      return {
        ...header,
        type,
        pairing: {
          browserIdentityKey: pairing.browserIdentityKey,
          browserLabel: pairing.browserLabel,
          pairingCode: pairing.pairingCode,
        },
      };
    }
    case "PAIR_RESULT": {
      const result = value.result;
      if (
        !isRecord(result) ||
        !hasOnlyKeys(result, ["status", "pairingId", "desktopIdentityKey", "pairingGeneration", "profileId", "expiresAt"])
      ) {
        return null;
      }
      if (!["pending", "approved", "rejected", "revoked"].includes(result.status as string)) return null;
      if (result.pairingId !== undefined && !isId(result.pairingId)) return null;
      if (result.desktopIdentityKey !== undefined && !isKeyMaterial(result.desktopIdentityKey)) return null;
      if (result.pairingGeneration !== undefined && !isNonNegativeInteger(result.pairingGeneration)) return null;
      if (result.expiresAt !== undefined && !isNonNegativeInteger(result.expiresAt)) return null;
      if (result.profileId !== undefined && !isBoundedString(result.profileId, MAX_ACTOR_ID_CHARS)) return null;
      if (
        result.status === "approved" &&
        (result.pairingId === undefined || result.desktopIdentityKey === undefined || result.profileId === undefined)
      ) {
        return null;
      }
      return {
        ...header,
        type,
        result: {
          status: result.status as PairResultMessage["result"]["status"],
          ...(result.pairingId === undefined ? {} : { pairingId: result.pairingId as string }),
          ...(result.desktopIdentityKey === undefined
            ? {}
            : { desktopIdentityKey: result.desktopIdentityKey as string }),
          ...(result.pairingGeneration === undefined
            ? {}
            : { pairingGeneration: result.pairingGeneration as number }),
          ...(result.profileId === undefined ? {} : { profileId: result.profileId as string }),
          ...(result.expiresAt === undefined ? {} : { expiresAt: result.expiresAt as number }),
        },
      };
    }
    case "OPEN_KEY_SESSION": {
      const session = value.session;
      const baseKeys = ["profileId", "pairingId", "browserEphemeralKey", "nonce", "browserSignature"];
      const replyKeys = ["desktopEphemeralKey", "wrappedKey", "signature", "expiresAt"];
      const keys = direction === "to-host" ? baseKeys : [...baseKeys, ...replyKeys];
      if (!isRecord(session) || !hasExactKeys(session, keys)) return null;
      if (!isBoundedString(session.profileId, MAX_ACTOR_ID_CHARS) || !isId(session.pairingId)) return null;
      if (!isKeyMaterial(session.browserEphemeralKey) || !isKeyMaterial(session.nonce)) return null;
      if (!isKeyMaterial(session.browserSignature)) return null;
      if (direction === "to-browser") {
        if (!isKeyMaterial(session.desktopEphemeralKey)) return null;
        if (!isKeyMaterial(session.wrappedKey) || !isKeyMaterial(session.signature)) return null;
        if (!isNonNegativeInteger(session.expiresAt)) return null;
      }
      return {
        ...header,
        type,
        session: {
          profileId: session.profileId,
          pairingId: session.pairingId,
          browserEphemeralKey: session.browserEphemeralKey,
          nonce: session.nonce,
          browserSignature: session.browserSignature,
          ...(direction === "to-browser"
            ? {
                desktopEphemeralKey: session.desktopEphemeralKey as string,
                wrappedKey: session.wrappedKey as string,
                signature: session.signature as string,
                expiresAt: session.expiresAt as number,
              }
            : {}),
        },
      };
    }
    case "PUSH_OPERATIONS": {
      const operations = value.operations;
      if (!Array.isArray(operations) || operations.length > MAX_OPERATIONS_PER_MESSAGE) return null;
      const parsed: SyncOperation[] = [];
      const seen = new Set<string>();
      for (const operation of operations) {
        const candidate = parseSyncOperation(operation);
        if (!candidate || seen.has(candidate.operationId)) return null;
        seen.add(candidate.operationId);
        parsed.push(candidate);
      }
      return { ...header, type, operations: parsed };
    }
    case "PULL_OPERATIONS": {
      const since = parseRevisionVector(value.since);
      if (!since) return null;
      if (!isInteger(value.limit) || value.limit < 1 || value.limit > MAX_PULL_LIMIT) return null;
      return { ...header, type, since, limit: value.limit };
    }
    case "ACK": {
      const ack = value.ack;
      if (!isRecord(ack) || !hasOnlyKeys(ack, ["actorId", "vector", "operationIds"])) return null;
      if (!isBoundedString(ack.actorId, MAX_ACTOR_ID_CHARS)) return null;
      const vector = parseRevisionVector(ack.vector);
      if (!vector) return null;
      let operationIds: string[] | undefined;
      if (ack.operationIds !== undefined) {
        if (
          !Array.isArray(ack.operationIds) ||
          ack.operationIds.length > MAX_OPERATIONS_PER_MESSAGE ||
          !ack.operationIds.every((id) => isBoundedString(id, MAX_ACTOR_ID_CHARS))
        ) {
          return null;
        }
        operationIds = [...(ack.operationIds as string[])];
      }
      return {
        ...header,
        type,
        ack: { actorId: ack.actorId, vector, ...(operationIds ? { operationIds } : {}) },
      };
    }
    case "LOCK": {
      if (value.reason === undefined) return { ...header, type };
      if (!["user", "revoked", "desktop-locked"].includes(value.reason as string)) return null;
      return { ...header, type, reason: value.reason as LockMessage["reason"] };
    }
    case "DIAGNOSTICS": {
      if (value.diagnostics === undefined) {
        return direction === "to-host" ? { ...header, type } : null;
      }
      if (direction === "to-host") return null;
      const diagnostics = parseDiagnostics(value.diagnostics);
      return diagnostics ? { ...header, type, diagnostics } : null;
    }
    case "ERROR": {
      const error = parseNativeError(value.error);
      return error ? { ...header, type, error } : null;
    }
    case "CHUNK": {
      const chunk = value.chunk;
      if (!isRecord(chunk) || !hasExactKeys(chunk, ["transferId", "index", "count", "data"])) return null;
      if (!isId(chunk.transferId)) return null;
      if (!isInteger(chunk.count) || chunk.count < 2 || chunk.count > MAX_TRANSFER_CHUNKS) return null;
      if (!isNonNegativeInteger(chunk.index) || chunk.index >= chunk.count) return null;
      if (
        typeof chunk.data !== "string" ||
        chunk.data.length === 0 ||
        chunk.data.length > MAX_CHUNK_DATA_CHARS ||
        !BASE64URL_PATTERN.test(chunk.data)
      ) {
        return null;
      }
      return {
        ...header,
        type,
        chunk: { transferId: chunk.transferId, index: chunk.index, count: chunk.count, data: chunk.data },
      };
    }
  }
}

export function parseRevisionVector(value: unknown): RevisionVector | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_VECTOR_ENTRIES) return null;
  const vector: RevisionVector = {};
  for (const [actorId, clock] of entries) {
    if (!isBoundedString(actorId, MAX_ACTOR_ID_CHARS)) return null;
    if (!isRecord(clock) || !hasExactKeys(clock, ["wallTime", "counter"])) return null;
    if (!isNonNegativeInteger(clock.wallTime) || !isNonNegativeInteger(clock.counter)) return null;
    defineOwn(vector, actorId, { wallTime: clock.wallTime, counter: clock.counter });
  }
  return vector;
}

function parseNativeError(value: unknown): NativeError | null {
  if (!isRecord(value) || !hasOnlyKeys(value, ["code", "message", "retryable", "supportedVersions"])) return null;
  if (!NATIVE_ERROR_CODES.includes(value.code as NativeErrorCode)) return null;
  if (!isBoundedString(value.message, 256) || typeof value.retryable !== "boolean") return null;
  let supportedVersions: number[] | undefined;
  if (value.supportedVersions !== undefined) {
    if (
      !Array.isArray(value.supportedVersions) ||
      value.supportedVersions.length > 16 ||
      !value.supportedVersions.every((version) => isInteger(version) && version > 0)
    ) {
      return null;
    }
    supportedVersions = [...(value.supportedVersions as number[])];
  }
  return {
    code: value.code as NativeErrorCode,
    message: value.message,
    retryable: value.retryable,
    ...(supportedVersions ? { supportedVersions } : {}),
  };
}

function parseDiagnostics(value: unknown): Record<string, string | number | boolean> | null {
  if (!isRecord(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_DIAGNOSTIC_ENTRIES) return null;
  const diagnostics: Record<string, string | number | boolean> = {};
  for (const [key, entry] of entries) {
    if (!DIAGNOSTIC_KEY_PATTERN.test(key)) return null;
    if (typeof entry === "string") {
      if (entry.length > MAX_DIAGNOSTIC_STRING_CHARS) return null;
    } else if (typeof entry === "number") {
      if (!Number.isFinite(entry)) return null;
    } else if (typeof entry !== "boolean") {
      return null;
    }
    defineOwn(diagnostics, key, entry);
  }
  return diagnostics;
}

/** Builds an ERROR message; `replyTo` links it to the offending request when known. */
export function createNativeError(
  id: string,
  error: NativeError,
  replyTo?: string,
): ErrorMessage {
  return {
    protocolVersion: NATIVE_PROTOCOL_VERSION,
    id,
    type: "ERROR",
    ...(replyTo === undefined ? {} : { replyTo }),
    error,
  };
}

/** Random message id (UUID; matches the protocol id pattern). */
export function createNativeMessageId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Encodes one frame (4-byte little-endian length + UTF-8 JSON). Returns
 * `null` when the body would exceed the protocol frame limit.
 */
export function encodeNativeFrame(
  message: unknown,
  maxBytes = MAX_NATIVE_MESSAGE_BYTES,
): Uint8Array | null {
  const body = new TextEncoder().encode(JSON.stringify(message));
  if (body.byteLength > maxBytes) return null;
  const frame = new Uint8Array(4 + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, true);
  frame.set(body, 4);
  return frame;
}

export type NativeFrameErrorCode = "FRAME_TOO_LARGE" | "MALFORMED_JSON";

/** One decoded frame, in wire order: a JSON value or a frame-level error. */
export type NativeFrame = { ok: true; value: unknown } | { ok: false; code: NativeFrameErrorCode };

/**
 * Incremental frame decoder for a byte stream. Frames may arrive split across
 * chunks or several per chunk; results keep wire order. An oversized frame is
 * reported and its body skipped as it streams in (never buffered), so the
 * stream stays aligned; a malformed body is reported and decoding continues.
 */
export class NativeMessageParser {
  private pending: Uint8Array = new Uint8Array(0);
  private skipRemaining = 0;
  private readonly maxBytes: number;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(options: { maxBytes?: number } = {}) {
    this.maxBytes = options.maxBytes ?? MAX_NATIVE_MESSAGE_BYTES;
  }

  push(chunk: Uint8Array): NativeFrame[] {
    let input = chunk;
    if (this.skipRemaining > 0) {
      const skipped = Math.min(this.skipRemaining, input.byteLength);
      this.skipRemaining -= skipped;
      input = input.subarray(skipped);
    }
    if (input.byteLength === 0) return [];
    this.pending = this.pending.byteLength === 0 ? input : concat(this.pending, input);

    const frames: NativeFrame[] = [];
    let offset = 0;
    while (this.pending.byteLength - offset >= 4) {
      const view = new DataView(this.pending.buffer, this.pending.byteOffset + offset, 4);
      const length = view.getUint32(0, true);
      if (length > this.maxBytes) {
        frames.push({ ok: false, code: "FRAME_TOO_LARGE" });
        const available = this.pending.byteLength - offset - 4;
        const skipped = Math.min(length, available);
        offset += 4 + skipped;
        this.skipRemaining = length - skipped;
        continue;
      }
      if (this.pending.byteLength - offset - 4 < length) break;
      const body = this.pending.subarray(offset + 4, offset + 4 + length);
      offset += 4 + length;
      try {
        frames.push({ ok: true, value: JSON.parse(this.decoder.decode(body)) });
      } catch {
        frames.push({ ok: false, code: "MALFORMED_JSON" });
      }
    }
    // Copy the remainder so the consumed prefix (and the caller's chunk) can be released.
    this.pending = offset === 0 ? this.pending : this.pending.slice(offset);
    return frames;
  }
}

/**
 * Splits a logical message into what goes on the wire: the message itself
 * when its frame fits, otherwise `CHUNK` messages carrying its UTF-8 JSON.
 * Returns `null` above `MAX_TRANSFER_BYTES`. Chunks must be sent back to back.
 */
export function splitNativeMessage(
  message: NativeMessage,
  newId: () => string = createNativeMessageId,
): NativeMessage[] | null {
  const body = new TextEncoder().encode(JSON.stringify(message));
  if (body.byteLength + 4 <= MAX_NATIVE_MESSAGE_BYTES) return [message];
  if (body.byteLength > MAX_TRANSFER_BYTES) return null;
  const count = Math.ceil(body.byteLength / MAX_CHUNK_DATA_BYTES);
  const chunks: ChunkMessage[] = [];
  for (let index = 0; index < count; index += 1) {
    const slice = body.subarray(index * MAX_CHUNK_DATA_BYTES, (index + 1) * MAX_CHUNK_DATA_BYTES);
    chunks.push({
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      id: newId(),
      type: "CHUNK",
      chunk: { transferId: message.id, index, count, data: encodeBase64Url(slice) },
    });
  }
  return chunks;
}

export type ChunkAssembly =
  | { status: "pending" }
  | { status: "complete"; value: unknown }
  | { status: "invalid"; transferId: string };

/**
 * Reassembles one chunked transfer at a time. Chunks must arrive in order
 * with a consistent id and count (senders emit them back to back); any
 * violation drops the transfer. The result is untrusted JSON to validate.
 */
export class NativeChunkAssembler {
  private transferId: string | null = null;
  private count = 0;
  private next = 0;
  private parts: Uint8Array[] = [];
  private total = 0;

  accept(chunk: ChunkMessage["chunk"]): ChunkAssembly {
    if (chunk.index === 0) this.reset();
    const expected = this.transferId === null ? 0 : this.next;
    const consistent =
      chunk.index === expected &&
      (this.transferId === null || (chunk.transferId === this.transferId && chunk.count === this.count));
    const bytes = consistent ? decodeBase64Url(chunk.data) : null;
    if (!bytes || this.total + bytes.byteLength > MAX_TRANSFER_BYTES) {
      this.reset();
      return { status: "invalid", transferId: chunk.transferId };
    }
    this.transferId = chunk.transferId;
    this.count = chunk.count;
    this.next = chunk.index + 1;
    this.parts.push(bytes);
    this.total += bytes.byteLength;
    if (this.next < this.count) return { status: "pending" };
    const joined = new Uint8Array(this.total);
    let offset = 0;
    for (const part of this.parts) {
      joined.set(part, offset);
      offset += part.byteLength;
    }
    const transferId = this.transferId;
    this.reset();
    try {
      return { status: "complete", value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(joined)) };
    } catch {
      return { status: "invalid", transferId };
    }
  }

  reset(): void {
    this.transferId = null;
    this.count = 0;
    this.next = 0;
    this.parts = [];
    this.total = 0;
  }
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Own enumerable property even for keys such as `__proto__`, which plain
 * assignment would turn into a prototype change (dropping the entry).
 */
function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const joined = new Uint8Array(a.byteLength + b.byteLength);
  joined.set(a, 0);
  joined.set(b, a.byteLength);
  return joined;
}

function fail(code: NativeErrorCode, message: string, replyTo?: string): NativeParseResult {
  return { ok: false, error: { code, message, retryable: false }, ...(replyTo ? { replyTo } : {}) };
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => key in value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return isInteger(value) && value >= 0;
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function isId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function isKeyMaterial(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_KEY_MATERIAL_CHARS && BASE64URL_PATTERN.test(value);
}
