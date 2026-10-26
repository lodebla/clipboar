import { encodeBase64Url } from "./crypto-envelope";
import { normalizeContent } from "./history-engine";
import type { ClipboardType } from "./types";

/**
 * Content-derived clip identity (plan Sync Conflict Rule 3). Every surface
 * names a captured clip `HMAC-SHA-256(key, type ‖ normalized content)`, so
 * the same content copied on the browser and on the desktop is the same clip
 * and the ordinary per-field sync registers merge it — no remote
 * deduplication step exists that could depend on delivery order.
 *
 * The key keeps ids from revealing content to the relay (ids travel as
 * operation targets even when bodies are encrypted):
 * - encrypted profiles derive it from the profile master key; a paired
 *   browser derives it after the key handoff and keeps it (it is only as
 *   sensitive as the plaintext history the browser already stores);
 * - plain profiles send bodies in clear anyway, so they share a public key.
 */

export const CLIP_ID_PREFIX = "c-";
const DERIVATION_INFO = "clipboard-manager/clip-id/v1";
/** Public key for plain profiles (bodies are plaintext there anyway). */
export const PLAIN_CLIP_ID_KEY: Uint8Array = new TextEncoder().encode("clipboard-manager/clip-id/v1/plain-profile");

/** The encrypted profile's clip-id key: HKDF-SHA-256 of the master key. */
export async function deriveClipIdKey(masterKey: Uint8Array): Promise<Uint8Array> {
  const material = await globalThis.crypto.subtle.importKey("raw", new Uint8Array(masterKey), "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await globalThis.crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(DERIVATION_INFO) },
      material,
      256,
    ),
  );
}

/** `c-` + 22 Base64URL characters (128 bits of the HMAC). */
export async function clipIdFor(key: Uint8Array, type: ClipboardType, content: string): Promise<string> {
  const hmac = await globalThis.crypto.subtle.importKey(
    "raw",
    new Uint8Array(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${type}\n${normalizeContent(content, type)}`)),
  );
  return `${CLIP_ID_PREFIX}${encodeBase64Url(mac.subarray(0, 16))}`;
}
