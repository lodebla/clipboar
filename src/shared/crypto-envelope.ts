import { decodeBase64Url } from "./sync-contracts";
import { isRecord } from "./type-guards";

export const REPOSITORY_ENVELOPE_SCHEMA_VERSION = 1 as const;
export const REPOSITORY_ENVELOPE_NONCE_BYTES = 12;
export const REPOSITORY_ENVELOPE_TAG_BYTES = 16;

export type RepositoryRecordType =
  | "catalog"
  | "shared-settings"
  | "quick-slots"
  | "clip"
  | "thumbnail"
  | "link-preview"
  | "search-index"
  | "journal"
  | "mailbox-operation"
  | "mailbox-ack"
  | "recovery";

export interface RepositoryRecordAuthentication {
  profileId: string;
  recordType: RepositoryRecordType;
  recordId: string;
  objectRevision: string;
}

export interface SensitiveRecord<T = unknown> {
  recordType: RepositoryRecordType;
  recordId: string;
  objectRevision: string;
  body: T;
}

export interface RepositoryEnvelopeAad extends RepositoryRecordAuthentication {
  keyVersion: number;
  schemaVersion: typeof REPOSITORY_ENVELOPE_SCHEMA_VERSION;
}

export interface PlainRepositoryEnvelope<T = unknown> {
  schemaVersion: typeof REPOSITORY_ENVELOPE_SCHEMA_VERSION;
  mode: "none";
  authentication: RepositoryRecordAuthentication;
  body: T;
}

export interface EncryptedRepositoryEnvelope {
  schemaVersion: typeof REPOSITORY_ENVELOPE_SCHEMA_VERSION;
  mode: "aes-256-gcm";
  keyVersion: number;
  nonce: string;
  ciphertext: string;
  aad: RepositoryEnvelopeAad;
}

export type RepositoryEnvelope<T = unknown> =
  | PlainRepositoryEnvelope<T>
  | EncryptedRepositoryEnvelope;

export interface RepositoryEnvelopeExpectation {
  profileId?: string;
  recordType?: RepositoryRecordType;
  recordId?: string;
  objectRevision?: string;
  keyVersion?: number;
}

export interface RepositoryEnvelopeCodec {
  readonly mode: "plain" | "encrypted";
  readonly profileId: string;
  readonly keyVersion: number;
  encode<T>(record: SensitiveRecord<T>): Promise<Uint8Array>;
  decode<T>(
    bytes: Uint8Array,
    expectation?: RepositoryEnvelopeExpectation,
  ): Promise<SensitiveRecord<T>>;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export async function encryptAesGcm(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (key.byteLength !== 32) throw new Error("AES-256-GCM requires a 32-byte key");
  if (nonce.byteLength !== REPOSITORY_ENVELOPE_NONCE_BYTES) {
    throw new Error("AES-GCM requires a 12-byte nonce");
  }
  const crypto = globalThis.crypto;
  if (!crypto?.subtle) throw new Error("Web Crypto is unavailable");
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(key),
    { name: "AES-GCM" },
    false,
    ["encrypt"],
  );
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(aad),
      tagLength: REPOSITORY_ENVELOPE_TAG_BYTES * 8,
    },
    cryptoKey,
    toArrayBuffer(plaintext),
  );
  return new Uint8Array(ciphertext);
}

export async function decryptAesGcm(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  if (key.byteLength !== 32) throw new Error("AES-256-GCM requires a 32-byte key");
  if (nonce.byteLength !== REPOSITORY_ENVELOPE_NONCE_BYTES) {
    throw new Error("AES-GCM requires a 12-byte nonce");
  }
  if (ciphertext.byteLength < REPOSITORY_ENVELOPE_TAG_BYTES) {
    throw new Error("AES-GCM ciphertext is missing its authentication tag");
  }
  const crypto = globalThis.crypto;
  if (!crypto?.subtle) throw new Error("Web Crypto is unavailable");
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(key),
    { name: "AES-GCM" },
    false,
    ["decrypt"],
  );
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(nonce),
      additionalData: toArrayBuffer(aad),
      tagLength: REPOSITORY_ENVELOPE_TAG_BYTES * 8,
    },
    cryptoKey,
    toArrayBuffer(ciphertext),
  );
  return new Uint8Array(plaintext);
}

export function createRepositoryEnvelopeAad(
  profileId: string,
  recordType: RepositoryRecordType,
  recordId: string,
  objectRevision: string,
  keyVersion: number,
): RepositoryEnvelopeAad {
  return {
    profileId,
    recordType,
    recordId,
    objectRevision,
    keyVersion,
    schemaVersion: REPOSITORY_ENVELOPE_SCHEMA_VERSION,
  };
}

