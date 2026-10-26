// @vitest-environment node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MemoryWindowsKeyStore,
  ProfileCryptoService,
} from "../../../src-electron/crypto/profile-crypto";
import {
  createInitialProfile,
  generateRecoveryKey,
  profileExists,
  readOnboardingState,
  sameRecoveryKey,
} from "../../../src-electron/install/first-run";
import { loadCryptoProfileMetadataFromManifest } from "../../../src-electron/repository/desktop-history-repository";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function userData(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kb-first-run-"));
  roots.push(root);
  return root;
}

const keyStore = new MemoryWindowsKeyStore(new Uint8Array(32).fill(5));

describe("first run", () => {
  it("generates recovery keys the user can type back loosely", () => {
    const key = generateRecoveryKey();
    expect(key).toMatch(/^([A-HJ-NP-Z2-9]{5}-){7}[A-HJ-NP-Z2-9]{5}$/);
    expect(generateRecoveryKey()).not.toBe(key);
    expect(sameRecoveryKey(key, key.toLowerCase().replaceAll("-", " "))).toBe(
      true,
    );
    expect(sameRecoveryKey(key, key.slice(0, -1))).toBe(false);
  });

  it("creates an encrypted profile that opens with the passphrase or the recovery key, then starts Phase B", async () => {
    const root = await userData();
    expect(await profileExists(root)).toBe(false);
    expect(await readOnboardingState(root)).toBeNull();
    const recoveryKey = generateRecoveryKey();
    await createInitialProfile({
      userData: root,
      keyStore: () => keyStore,
      choice: {
        mode: "encrypted",
        passphrase: "correct horse battery",
        recoveryKey,
      },
    });
    expect(await profileExists(root)).toBe(true);
    expect(await readOnboardingState(root)).toEqual({
      version: 1,
      completedAt: null,
      browserPairing: "pending",
    });
    const metadata = loadCryptoProfileMetadataFromManifest(
      JSON.parse(
        await readFile(join(root, "profile", "manifest.json"), "utf8"),
      ),
    );
    expect(metadata?.mode).toBe("encrypted");
    for (const unlock of [
      (crypto: ProfileCryptoService) =>
        crypto.unlockWithPassphrase("correct horse battery"),
      (crypto: ProfileCryptoService) =>
        crypto.unlockWithRecoveryKey(recoveryKey),
    ]) {
      const crypto = new ProfileCryptoService({
        metadata: metadata!,
        keyStore: new MemoryWindowsKeyStore(),
      });
      await expect(unlock(crypto)).resolves.toMatchObject({ success: true });
    }
    // Never overwrites an existing profile.
    await expect(
      createInitialProfile({
        userData: root,
        keyStore: () => keyStore,
        choice: { mode: "plain" },
      }),
    ).rejects.toThrow("PROFILE_EXISTS");
  });

  it("creates a plain profile and refuses a too-short passphrase", async () => {
    const root = await userData();
    await expect(
      createInitialProfile({
        userData: root,
        keyStore: () => keyStore,
        choice: {
          mode: "encrypted",
          passphrase: "short",
          recoveryKey: generateRecoveryKey(),
        },
      }),
    ).rejects.toThrow("PASSPHRASE_INVALID");
    expect(await profileExists(root)).toBe(false);
    await createInitialProfile({
      userData: root,
      keyStore: () => keyStore,
      choice: { mode: "plain" },
    });
    const metadata = loadCryptoProfileMetadataFromManifest(
      JSON.parse(
        await readFile(join(root, "profile", "manifest.json"), "utf8"),
      ),
    );
    expect(metadata?.mode).toBe("plain");
    expect((await readOnboardingState(root))?.completedAt).toBeNull();
  });
});
