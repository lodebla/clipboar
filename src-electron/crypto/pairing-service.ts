import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  createKeySessionReply,
  exportIdentityPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair,
  generatePairingCode,
  identityFingerprint,
  importIdentityPrivateKey,
  importIdentityPublicKey,
  KeyHandoffError,
  NonceReplayCache,
  PAIRING_CODE_TTL_MS,
  pairingCodesEqual,
  type KeySessionRequest,
  type KeySessionReply,
} from "../../src/shared/key-handoff";
import type { DesktopPairingState } from "../../src/shared/pairing-contracts";
import { writeAtomicJson } from "../repository/atomic-file";
import type { WindowsKeyStore } from "./windows-key-store";

/**
 * Browser pairing and key handoff, desktop side (plan Task 13).
 *
 * The desktop shows a short-lived code; a browser proves it saw it by sending
 * it with its identity public key; the user approves the browser's
 * fingerprint in Settings (and confirms the desktop fingerprint in the
 * browser). Only public identity material and pairing metadata persist. The
 * desktop identity private key is protected by the Windows key store.
 * Revoking a browser removes its pairing and bumps the pairing generation,
 * which invalidates every open session: the sync service tells connected
 * browsers to drop their session key, and those still paired hand off again.
 */

const STATE_FILE = "pairing.json";
const MAX_CODE_ATTEMPTS = 5;
const IDENTITY_PURPOSE = "clipboard-manager/pairing/desktop-identity";

type PairedBrowser = DesktopPairingState["paired"][number];

export type PairRequestResult = {
  status: "pending" | "approved" | "rejected";
  pairingId?: string;
  desktopIdentityKey?: string;
  pairingGeneration?: number;
  profileId?: string;
  expiresAt?: number;
};

export type KeySessionOutcome =
  | { ok: true; reply: KeySessionReply }
  | { ok: false; code: "NOT_PAIRED" | "PROFILE_LOCKED" | "INVALID_MESSAGE" };

export class PairingUnavailableError extends Error {
  constructor() {
    super("PAIRING_UNAVAILABLE");
  }
}

interface StoredPairing extends PairedBrowser {
  browserIdentityKey: string;
}

interface StoredState {
  schemaVersion: 1;
  generation: number;
  identity: { id: string; publicKey: string; wrappedPrivateKey: string } | null;
  pairings: StoredPairing[];
}

interface PendingPairing {
  pairingId: string;
  browserIdentityKey: string;
  label: string;
  fingerprint: string;
  expiresAt: number;
  status: "pending" | "approved" | "rejected";
}

export interface PairingServiceOptions {
  directory: string;
  keyStore: WindowsKeyStore;
  profileId(): string;
  /** Copy of the unlocked master key (throws PROFILE_LOCKED / unsupported). */
  exportMasterKey(): Uint8Array;
  isEncrypted(): boolean;
  /** Rechecked right before a wrapped key is released. */
  isLocked(): boolean;
  now?: () => number;
  onChanged?(): void;
  onRevoked?(pairingId: string): void;
}

export interface PairingService {
  state(): Promise<DesktopPairingState>;
  startPairing(): Promise<{ code: string; expiresAt: number }>;
  cancelPairing(): void;
  approve(pairingId: string): Promise<void>;
  reject(pairingId: string): Promise<void>;
  revoke(pairingId: string): Promise<void>;
  isPaired(pairingId: string): Promise<boolean>;
  handlePairRequest(request: {
    browserIdentityKey: string;
    browserLabel: string;
    pairingCode: string;
  }): Promise<PairRequestResult>;
  handleKeySession(request: KeySessionRequest): Promise<KeySessionOutcome>;
}

