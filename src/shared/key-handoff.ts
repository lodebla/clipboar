/**
 * Pairing identities and the authenticated ECDH key handoff (plan Task 13).
 * Browser-side WebCrypto implementation, interoperable with the Rust desktop
 * implementation of the same signed transcript and key-wrapping protocol.
 *
 * - Identities are ECDSA P-256. The browser keeps a non-extractable private
 *   key; the desktop keeps its private key protected by the Windows key store.
 * - A handoff request carries a fresh browser ECDH key and nonce, signed by
 *   the browser identity. The desktop answers with its own ephemeral key and
 *   the profile master key wrapped with AES-256-GCM under
 *   HKDF(ECDH(ephemeral, ephemeral)), bound to profile, pairing, and session,
 *   and signs the whole transcript. The native-host relay only ever sees
 *   public keys, signatures, and ciphertext.
 */

export const KEY_HANDOFF_VERSION = "clipboard-manager/key-handoff/v1";
/** Handshake validity: a reply older than this is refused. */
export const KEY_HANDOFF_TTL_MS = 5 * 60_000;
export const PAIRING_CODE_TTL_MS = 5 * 60_000;
export const PAIRING_CODE_LENGTH = 8;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const NONCE_BYTES = 16;
const IV_BYTES = 12;
const MASTER_KEY_BYTES = 32;
const IDENTITY_ALGORITHM: EcKeyImportParams = { name: "ECDSA", namedCurve: "P-256" };
const SIGNATURE_ALGORITHM: EcdsaParams = { name: "ECDSA", hash: "SHA-256" };
const ECDH_ALGORITHM: EcKeyImportParams = { name: "ECDH", namedCurve: "P-256" };

export class KeyHandoffError extends Error {
  constructor(
    readonly code:
      | "INVALID_SIGNATURE"
      | "PROFILE_MISMATCH"
      | "REPLAYED"
      | "EXPIRED"
      | "INVALID_KEY"
      | "UNWRAP_FAILED",
  ) {
    super(code);
  }
}

function subtle(): SubtleCrypto {
  return globalThis.crypto.subtle;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

function utf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

/** Copies into a fresh ArrayBuffer-backed view (what WebCrypto's types expect). */
function buffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

/** ECDSA P-256 identity; the private key is never extractable. */
export async function generateIdentityKeyPair(extractablePrivateKey = false): Promise<CryptoKeyPair> {
  return subtle().generateKey(IDENTITY_ALGORITHM, extractablePrivateKey, ["sign", "verify"]);
}

export async function exportPublicKey(key: CryptoKey): Promise<string> {
  return encodeBase64Url(new Uint8Array(await subtle().exportKey("spki", key)));
}

export async function importIdentityPublicKey(spki: string): Promise<CryptoKey> {
  try {
    return await subtle().importKey("spki", buffer(decodeBase64Url(spki)), IDENTITY_ALGORITHM, true, ["verify"]);
  } catch {
    throw new KeyHandoffError("INVALID_KEY");
  }
}

export async function importIdentityPrivateKey(pkcs8: Uint8Array): Promise<CryptoKey> {
  return subtle().importKey("pkcs8", buffer(pkcs8), IDENTITY_ALGORITHM, false, ["sign"]);
}

export async function exportIdentityPrivateKey(key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array(await subtle().exportKey("pkcs8", key));
}

/** Human-comparable fingerprint of a public key: `XXXX-XXXX-XXXX-XXXX`. */
export async function identityFingerprint(spki: string): Promise<string> {
  const digest = new Uint8Array(await subtle().digest("SHA-256", buffer(decodeBase64Url(spki))));
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of digest) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && output.length < 16) {
      output += CROCKFORD[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (output.length >= 16) break;
  }
  return output.match(/.{4}/g)!.join("-");
}

/** Short-lived code the desktop shows and the user types into the browser. */
export function generatePairingCode(): string {
  const bytes = randomBytes(PAIRING_CODE_LENGTH);
  return Array.from(bytes, (byte) => CROCKFORD[byte & 31]).join("");
}

/** Constant-time comparison of two pairing codes. */
export function pairingCodesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return difference === 0;
}

export interface KeySessionRequest {
  profileId: string;
  pairingId: string;
  browserEphemeralKey: string;
  nonce: string;
  browserSignature: string;
}

export interface KeySessionReply {
  desktopEphemeralKey: string;
  wrappedKey: string;
  signature: string;
  expiresAt: number;
}

function requestTranscript(request: Omit<KeySessionRequest, "browserSignature">): Uint8Array {
  return utf8(
    JSON.stringify([KEY_HANDOFF_VERSION, "request", request.profileId, request.pairingId, request.browserEphemeralKey, request.nonce]),
  );
}

function replyTranscript(request: KeySessionRequest, desktopEphemeralKey: string, expiresAt: number): Uint8Array {
  return utf8(
    JSON.stringify([
      KEY_HANDOFF_VERSION,
      "reply",
      request.profileId,
      request.pairingId,
      request.browserEphemeralKey,
      request.nonce,
      request.browserSignature,
      desktopEphemeralKey,
      expiresAt,
    ]),
  );
}

