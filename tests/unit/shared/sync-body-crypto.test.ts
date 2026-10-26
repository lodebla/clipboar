// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decryptSyncBody, encryptSyncBody } from "../../../src/shared/sync-body-crypto";
import { parseSyncOperation, type SyncOperation } from "../../../src/shared/sync-contracts";
import { MemoryWindowsKeyStore, ProfileCryptoService } from "../../../src-electron/crypto/profile-crypto";

async function desktopCrypto(): Promise<{ crypto: ProfileCryptoService; key: Uint8Array }> {
  const crypto = new ProfileCryptoService({ keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(2)) });
  await crypto.createEncryptedProfile({ profileId: "profile-1", passphrase: "correct horse battery staple" });
  return { crypto, key: crypto.exportMasterKeyForHandoff() };
}

const operation = (encryptedBody: SyncOperation["encryptedBody"]): SyncOperation => ({
  schemaVersion: 1,
  operationId: "op-1",
  actorId: "browser-a",
  clock: { wallTime: 1, counter: 0, actorId: "browser-a" },
  kind: "clip-upsert",
  targetId: "clip-1",
  encryptedBody,
});

describe("browser sync-body encryption", () => {
  it("is interchangeable with the desktop codec in both directions", async () => {
    const { crypto, key } = await desktopCrypto();
    const body = { item: { id: "clip-1", type: "text", content: "secret", timestamp: 1, isPinned: false } };

    const fromBrowser = operation(
      await encryptSyncBody({ key, profileId: "profile-1", kind: "clip-upsert", targetId: "clip-1", body }),
    );
    expect(parseSyncOperation(fromBrowser)).not.toBeNull();
    await expect(crypto.decryptSyncBody(fromBrowser)).resolves.toEqual(body);

    const fromDesktop = operation(await crypto.encryptSyncBody({ kind: "clip-upsert", targetId: "clip-1", body }));
    await expect(decryptSyncBody({ key, profileId: "profile-1", operation: fromDesktop })).resolves.toEqual(body);
  });

  it("refuses another profile, another target, and tampered ciphertext", async () => {
    const { key } = await desktopCrypto();
    const envelope = await encryptSyncBody({ key, profileId: "profile-1", kind: "pin-set", targetId: "clip-1", body: { isPinned: true } });
    const pin = { ...operation(envelope), kind: "pin-set" as const };
    await expect(decryptSyncBody({ key, profileId: "profile-2", operation: pin })).rejects.toMatchObject({ code: "PROFILE_MISMATCH" });
    await expect(decryptSyncBody({ key, profileId: "profile-1", operation: { ...pin, targetId: "clip-2" } })).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
    const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` };
    await expect(decryptSyncBody({ key, profileId: "profile-1", operation: { ...pin, encryptedBody: tampered } })).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
    const otherKey = new Uint8Array(32).fill(7);
    await expect(decryptSyncBody({ key: otherKey, profileId: "profile-1", operation: pin })).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
  });
});
