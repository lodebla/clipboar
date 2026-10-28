import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";

/**
 * Sealed incoming-mailbox records (plan Task 12). The native host writes
 * operations for an encrypted profile while Electron is closed, but cannot
 * read Electron's key store. It therefore encrypts to a public key:
 * ephemeral X25519 ⨯ recipient key → HKDF-SHA-256 → AES-256-GCM. Only
 * Electron, which derives the recipient private key from the profile's
 * key-store-protected mailbox key, can open a record; the host can write
 * but never read. This Node codec serves Electron main; native/host mirrors it.
 */

export const SEALED_MAILBOX_FORMAT = "clipboard-manager-sealed-mailbox";
export const SEALED_MAILBOX_VERSION = 1;
const DERIVATION_INFO = "clipboard-manager/mailbox-seal/v1/x25519";
const KEY_INFO = "clipboard-manager/mailbox-seal/v1/aes-256-gcm";
const X25519_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
// DER prefixes wrapping a raw 32-byte X25519 key (RFC 8410).
const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export interface MailboxSealingKeys {
  privateKey: Uint8Array;
  publicKey: Uint8Array;
}

/** Deterministic X25519 key pair derived from the 32-byte mailbox key. */
export function deriveMailboxSealingKeys(mailboxKey: Uint8Array): MailboxSealingKeys {
  if (mailboxKey.byteLength !== X25519_KEY_BYTES) throw new Error("INVALID_MAILBOX_KEY");
  const privateKey = new Uint8Array(
    hkdfSync("sha256", mailboxKey, new Uint8Array(0), DERIVATION_INFO, X25519_KEY_BYTES),
  );
  return { privateKey, publicKey: rawPublicKey(privateKeyObject(privateKey)) };
}

interface SealedRecord {
  format: typeof SEALED_MAILBOX_FORMAT;
  version: typeof SEALED_MAILBOX_VERSION;
  profileId: string;
  ephemeralKey: string;
  nonce: string;
  ciphertext: string;
}

/** Encrypts `plaintext` for the profile's mailbox public key; returns the file bytes. */
export function sealMailboxRecord(input: {
  profileId: string;
  recipientPublicKey: Uint8Array;
  plaintext: Uint8Array;
}): Uint8Array {
  if (input.recipientPublicKey.byteLength !== X25519_KEY_BYTES) throw new Error("INVALID_MAILBOX_PUBLIC_KEY");
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralPublic = rawPublicKey(ephemeral.privateKey);
  const key = contentKey(
    diffieHellman({ privateKey: ephemeral.privateKey, publicKey: publicKeyObject(input.recipientPublicKey) }),
    ephemeralPublic,
    input.recipientPublicKey,
  );
  try {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(associatedData(input.profileId));
    const ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final(), cipher.getAuthTag()]);
    const record: SealedRecord = {
      format: SEALED_MAILBOX_FORMAT,
      version: SEALED_MAILBOX_VERSION,
      profileId: input.profileId,
      ephemeralKey: Buffer.from(ephemeralPublic).toString("base64url"),
      nonce: nonce.toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
    };
    return new TextEncoder().encode(JSON.stringify(record));
  } finally {
    key.fill(0);
  }
}

/** Opens a sealed record for this profile; throws on any mismatch or tampering. */
export function openMailboxRecord(input: {
  profileId: string;
  keys: MailboxSealingKeys;
  bytes: Uint8Array;
}): Uint8Array {
  const record = parseSealedRecord(input.bytes);
  if (!record || record.profileId !== input.profileId) throw new Error("SEALED_RECORD_INVALID");
  const ephemeralPublic = Buffer.from(record.ephemeralKey, "base64url");
  const nonce = Buffer.from(record.nonce, "base64url");
  const sealed = Buffer.from(record.ciphertext, "base64url");
  if (ephemeralPublic.byteLength !== X25519_KEY_BYTES || nonce.byteLength !== NONCE_BYTES || sealed.byteLength < TAG_BYTES) {
    throw new Error("SEALED_RECORD_INVALID");
  }
  const key = contentKey(
    diffieHellman({ privateKey: privateKeyObject(input.keys.privateKey), publicKey: publicKeyObject(ephemeralPublic) }),
    ephemeralPublic,
    input.keys.publicKey,
  );
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(associatedData(input.profileId));
    decipher.setAuthTag(sealed.subarray(sealed.byteLength - TAG_BYTES));
    return new Uint8Array(
      Buffer.concat([decipher.update(sealed.subarray(0, sealed.byteLength - TAG_BYTES)), decipher.final()]),
    );
  } catch {
    throw new Error("SEALED_RECORD_INVALID");
  } finally {
    key.fill(0);
  }
}

function parseSealedRecord(bytes: Uint8Array): SealedRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = ["format", "version", "profileId", "ephemeralKey", "nonce", "ciphertext"];
  if (Object.keys(record).length !== keys.length || !keys.every((key) => key in record)) return null;
  if (record.format !== SEALED_MAILBOX_FORMAT || record.version !== SEALED_MAILBOX_VERSION) return null;
  for (const key of ["profileId", "ephemeralKey", "nonce", "ciphertext"]) {
    if (typeof record[key] !== "string" || (record[key] as string).length === 0) return null;
  }
  return record as unknown as SealedRecord;
}

function associatedData(profileId: string): Buffer {
  return Buffer.from(`${SEALED_MAILBOX_FORMAT}/${SEALED_MAILBOX_VERSION}/${profileId}`, "utf8");
}

function contentKey(shared: Buffer, ephemeralPublic: Uint8Array, recipientPublic: Uint8Array): Buffer {
  try {
    return Buffer.from(
      hkdfSync("sha256", shared, Buffer.concat([ephemeralPublic, recipientPublic]), KEY_INFO, 32),
    );
  } finally {
    shared.fill(0);
  }
}

function privateKeyObject(raw: Uint8Array): KeyObject {
  const der = Buffer.concat([PKCS8_X25519_PREFIX, raw]);
  try {
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  } finally {
    der.fill(0);
  }
}

function publicKeyObject(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, raw]), format: "der", type: "spki" });
}

function rawPublicKey(privateKey: KeyObject): Uint8Array {
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return new Uint8Array(spki.subarray(spki.byteLength - X25519_KEY_BYTES));
}
