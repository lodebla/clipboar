import { decryptAesGcm, encodeBase64Url, encryptAesGcm } from "./crypto-envelope";
import {
  decodeBase64Url,
  SYNC_ENVELOPE_NONCE_BYTES,
  SYNC_RECORD_TYPE_BY_KIND,
  type EncryptedEnvelope,
  type SyncOperation,
  type SyncOperationKind,
} from "./sync-contracts";

/**
 * Sync-body encryption with the profile master key held by a paired browser
 * (plan Task 14). Byte-compatible with `ProfileCryptoService.encryptSyncBody`
 * / `decryptSyncBody` on the desktop: AES-256-GCM, fresh 12-byte nonce,
 * UTF-8 JSON body, and additional data = JSON of
 * `{ profileId, recordType, recordId, schemaVersion }` in that key order.
 *
 * The master key never rotates (only its wrappings do), so envelopes carry
 * key version 1; a master-key rotation would need a protocol extension.
 */

export const SYNC_KEY_VERSION = 1;
const SCHEMA_VERSION = 1;

export class SyncBodyError extends Error {
  constructor(readonly code: "PROFILE_MISMATCH" | "WRONG_KEY_VERSION" | "AUTHENTICATION_FAILED") {
    super(code);
  }
}

export async function encryptSyncBody(input: {
  key: Uint8Array;
  profileId: string;
  kind: SyncOperationKind;
  targetId: string;
  body: unknown;
}): Promise<EncryptedEnvelope> {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(SYNC_ENVELOPE_NONCE_BYTES));
  const aad = {
    profileId: input.profileId,
    recordType: SYNC_RECORD_TYPE_BY_KIND[input.kind],
    recordId: input.targetId,
    schemaVersion: SCHEMA_VERSION,
  };
  const ciphertext = await encryptAesGcm(
    input.key,
    nonce,
    new TextEncoder().encode(JSON.stringify(input.body)),
    new TextEncoder().encode(JSON.stringify(aad)),
  );
  return {
    mode: "aes-256-gcm",
    keyVersion: SYNC_KEY_VERSION,
    nonce: encodeBase64Url(nonce),
    ciphertext: encodeBase64Url(ciphertext),
    aad,
  };
}

/** Returns the plain body of an encrypted operation, or throws `SyncBodyError`. */
export async function decryptSyncBody(input: {
  key: Uint8Array;
  profileId: string;
  operation: SyncOperation;
}): Promise<unknown> {
  const envelope = input.operation.encryptedBody;
  if (envelope.mode !== "aes-256-gcm") throw new SyncBodyError("AUTHENTICATION_FAILED");
  if (envelope.aad.profileId !== input.profileId) throw new SyncBodyError("PROFILE_MISMATCH");
  if (envelope.keyVersion !== SYNC_KEY_VERSION) throw new SyncBodyError("WRONG_KEY_VERSION");
  if (
    envelope.aad.recordId !== input.operation.targetId ||
    envelope.aad.recordType !== SYNC_RECORD_TYPE_BY_KIND[input.operation.kind] ||
    envelope.aad.schemaVersion !== SCHEMA_VERSION
  ) {
    throw new SyncBodyError("AUTHENTICATION_FAILED");
  }
  const nonce = decodeBase64Url(envelope.nonce);
  const ciphertext = decodeBase64Url(envelope.ciphertext);
  if (!nonce || !ciphertext) throw new SyncBodyError("AUTHENTICATION_FAILED");
  try {
    const plaintext = await decryptAesGcm(
      input.key,
      nonce,
      ciphertext,
      new TextEncoder().encode(JSON.stringify(envelope.aad)),
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext)) as unknown;
  } catch {
    throw new SyncBodyError("AUTHENTICATION_FAILED");
  }
}