async function sessionKey(
  privateKey: CryptoKey,
  peerPublicKey: string,
  request: KeySessionRequest,
  usage: KeyUsage,
): Promise<CryptoKey> {
  let peer: CryptoKey;
  try {
    peer = await subtle().importKey("spki", buffer(decodeBase64Url(peerPublicKey)), ECDH_ALGORITHM, false, []);
  } catch {
    throw new KeyHandoffError("INVALID_KEY");
  }
  const shared = await subtle().deriveBits({ name: "ECDH", public: peer }, privateKey, 256);
  const material = await subtle().importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: buffer(decodeBase64Url(request.nonce)),
      info: buffer(utf8(`${KEY_HANDOFF_VERSION}\n${request.profileId}\n${request.pairingId}\n${request.nonce}`)),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/** Browser: a signed request plus the ephemeral private key needed for the reply. */
export async function createKeySessionRequest(input: {
  profileId: string;
  pairingId: string;
  identityPrivateKey: CryptoKey;
}): Promise<{ request: KeySessionRequest; ephemeralPrivateKey: CryptoKey }> {
  const ephemeral = await subtle().generateKey(ECDH_ALGORITHM, false, ["deriveBits"]);
  const unsigned = {
    profileId: input.profileId,
    pairingId: input.pairingId,
    browserEphemeralKey: encodeBase64Url(new Uint8Array(await subtle().exportKey("spki", ephemeral.publicKey))),
    nonce: encodeBase64Url(randomBytes(NONCE_BYTES)),
  };
  const signature = await subtle().sign(SIGNATURE_ALGORITHM, input.identityPrivateKey, buffer(requestTranscript(unsigned)));
  return {
    request: { ...unsigned, browserSignature: encodeBase64Url(new Uint8Array(signature)) },
    ephemeralPrivateKey: ephemeral.privateKey,
  };
}

/** Remembers handoff nonces for the handshake lifetime to refuse replays. */
export class NonceReplayCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly ttlMs = KEY_HANDOFF_TTL_MS) {}

  /** True the first time a nonce is seen within the window. */
  accept(nonce: string, now: number): boolean {
    for (const [value, expiresAt] of this.seen) if (expiresAt <= now) this.seen.delete(value);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now + this.ttlMs);
    return true;
  }
}

/**
 * Desktop: verifies the browser's request and wraps the master key for it.
 * Callers check pairing validity (not revoked) before calling.
 */
export async function createKeySessionReply(input: {
  request: KeySessionRequest;
  expectedProfileId: string;
  browserIdentityKey: CryptoKey;
  desktopIdentityPrivateKey: CryptoKey;
  masterKey: Uint8Array;
  replayCache: NonceReplayCache;
  now: number;
}): Promise<KeySessionReply> {
  const { request } = input;
  if (request.profileId !== input.expectedProfileId) throw new KeyHandoffError("PROFILE_MISMATCH");
  if (input.masterKey.byteLength !== MASTER_KEY_BYTES) throw new KeyHandoffError("INVALID_KEY");
  let signatureValid = false;
  try {
    signatureValid = await subtle().verify(
      SIGNATURE_ALGORITHM,
      input.browserIdentityKey,
      buffer(decodeBase64Url(request.browserSignature)),
      buffer(requestTranscript(request)),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) throw new KeyHandoffError("INVALID_SIGNATURE");
  if (!input.replayCache.accept(request.nonce, input.now)) throw new KeyHandoffError("REPLAYED");

  const ephemeral = await subtle().generateKey(ECDH_ALGORITHM, false, ["deriveBits"]);
  const desktopEphemeralKey = encodeBase64Url(new Uint8Array(await subtle().exportKey("spki", ephemeral.publicKey)));
  const expiresAt = input.now + KEY_HANDOFF_TTL_MS;
  const transcript = replyTranscript(request, desktopEphemeralKey, expiresAt);
  const key = await sessionKey(ephemeral.privateKey, request.browserEphemeralKey, request, "encrypt");
  const iv = randomBytes(IV_BYTES);
  const ciphertext = new Uint8Array(
    await subtle().encrypt(
      { name: "AES-GCM", iv: buffer(iv), additionalData: buffer(transcript) },
      key,
      buffer(input.masterKey),
    ),
  );
  const wrappedKey = encodeBase64Url(concat(iv, ciphertext));
  const signature = await subtle().sign(
    SIGNATURE_ALGORITHM,
    input.desktopIdentityPrivateKey,
    buffer(concat(transcript, utf8(`\n${wrappedKey}`))),
  );
  return { desktopEphemeralKey, wrappedKey, signature: encodeBase64Url(new Uint8Array(signature)), expiresAt };
}

/** Browser: verifies the desktop's reply and returns the 32-byte master key. */
export async function openKeySessionReply(input: {
  request: KeySessionRequest;
  reply: KeySessionReply;
  ephemeralPrivateKey: CryptoKey;
  desktopIdentityKey: CryptoKey;
  now: number;
}): Promise<Uint8Array> {
  const { request, reply } = input;
  const transcript = replyTranscript(request, reply.desktopEphemeralKey, reply.expiresAt);
  let signatureValid = false;
  try {
    signatureValid = await subtle().verify(
      SIGNATURE_ALGORITHM,
      input.desktopIdentityKey,
      buffer(decodeBase64Url(reply.signature)),
      buffer(concat(transcript, utf8(`\n${reply.wrappedKey}`))),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) throw new KeyHandoffError("INVALID_SIGNATURE");
  if (reply.expiresAt <= input.now || reply.expiresAt > input.now + KEY_HANDOFF_TTL_MS + 60_000) {
    throw new KeyHandoffError("EXPIRED");
  }
  const key = await sessionKey(input.ephemeralPrivateKey, reply.desktopEphemeralKey, request, "decrypt");
  const wrapped = decodeBase64Url(reply.wrappedKey);
  try {
    const plaintext = new Uint8Array(
      await subtle().decrypt(
        { name: "AES-GCM", iv: buffer(wrapped.subarray(0, IV_BYTES)), additionalData: buffer(transcript) },
        key,
        buffer(wrapped.subarray(IV_BYTES)),
      ),
    );
    if (plaintext.byteLength !== MASTER_KEY_BYTES) throw new Error("length");
    return plaintext;
  } catch {
    throw new KeyHandoffError("UNWRAP_FAILED");
  }
}
