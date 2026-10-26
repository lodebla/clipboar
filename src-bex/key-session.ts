import {
  createKeySessionRequest,
  exportPublicKey,
  generateIdentityKeyPair,
  identityFingerprint,
  importIdentityPublicKey,
  openKeySessionReply,
} from "../src/shared/key-handoff";
import type { NativeMessage } from "../src/shared/native-protocol";
import type { BrowserPairingState } from "../src/shared/pairing-contracts";
import type { NativeBridgeStatus, NativeHostBridge } from "./native-host-bridge";
import { NativeRequestError } from "./native-host-bridge";

/**
 * Browser side of pairing and the key handoff.
 *
 * - Identity: ECDSA P-256 generated once with a non-extractable private key
 *   and kept as a CryptoKey in IndexedDB (never serialized).
 * - Pairing: the user types the desktop's code; the request is polled until
 *   the desktop user approves this browser's fingerprint; the desktop key
 *   announced while pending is pinned; the user then confirms the desktop
 *   fingerprint here before anything is stored (both surfaces confirm).
 * - Session: with a paired, encrypted, reachable desktop, a signed handoff
 *   yields the profile master key, kept only in service-worker memory (never
 *   persisted, so a restart needs a fresh handoff). It is dropped on desktop
 *   lock/revoke, unpair, and stop, and re-established on every reconnect so
 *   a lock or revocation missed while disconnected cannot leave it usable.
 *   An epoch guards handoffs in flight: one finishing after a clear is discarded.
 */

export interface StoredDesktopPairing {
  pairingId: string;
  desktopIdentityKey: string;
  desktopFingerprint: string;
  profileId: string;
}

export interface KeyValueSlot<T> {
  get(): Promise<T | null>;
  set(value: T): Promise<void>;
  remove(): Promise<void>;
}

export interface IdentityStore {
  load(): Promise<CryptoKeyPair | null>;
  save(pair: CryptoKeyPair): Promise<void>;
}

export interface KeySessionManagerOptions {
  bridge: Pick<NativeHostBridge, "request" | "status">;
  identities: IdentityStore;
  /** chrome.storage.local: pairing metadata (public keys and ids only). */
  pairing: KeyValueSlot<StoredDesktopPairing>;
  browserLabel: string;
  now?: () => number;
  pollMs?: number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  onChanged?(state: BrowserPairingState): void;
}

export interface KeySessionManager {
  state(): Promise<BrowserPairingState>;
  pair(code: string): Promise<BrowserPairingState>;
  confirm(): Promise<BrowserPairingState>;
  unpair(): Promise<BrowserPairingState>;
  /** Hands off the profile key when paired, encrypted, and reachable. */
  openSession(): Promise<"open" | "none">;
  /** Drops the key and asks the desktop again (after a reconnect). */
  refreshSession(): Promise<"open" | "none">;
  clearSession(): Promise<void>;
  /** The unwrapped profile key (copy) for sync bodies, or null. */
  sessionKey(): Uint8Array | null;
  /** Profile id of the confirmed pairing, if any. */
  profileId(): Promise<string | null>;
  stop(): void;
}

type Pending =
  | { phase: "awaiting-desktop"; code: string; desktopIdentityKey: string; expiresAt: number }
  | { phase: "awaiting-confirmation"; candidate: StoredDesktopPairing; expiresAt: number };

