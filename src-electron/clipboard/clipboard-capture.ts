import { createHmac } from "node:crypto";

export interface ClipboardImage {
  isEmpty(): boolean;
  toDataURL(): string;
}

export interface ClipboardPort {
  readText(): string;
  readImage(): ClipboardImage;
  readBuffer?(format: string): Buffer;
}

/**
 * Returns a stable, keyed digest for a clipboard value. The digest is used
 * only for local deduplication and suppression; clipboard contents never enter
 * logs or repository metadata through this helper.
 */
export function createKeyedFingerprint(key: string): (value: string) => string {
  if (!key) throw new Error("Clipboard fingerprint key is required");
  return (value: string): string =>
    createHmac("sha256", key).update(value, "utf8").digest("hex");
}
