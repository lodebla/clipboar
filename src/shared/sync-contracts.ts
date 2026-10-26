import { isRecord } from "./type-guards";

export interface HybridLogicalClock {
  wallTime: number;
  counter: number;
  actorId: string;
}

export interface EncryptedEnvelope {
  mode: "aes-256-gcm";
  keyVersion: number;
  nonce: string;
  ciphertext: string;
  aad: {
    profileId: string;
    recordType: string;
    recordId: string;
    schemaVersion: number;
  };
}

export interface PlainEnvelope {
  mode: "none";
  body: unknown;
}

export type SyncEnvelope = EncryptedEnvelope | PlainEnvelope;

export type SyncOperationKind =
  | "clip-upsert"
  | "clip-delete"
  | "clip-replace"
  | "pin-set"
  | "language-set"
  | "ocr-set"
  | "snippet-set"
  | "slot-assign"
  | "slot-remove"
  | "shared-setting-set";

export interface SyncOperation {
  schemaVersion: 1;
  operationId: string;
  actorId: string;
  clock: HybridLogicalClock;
  kind: SyncOperationKind;
  targetId: string;
  fingerprint?: string;
  encryptedBody: SyncEnvelope;
}

export type RevisionVector = Record<
  string,
  {
    wallTime: number;
    counter: number;
  }
>;

export interface CryptoProfileMetadata {
  schemaVersion: 1;
  profileId: string;
  mode: "encrypted" | "plain";
  keyVersion: number;
  kdf: {
    name: "PBKDF2-SHA-256";
    salt: string;
    iterations: number;
  };
  wrappingSlots: Array<{
    id: string;
    kind: "passphrase" | "recovery" | "windows-dpapi";
    wrappedKey: string;
  }>;
  /** DPAPI-protected key used for locked mailbox persistence. */
  mailboxKey?: {
    id: string;
    wrappedKey: string;
  };
}

const SYNC_OPERATION_KINDS: readonly SyncOperationKind[] = [
  "clip-upsert",
  "clip-delete",
  "clip-replace",
  "pin-set",
  "language-set",
  "ocr-set",
  "snippet-set",
  "slot-assign",
  "slot-remove",
  "shared-setting-set",
];

export function isSyncOperationKind(
  value: unknown,
): value is SyncOperationKind {
  return (
    typeof value === "string" &&
    SYNC_OPERATION_KINDS.includes(value as SyncOperationKind)
  );
}

/**
 * Orders two hybrid logical clocks: wall time first, then the per-actor
 * counter, then the actor id as the final deterministic tie-break
 * (sync conflict rule 2). Returns a negative number when `a` is older,
 * zero when identical, and a positive number when `a` is newer.
 */
export function compareHybridLogicalClock(
  a: HybridLogicalClock,
  b: HybridLogicalClock,
): number {
  if (a.wallTime !== b.wallTime) return a.wallTime - b.wallTime;
  if (a.counter !== b.counter) return a.counter - b.counter;
  if (a.actorId === b.actorId) return 0;
  return a.actorId < b.actorId ? -1 : 1;
}

export function parseHybridLogicalClock(
  value: unknown,
): HybridLogicalClock | null {
  if (!isRecord(value)) return null;

  if (!isFiniteNumber(value.wallTime) || value.wallTime < 0) return null;
  if (!isNonNegativeInteger(value.counter)) return null;

  const actorId = parseNonEmptyString(value.actorId);
  if (!actorId) return null;

  return { wallTime: value.wallTime, counter: value.counter, actorId };
}

export const SYNC_ENVELOPE_ENCODING = "base64url" as const;

/** Byte length of the AES-256-GCM nonce required by the encryption model. */
export const SYNC_ENVELOPE_NONCE_BYTES = 12;

/** AES-256-GCM authentication tag length; ciphertexts shorter than this are invalid. */
export const SYNC_ENVELOPE_TAG_BYTES = 16;

/**
 * Expected `aad.recordType` for each operation kind. Binding the record type
 * to the kind keeps an authenticated envelope from being replayed against a
 * semantically different target.
 */
export const SYNC_RECORD_TYPE_BY_KIND: Readonly<
  Record<SyncOperationKind, string>
