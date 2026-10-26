import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { ProfileCryptoService } from "../crypto/profile-crypto";
import type { WindowsKeyStore } from "../crypto/windows-key-store";
import { writeAtomicJson } from "../repository/atomic-file";
import { FileDesktopHistoryRepository } from "../repository/desktop-history-repository";

import { normalizeRecoveryKey, passphraseIssue } from "../../src/shared/passphrase-policy";
/**
 * First run (plan Task 17). Phase A, before the runtime starts: the user
 * chooses an encrypted or plain profile (and confirms the recovery key); the
 * profile is created here. Phase B, in Settings once the runtime runs:
 * launch at login, browser pairing or an explicit postpone, shortcut and paste
 * checks, watcher explanation. `onboarding.json` records Phase B progress; it
 * exists only for profiles created through Phase A, so profiles that predate
 * onboarding are never interrupted.
 */

export const ONBOARDING_FILE = "onboarding.json";
export const PROFILE_SEGMENT = "profile";
/** Matches the runtime's actor and default profile ids. */
const ACTOR_ID = "desktop-app";
const DEFAULT_PROFILE_ID = "desktop";

export type BrowserPairingStatus = "pending" | "paired" | "postponed";

export interface OnboardingState {
  version: 1;
  completedAt: number | null;
  browserPairing: BrowserPairingStatus;
}

export type ProfileChoice =
  | { mode: "plain" }
  | { mode: "encrypted"; passphrase: string; recoveryKey: string };

export async function profileExists(userData: string): Promise<boolean> {
  try {
    return (
      await stat(path.join(userData, PROFILE_SEGMENT, "manifest.json"))
    ).isFile();
  } catch {
    return false;
  }
}

export async function readOnboardingState(
  userData: string,
): Promise<OnboardingState | null> {
  try {
    const value = JSON.parse(
      await readFile(path.join(userData, ONBOARDING_FILE), "utf8"),
    );
    if (
      value?.version !== 1 ||
      !(
        value.completedAt === null || Number.isSafeInteger(value.completedAt)
      ) ||
      !["pending", "paired", "postponed"].includes(value.browserPairing)
    ) {
      return null;
    }
    return {
      version: 1,
      completedAt: value.completedAt,
      browserPairing: value.browserPairing,
    };
  } catch {
    return null;
  }
}

export async function writeOnboardingState(
  userData: string,
  state: OnboardingState,
): Promise<void> {
  await writeAtomicJson(path.join(userData, ONBOARDING_FILE), state);
}

const RECOVERY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** 40 characters from a 32-symbol alphabet (200 bits), in 8 groups of 5. */
export function generateRecoveryKey(): string {
  const bytes = randomBytes(40);
  const symbols = [...bytes]
    .map((byte) => RECOVERY_ALPHABET[byte % RECOVERY_ALPHABET.length])
    .join("");
  return symbols.match(/.{5}/g)!.join("-");
}

/** Recovery key as typed back by the user: case, spaces, and dashes do not matter. */
export function sameRecoveryKey(expected: string, typed: string): boolean {
  return normalizeRecoveryKey(expected) === normalizeRecoveryKey(typed) || expected === typed;
}

/**
 * Creates the profile chosen in Phase A (manifest written by the repository)
 * and starts Phase B. Refuses to overwrite an existing profile.
 */
export async function createInitialProfile(options: {
  userData: string;
  choice: ProfileChoice;
  keyStore: () => WindowsKeyStore;
}): Promise<void> {
  if (await profileExists(options.userData)) throw new Error("PROFILE_EXISTS");
  const { choice } = options;
  if (choice.mode === "encrypted" && passphraseIssue(choice.passphrase))
    throw new Error("PASSPHRASE_INVALID");
  // Phase B state first: once the manifest exists the next start skips Phase A,
  // so an interruption after it still lands in Phase B, never in neither.
  await writeOnboardingState(options.userData, {
    version: 1,
    completedAt: null,
    browserPairing: "pending",
  });
  let crypto: ProfileCryptoService;
  if (choice.mode === "encrypted") {
    crypto = new ProfileCryptoService({ keyStore: options.keyStore() });
    await crypto.createEncryptedProfile({
      profileId: DEFAULT_PROFILE_ID,
      passphrase: choice.passphrase,
      recoveryKey: choice.recoveryKey,
    });
  } else {
    crypto = ProfileCryptoService.createPlain(DEFAULT_PROFILE_ID);
  }
  const repository = new FileDesktopHistoryRepository({
    root: path.join(options.userData, PROFILE_SEGMENT),
    actorId: ACTOR_ID,
    profileId: DEFAULT_PROFILE_ID,
    cryptoProfile: crypto,
  });
  try {
    await repository.open();
  } finally {
    await repository.close();
    if (crypto.mode === "encrypted") crypto.lock();
  }
}
