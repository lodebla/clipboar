import { clipIdFor, deriveClipIdKey, PLAIN_CLIP_ID_KEY } from "../src/shared/clip-identity";
import { encodeBase64Url } from "../src/shared/crypto-envelope";
import { decodeBase64Url } from "../src/shared/sync-contracts";
import type { ClipboardItem } from "../src/shared/types";
import type { HistoryStorageArea } from "./history-repository";

/**
 * The browser's clip-id key (Sync Conflict Rule 3): the public plain-profile
 * key, or — once paired with an encrypted desktop and handed its master key —
 * the profile's derived key, kept in `storage.local` so captures made while
 * the desktop is away still get the ids the desktop would give them.
 * When the key changes, existing clips are renamed (`onKeyChanged`): new
 * captures use the new key at once, and the key is persisted only after the
 * rename succeeded, so a failed rename is retried by the next adoption.
 */

export const CLIP_ID_KEY_STORAGE = "sync:v1:clip-id-key";

interface StoredClipIdKey {
  profileId: string;
  key: string;
}

export type Identify = (item: Pick<ClipboardItem, "type" | "content">) => Promise<string>;

export interface BrowserClipIdentity {
  identify: Identify;
  /** Encrypted profile session opened: adopt its derived key (null → back to plain). */
  adopt(session: { profileId: string; masterKey: Uint8Array } | null): Promise<void>;
}

export function createBrowserClipIdentity(options: {
  storage: HistoryStorageArea;
  onKeyChanged(identify: Identify): Promise<void>;
}): BrowserClipIdentity {
  let current: { stored: StoredClipIdKey | null; key: Uint8Array } | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const load = async () => {
    if (current) return current;
    const stored = (await options.storage.get(CLIP_ID_KEY_STORAGE))[CLIP_ID_KEY_STORAGE] as StoredClipIdKey | undefined;
    const key = stored ? decodeBase64Url(stored.key) : null;
    current = stored && key?.byteLength === 32 ? { stored, key } : { stored: null, key: PLAIN_CLIP_ID_KEY };
    return current;
  };

  const identify: Identify = async (item) => clipIdFor((await load()).key, item.type, item.content);

  return {
    identify,
    adopt(session) {
      const next = queue.then(async () => {
        const previous = await load();
        let stored: StoredClipIdKey | null = null;
        let key = PLAIN_CLIP_ID_KEY;
        if (session) {
          key = await deriveClipIdKey(session.masterKey);
          stored = { profileId: session.profileId, key: encodeBase64Url(key) };
        }
        if (previous.stored?.key === stored?.key) return;
        current = { stored, key };
        try {
          await options.onKeyChanged(identify);
        } catch (error) {
          current = previous;
          throw error;
        }
        if (stored) await options.storage.set({ [CLIP_ID_KEY_STORAGE]: stored });
        else await options.storage.remove(CLIP_ID_KEY_STORAGE);
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
}