> = {
  "clip-upsert": "clip",
  "clip-delete": "clip",
  "clip-replace": "clip",
  "pin-set": "clip",
  "language-set": "clip",
  "ocr-set": "clip",
  "snippet-set": "clip",
  "slot-assign": "quick-slot",
  "slot-remove": "quick-slot",
  "shared-setting-set": "shared-setting",
};

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Strict Base64URL decoder (RFC 4648 §5, optional trailing padding).
 * Returns `null` for any character outside the alphabet, interior padding,
 * or an impossible length.
 */
export function decodeBase64Url(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0) return null;

  const firstPadding = value.indexOf("=");
  const body = firstPadding === -1 ? value : value.slice(0, firstPadding);
  const padding = firstPadding === -1 ? 0 : value.length - firstPadding;
  if (padding > 2) return null;
  if (firstPadding !== -1 && !/^=+$/.test(value.slice(firstPadding))) {
    return null;
  }
  if (body.length === 0 || body.length % 4 === 1) return null;

  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const char of body) {
    const digit = BASE64URL_ALPHABET.indexOf(char);
    if (digit < 0) return null;
    accumulator = (accumulator << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

export function parseSyncEnvelope(value: unknown): SyncEnvelope | null {
  if (!isRecord(value)) return null;

  if (value.mode === "none") {
    if (!("body" in value)) return null;
    return { mode: "none", body: value.body };
  }

  if (value.mode === "aes-256-gcm") {
    if (!isPositiveInteger(value.keyVersion)) return null;

    const nonce = decodeBase64Url(value.nonce);
    if (!nonce || nonce.length !== SYNC_ENVELOPE_NONCE_BYTES) return null;

    const ciphertext = decodeBase64Url(value.ciphertext);
    if (!ciphertext || ciphertext.length < SYNC_ENVELOPE_TAG_BYTES) return null;

    if (!isRecord(value.aad)) return null;
    const profileId = parseNonEmptyString(value.aad.profileId);
    const recordType = parseNonEmptyString(value.aad.recordType);
    const recordId = parseNonEmptyString(value.aad.recordId);
    if (!profileId || !recordType || !recordId) return null;
    if (!isPositiveInteger(value.aad.schemaVersion)) return null;

    return {
      mode: "aes-256-gcm",
      keyVersion: value.keyVersion,
      nonce: value.nonce as string,
      ciphertext: value.ciphertext as string,
      aad: {
        profileId,
        recordType,
        recordId,
        schemaVersion: value.aad.schemaVersion,
      },
    };
  }

  return null;
}

export function parseSyncOperation(value: unknown): SyncOperation | null {
  if (!isRecord(value)) return null;

  if (value.schemaVersion !== 1) return null;
  if (!isSyncOperationKind(value.kind)) return null;

  const operationId = parseNonEmptyString(value.operationId);
  const actorId = parseNonEmptyString(value.actorId);
  const targetId = parseNonEmptyString(value.targetId);
  if (!operationId || !actorId || !targetId) return null;

  const clock = parseHybridLogicalClock(value.clock);
  if (!clock) return null;

  // The clock actor must be the actor that signed the operation, otherwise
  // the HLC tie-break could be steered by a different actor id.
  if (clock.actorId !== actorId) return null;

  const encryptedBody = parseSyncEnvelope(value.encryptedBody);
  if (!encryptedBody) return null;

  // An authenticated envelope must name the same record as the operation
  // target and the record type expected for the operation kind.
  if (encryptedBody.mode === "aes-256-gcm") {
    if (encryptedBody.aad.recordId !== targetId) return null;
    if (encryptedBody.aad.recordType !== SYNC_RECORD_TYPE_BY_KIND[value.kind]) {
      return null;
    }
  }

  let fingerprint: string | undefined;
  if (value.fingerprint !== undefined) {
    const parsed = parseNonEmptyString(value.fingerprint);
    if (!parsed) return null;
    fingerprint = parsed;
  }

  return {
    schemaVersion: 1,
    operationId,
    actorId,
    clock,
    kind: value.kind,
    targetId,
    fingerprint,
    encryptedBody,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isPositiveInteger(value: unknown): value is number {
  return isNonNegativeInteger(value) && value > 0;
}

function parseNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim().length > 0 ? value : null;
}