export function createKeySessionManager(options: KeySessionManagerOptions): KeySessionManager {
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 2_000;
  const setTimer = options.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let identity: { pair: CryptoKeyPair; publicKey: string; fingerprint: string } | null = null;
  let pending: Pending | null = null;
  let failure: { status: "rejected" | "error"; error: string } | null = null;
  let key: Uint8Array | null = null;
  let pollTimer: unknown = null;
  let opening: Promise<"open" | "none"> | null = null;
  /** Bumped whenever the key must not come back (clear, unpair, stop). */
  let epoch = 0;

  const ensureIdentity = async () => {
    if (identity) return identity;
    let pair = await options.identities.load();
    if (!pair) {
      pair = await generateIdentityKeyPair(false);
      await options.identities.save(pair);
    }
    const publicKey = await exportPublicKey(pair.publicKey);
    identity = { pair, publicKey, fingerprint: await identityFingerprint(publicKey) };
    return identity;
  };

  const zeroKey = () => {
    key?.fill(0);
    key = null;
  };

  const snapshot = async (): Promise<BrowserPairingState> => {
    const self = await ensureIdentity().catch(() => null);
    const base = { browserFingerprint: self?.fingerprint ?? null, session: key ? ("open" as const) : ("none" as const) };
    if (pending?.phase === "awaiting-desktop") return { ...base, status: "awaiting-desktop", expiresAt: pending.expiresAt };
    if (pending?.phase === "awaiting-confirmation") {
      return {
        ...base,
        status: "awaiting-confirmation",
        desktopFingerprint: pending.candidate.desktopFingerprint,
        expiresAt: pending.expiresAt,
      };
    }
    const stored = await options.pairing.get();
    if (stored) return { ...base, status: "paired", desktopFingerprint: stored.desktopFingerprint };
    if (failure) return { ...base, status: failure.status, error: failure.error };
    return { ...base, status: "unpaired" };
  };

  const notify = async () => {
    options.onChanged?.(await snapshot());
  };

  /** Read through a function: `pending` changes inside awaited helpers. */
  const awaitingDesktop = (): boolean => pending?.phase === "awaiting-desktop";

  const stopPolling = () => {
    if (pollTimer !== null) clearTimer(pollTimer);
    pollTimer = null;
  };

  const fail = (status: "rejected" | "error", error: string) => {
    pending = null;
    failure = { status, error };
    stopPolling();
  };

  const requestPairing = async (code: string) => {
    const self = await ensureIdentity();
    return options.bridge.request({
      type: "PAIR_REQUEST",
      pairing: { browserIdentityKey: self.publicKey, browserLabel: options.browserLabel, pairingCode: code },
    });
  };

  /** Moves the pairing forward from a PAIR_RESULT. */
  const applyResult = async (reply: NativeMessage, code: string) => {
    if (reply.type !== "PAIR_RESULT") return fail("error", "UNEXPECTED_REPLY");
    const result = reply.result;
    if (result.status === "rejected" || result.status === "revoked") {
      // The desktop drops a request that reached its deadline: report that, not a bad code.
      if (pending?.phase === "awaiting-desktop" && now() >= pending.expiresAt) return fail("error", "EXPIRED");
      return fail("rejected", "CODE_REJECTED");
    }
    if (!result.desktopIdentityKey || !result.pairingId) return fail("error", "UNEXPECTED_REPLY");
    // The desktop key seen while pending is pinned for the rest of the exchange.
    if (pending?.phase === "awaiting-desktop" && pending.desktopIdentityKey !== result.desktopIdentityKey) {
      return fail("error", "DESKTOP_KEY_CHANGED");
    }
    const expiresAt = result.expiresAt ?? pending?.expiresAt ?? now() + 5 * 60_000;
    if (result.status === "pending") {
      pending = { phase: "awaiting-desktop", code, desktopIdentityKey: result.desktopIdentityKey, expiresAt };
      return;
    }
    stopPolling();
    pending = {
      phase: "awaiting-confirmation",
      expiresAt,
      candidate: {
        pairingId: result.pairingId,
        desktopIdentityKey: result.desktopIdentityKey,
        desktopFingerprint: await identityFingerprint(result.desktopIdentityKey),
        profileId: result.profileId!,
      },
    };
  };

  const schedulePoll = () => {
    stopPolling();
    pollTimer = setTimer(() => {
      pollTimer = null;
      void poll();
    }, pollMs);
  };

  const poll = async () => {
    const current = pending;
    if (current?.phase !== "awaiting-desktop") return;
    if (now() >= current.expiresAt) {
      fail("error", "EXPIRED");
      await notify();
      return;
    }
    try {
      await applyResult(await requestPairing(current.code), current.code);
    } catch (error) {
      // Transient (host restarting, desktop busy): keep waiting until expiry.
      if (!(error instanceof NativeRequestError) || !error.retryable) fail("error", codeOf(error));
    }
    if (awaitingDesktop()) schedulePoll();
    await notify();
  };

  const manager: KeySessionManager = {
    state: snapshot,

    async pair(code) {
      stopPolling();
      pending = null;
      failure = null;
      const normalized = code.trim().toUpperCase();
      try {
        await applyResult(await requestPairing(normalized), normalized);
      } catch (error) {
        fail("error", codeOf(error));
      }
      if (awaitingDesktop()) schedulePoll();
      const state = await snapshot();
      options.onChanged?.(state);
      return state;
    },

    async confirm() {
      if (pending?.phase === "awaiting-confirmation") {
        await options.pairing.set(pending.candidate);
        pending = null;
        failure = null;
        await manager.openSession();
      }
      const state = await snapshot();
      options.onChanged?.(state);
      return state;
    },

    async unpair() {
      stopPolling();
      pending = null;
      failure = null;
      await options.pairing.remove();
      await manager.clearSession();
      const state = await snapshot();
      options.onChanged?.(state);
      return state;
    },

    openSession() {
      opening ??= (async (): Promise<"open" | "none"> => {
        if (key) return "open";
        const started = epoch;
        const stored = await options.pairing.get();
        const link: NativeBridgeStatus = options.bridge.status();
        if (!stored || link.sync !== "live" || link.profile !== "encrypted") return "none";
        const self = await ensureIdentity();
        const { request, ephemeralPrivateKey } = await createKeySessionRequest({
          profileId: stored.profileId,
          pairingId: stored.pairingId,
          identityPrivateKey: self.pair.privateKey,
        });
        let reply: NativeMessage;
        try {
          reply = await options.bridge.request({ type: "OPEN_KEY_SESSION", session: request });
        } catch (error) {
          if (error instanceof NativeRequestError && error.code === "NOT_PAIRED") {
            // Revoked on the desktop: forget the pairing.
            await options.pairing.remove();
            await notify();
          }
          return "none";
        }
        if (reply.type !== "OPEN_KEY_SESSION" || !reply.session.wrappedKey) return "none";
        try {
          const unwrapped = await openKeySessionReply({
            request,
            reply: {
              desktopEphemeralKey: reply.session.desktopEphemeralKey!,
              wrappedKey: reply.session.wrappedKey,
              signature: reply.session.signature!,
              expiresAt: reply.session.expiresAt!,
            },
            ephemeralPrivateKey,
            desktopIdentityKey: await importIdentityPublicKey(stored.desktopIdentityKey),
            now: now(),
          });
          if (epoch !== started) {
            // Cleared (lock, revoke, unpair) while this handoff was in flight.
            unwrapped.fill(0);
            return "none";
          }
          zeroKey();
          key = unwrapped;
        } catch {
          return "none";
        }
        await notify();
        return "open";
      })().finally(() => {
        opening = null;
      });
      return opening;
    },

    async clearSession() {
      epoch += 1;
      const hadKey = key !== null;
      zeroKey();
      if (hadKey) await notify();
    },

    async refreshSession() {
      await manager.clearSession();
      // A handoff started before the clear finishes as "none"; start a fresh one after it.
      await opening?.catch(() => undefined);
      return manager.openSession();
    },

    sessionKey: () => (key ? new Uint8Array(key) : null),

    profileId: async () => (await options.pairing.get())?.profileId ?? null,

    stop() {
      epoch += 1;
      stopPolling();
      zeroKey();
    },
  };
  return manager;
}

function codeOf(error: unknown): string {
  return error instanceof NativeRequestError ? error.code : "INTERNAL";
}

/** IndexedDB-backed identity: the CryptoKey is stored by structured clone, never exported. */
export function createIndexedDbIdentityStore(databaseName = "clipboard-manager-identity"): IdentityStore {
  const STORE = "keys";
  const KEY = "browser-identity";
  const open = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const run = async <T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const database = await open();
    try {
      return await new Promise<T>((resolve, reject) => {
        const request = work(database.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      database.close();
    }
  };
  return {
    load: async () => ((await run("readonly", (store) => store.get(KEY))) as CryptoKeyPair | undefined) ?? null,
    save: async (pair) => {
      await run("readwrite", (store) => store.put(pair, KEY));
    },
  };
}