export function createPairingService(options: PairingServiceOptions): PairingService {
  const now = options.now ?? Date.now;
  const file = path.join(options.directory, STATE_FILE);
  const replayCache = new NonceReplayCache();
  let stored: StoredState | null = null;
  let identity: { publicKey: string; privateKey: CryptoKey; fingerprint: string } | null = null;
  let code: { code: string; expiresAt: number; attempts: number } | null = null;
  const pending = new Map<string, PendingPairing>();
  let queue: Promise<unknown> = Promise.resolve();

  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };
  const changed = () => options.onChanged?.();

  const load = async (): Promise<StoredState> => {
    if (stored) return stored;
    try {
      const value = JSON.parse(await readFile(file, "utf8")) as StoredState;
      stored =
        value?.schemaVersion === 1 && Array.isArray(value.pairings)
          ? value
          : { schemaVersion: 1, generation: 0, identity: null, pairings: [] };
    } catch {
      stored = { schemaVersion: 1, generation: 0, identity: null, pairings: [] };
    }
    return stored;
  };
  const save = (state: StoredState) => writeAtomicJson(file, state);

  /** The desktop identity, created on first use; its private key stays key-store protected. */
  const requireIdentity = async () => {
    if (identity) return identity;
    if (!options.keyStore.available) throw new PairingUnavailableError();
    const state = await load();
    if (!state.identity) {
      const pair = await generateIdentityKeyPair(true);
      const pkcs8 = await exportIdentityPrivateKey(pair.privateKey);
      const id = randomUUID();
      try {
        const wrapped = await options.keyStore.protect(pkcs8, `${IDENTITY_PURPOSE}/${id}`);
        state.identity = {
          id,
          publicKey: await exportPublicKey(pair.publicKey),
          wrappedPrivateKey: Buffer.from(wrapped).toString("base64url"),
        };
      } finally {
        pkcs8.fill(0);
      }
      await save(state);
    }
    const pkcs8 = await options.keyStore.unprotect(
      new Uint8Array(Buffer.from(state.identity.wrappedPrivateKey, "base64url")),
      `${IDENTITY_PURPOSE}/${state.identity.id}`,
    );
    try {
      identity = {
        publicKey: state.identity.publicKey,
        privateKey: await importIdentityPrivateKey(pkcs8),
        fingerprint: await identityFingerprint(state.identity.publicKey),
      };
    } finally {
      pkcs8.fill(0);
    }
    return identity;
  };

  const expire = () => {
    const current = now();
    if (code && code.expiresAt <= current) code = null;
    for (const [key, entry] of pending) {
      if (entry.expiresAt <= current && entry.status === "pending") pending.delete(key);
    }
  };

  const approvedResult = (state: StoredState, pairing: StoredPairing): PairRequestResult => ({
    status: "approved",
    pairingId: pairing.pairingId,
    desktopIdentityKey: state.identity!.publicKey,
    pairingGeneration: state.generation,
    profileId: options.profileId(),
  });

  return {
    async state() {
      expire();
      const state = await load();
      let desktopFingerprint: string | null = null;
      try {
        desktopFingerprint = (await requireIdentity()).fingerprint;
      } catch {
        desktopFingerprint = null;
      }
      return {
        available: options.keyStore.available,
        desktopFingerprint,
        code: code ? { code: code.code, expiresAt: code.expiresAt } : null,
        pending: [...pending.values()]
          .filter((entry) => entry.status === "pending")
          .map(({ pairingId, label, fingerprint, expiresAt }) => ({ pairingId, label, fingerprint, expiresAt })),
        paired: state.pairings.map(({ pairingId, label, fingerprint, pairedAt }) => ({ pairingId, label, fingerprint, pairedAt })),
      };
    },

    async startPairing() {
      await requireIdentity();
      code = { code: generatePairingCode(), expiresAt: now() + PAIRING_CODE_TTL_MS, attempts: 0 };
      changed();
      return { code: code.code, expiresAt: code.expiresAt };
    },

    cancelPairing() {
      code = null;
      changed();
    },

    approve(pairingId) {
      return serialized(async () => {
        expire();
        const entry = [...pending.values()].find((candidate) => candidate.pairingId === pairingId);
        if (!entry || entry.status !== "pending") throw new Error("PAIRING_NOT_PENDING");
        const state = await load();
        state.pairings = state.pairings.filter((pairing) => pairing.browserIdentityKey !== entry.browserIdentityKey);
        state.pairings.push({
          pairingId: entry.pairingId,
          browserIdentityKey: entry.browserIdentityKey,
          label: entry.label,
          fingerprint: entry.fingerprint,
          pairedAt: now(),
        });
        await save(state);
        entry.status = "approved";
        changed();
      });
    },

    reject(pairingId) {
      // Serialized with approve: a decision already persisted is not undone here.
      return serialized(async () => {
        const entry = [...pending.values()].find((candidate) => candidate.pairingId === pairingId);
        if (entry?.status !== "pending") return;
        entry.status = "rejected";
        changed();
      });
    },

    async isPaired(pairingId) {
      return (await load()).pairings.some((entry) => entry.pairingId === pairingId);
    },

    revoke(pairingId) {
      return serialized(async () => {
        const state = await load();
        const before = state.pairings.length;
        state.pairings = state.pairings.filter((pairing) => pairing.pairingId !== pairingId);
        if (state.pairings.length === before) return;
        state.generation += 1;
        await save(state);
        for (const [key, entry] of pending) if (entry.pairingId === pairingId) pending.delete(key);
        changed();
        options.onRevoked?.(pairingId);
      });
    },

    handlePairRequest(request) {
      return serialized(async () => {
        expire();
        const state = await load();
        let desktop;
        try {
          desktop = await requireIdentity();
        } catch {
          return { status: "rejected" as const };
        }
        // A poll for a request awaiting approval (or just decided). A browser that is
        // already paired still needs a fresh code and approval to pair again.
        const existing = pending.get(request.browserIdentityKey);
        if (existing) {
          if (existing.status === "approved") {
            const pairing = state.pairings.find((entry) => entry.pairingId === existing.pairingId);
            return pairing ? approvedResult(state, pairing) : { status: "rejected" as const };
          }
          if (existing.status === "rejected") return { status: "rejected" as const };
          return {
            status: "pending" as const,
            pairingId: existing.pairingId,
            desktopIdentityKey: desktop.publicKey,
            expiresAt: existing.expiresAt,
          };
        }
        const active = code;
        if (!active || !pairingCodesEqual(active.code, request.pairingCode)) {
          if (active) {
            active.attempts += 1;
            if (active.attempts >= MAX_CODE_ATTEMPTS) code = null;
            changed();
          }
          return { status: "rejected" as const };
        }
        let fingerprint: string;
        try {
          await importIdentityPublicKey(request.browserIdentityKey);
          fingerprint = await identityFingerprint(request.browserIdentityKey);
        } catch {
          return { status: "rejected" as const };
        }
        code = null; // single use
        const entry: PendingPairing = {
          pairingId: randomUUID(),
          browserIdentityKey: request.browserIdentityKey,
          label: request.browserLabel,
          fingerprint,
          expiresAt: active.expiresAt,
          status: "pending",
        };
        pending.set(request.browserIdentityKey, entry);
        changed();
        return {
          status: "pending" as const,
          pairingId: entry.pairingId,
          desktopIdentityKey: desktop.publicKey,
          expiresAt: entry.expiresAt,
        };
      });
    },

    handleKeySession(request) {
      // Serialized with revoke: a revoked pairing never receives a key.
      return serialized(async (): Promise<KeySessionOutcome> => {
        const state = await load();
        const pairing = state.pairings.find((entry) => entry.pairingId === request.pairingId);
        if (!pairing) return { ok: false, code: "NOT_PAIRED" };
        if (!options.isEncrypted()) return { ok: false, code: "INVALID_MESSAGE" };
        let masterKey: Uint8Array;
        try {
          masterKey = options.exportMasterKey();
        } catch {
          return { ok: false, code: "PROFILE_LOCKED" };
        }
        try {
          const desktop = await requireIdentity();
          const reply = await createKeySessionReply({
            request,
            expectedProfileId: options.profileId(),
            browserIdentityKey: await importIdentityPublicKey(pairing.browserIdentityKey),
            desktopIdentityPrivateKey: desktop.privateKey,
            masterKey,
            replayCache,
            now: now(),
          });
          // Locked while wrapping: release nothing.
          if (options.isLocked()) return { ok: false, code: "PROFILE_LOCKED" };
          return { ok: true, reply };
        } catch (error) {
          if (error instanceof KeyHandoffError || error instanceof PairingUnavailableError) {
            return { ok: false, code: "INVALID_MESSAGE" };
          }
          throw error;
        } finally {
          masterKey.fill(0);
        }
      });
    },
  };
}