export function serializeRepositoryAad(aad: RepositoryEnvelopeAad): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(aad));
}

export function parseRepositoryEnvelope(
  value: unknown,
  expectation: RepositoryEnvelopeExpectation = {},
): RepositoryEnvelope | null {
  const record = isRecord(value) ? value : null;
  if (!record || record.schemaVersion !== REPOSITORY_ENVELOPE_SCHEMA_VERSION) {
    return null;
  }

  if (record.mode === "none") {
    const authentication = parseAuthentication(record.authentication);
    if (!authentication || !Object.hasOwn(record, "body")) return null;
    if (!matchesExpectation(authentication, expectation)) return null;
    return {
      schemaVersion: REPOSITORY_ENVELOPE_SCHEMA_VERSION,
      mode: "none",
      authentication,
      body: record.body,
    };
  }

  if (
    record.mode !== "aes-256-gcm" ||
    !isPositiveInteger(record.keyVersion) ||
    typeof record.nonce !== "string" ||
    typeof record.ciphertext !== "string"
  ) {
    return null;
  }
  const nonce = decodeBase64Url(record.nonce);
  const ciphertext = decodeBase64Url(record.ciphertext);
  const aad = parseAad(record.aad);
  if (
    !nonce ||
    nonce.byteLength !== REPOSITORY_ENVELOPE_NONCE_BYTES ||
    !ciphertext ||
    ciphertext.byteLength < REPOSITORY_ENVELOPE_TAG_BYTES ||
    !aad ||
    aad.keyVersion !== record.keyVersion
  ) {
    return null;
  }
  if (!matchesExpectation(aad, expectation)) return null;
  return {
    schemaVersion: REPOSITORY_ENVELOPE_SCHEMA_VERSION,
    mode: "aes-256-gcm",
    keyVersion: record.keyVersion,
    nonce: record.nonce,
    ciphertext: record.ciphertext,
    aad,
  };
}

export function encodeRepositoryEnvelope(
  envelope: RepositoryEnvelope,
): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(envelope)}\n`);
}

export function parseRepositoryEnvelopeBytes(
  bytes: Uint8Array,
  expectation: RepositoryEnvelopeExpectation = {},
): RepositoryEnvelope | null {
  try {
    return parseRepositoryEnvelope(
      JSON.parse(new TextDecoder().decode(bytes)) as unknown,
      expectation,
    );
  } catch {
    return null;
  }
}

function parseAuthentication(value: unknown): RepositoryRecordAuthentication | null {
  const record = isRecord(value) ? value : null;
  if (
    !record ||
    !isNonEmptyString(record.profileId) ||
    !isRepositoryRecordType(record.recordType) ||
    !isNonEmptyString(record.recordId) ||
    !isNonEmptyString(record.objectRevision)
  ) {
    return null;
  }
  return {
    profileId: record.profileId,
    recordType: record.recordType,
    recordId: record.recordId,
    objectRevision: record.objectRevision,
  };
}

function parseAad(value: unknown): RepositoryEnvelopeAad | null {
  const record = isRecord(value) ? value : null;
  if (!record) return null;
  const authentication = parseAuthentication(record);
  if (
    !authentication ||
    !isPositiveInteger(record.keyVersion) ||
    record.schemaVersion !== REPOSITORY_ENVELOPE_SCHEMA_VERSION
  ) {
    return null;
  }
  return {
    ...authentication,
    keyVersion: record.keyVersion,
    schemaVersion: REPOSITORY_ENVELOPE_SCHEMA_VERSION,
  };
}

function matchesExpectation(
  authentication: RepositoryRecordAuthentication | RepositoryEnvelopeAad,
  expectation: RepositoryEnvelopeExpectation,
): boolean {
  return (
    (expectation.profileId === undefined ||
      authentication.profileId === expectation.profileId) &&
    (expectation.recordType === undefined ||
      authentication.recordType === expectation.recordType) &&
    (expectation.recordId === undefined ||
      authentication.recordId === expectation.recordId) &&
    (expectation.objectRevision === undefined ||
      authentication.objectRevision === expectation.objectRevision) &&
    (expectation.keyVersion === undefined ||
      ("keyVersion" in authentication &&
        authentication.keyVersion === expectation.keyVersion))
  );
}

function isRepositoryRecordType(value: unknown): value is RepositoryRecordType {
  return (
    value === "catalog" ||
    value === "shared-settings" ||
    value === "quick-slots" ||
    value === "clip" ||
    value === "thumbnail" ||
    value === "link-preview" ||
    value === "search-index" ||
    value === "journal" ||
    value === "mailbox-operation" ||
    value === "mailbox-ack" ||
    value === "recovery"
  );
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}
