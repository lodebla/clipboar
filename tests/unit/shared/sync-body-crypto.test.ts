// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decryptSyncBody, encryptSyncBody } from "../../../src/shared/sync-body-crypto";
import { parseSyncOperation, type SyncOperation } from "../../../src/shared/sync-contracts";
import { createRustSyncInterop } from "../../helpers/rust-sync-interop";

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
    const desktop = await createRustSyncInterop({ profileId: "profile-1", encrypted: true });
    const key = desktop.masterKey!;
    const body = { item: { id: "clip-1", type: "text", content: "secret", timestamp: 1, isPinned: false } };

    const fromBrowser = operation(
      await encryptSyncBody({ key, profileId: "profile-1", kind: "clip-upsert", targetId: "clip-1", body }),
    );
    expect(parseSyncOperation(fromBrowser)).not.toBeNull();
    await expect(desktop.decryptSyncBody(fromBrowser)).resolves.toEqual(body);

    const fromDesktop = operation(await desktop.encryptSyncBody("clip-upsert", "clip-1", body));
    await expect(decryptSyncBody({ key, profileId: "profile-1", operation: fromDesktop })).resolves.toEqual(body);
  });

  it("refuses another profile, another target, and tampered ciphertext", async () => {
    const desktop = await createRustSyncInterop({ profileId: "profile-1", encrypted: true });
    const key = desktop.masterKey!;
    const envelope = await encryptSyncBody({ key, profileId: "profile-1", kind: "pin-set", targetId: "clip-1", body: { isPinned: true } });
    const pin = { ...operation(envelope), kind: "pin-set" as const };
    const wrongProfile = { ...pin, encryptedBody: { ...envelope, aad: { ...envelope.aad, profileId: "profile-2" } } };
    const wrongTarget = { ...pin, targetId: "clip-2" };
    await expect(decryptSyncBody({ key, profileId: "profile-2", operation: pin })).rejects.toMatchObject({ code: "PROFILE_MISMATCH" });
    await expect(decryptSyncBody({ key, profileId: "profile-1", operation: wrongTarget })).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
    await expect(desktop.decryptSyncBody(wrongProfile)).rejects.toMatchObject({ code: "PROFILE_MISMATCH" });
    await expect(desktop.decryptSyncBody(wrongTarget)).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });

    const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` };
    const tamperedOperation = { ...pin, encryptedBody: tampered };
    await expect(decryptSyncBody({ key, profileId: "profile-1", operation: tamperedOperation })).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
    await expect(desktop.decryptSyncBody(tamperedOperation)).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });

    const otherKey = new Uint8Array(32).fill(7);
    await expect(decryptSyncBody({ key: otherKey, profileId: "profile-1", operation: pin })).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
    const otherDesktop = await createRustSyncInterop({ profileId: "profile-1", encrypted: true });
    await expect(otherDesktop.decryptSyncBody(pin)).rejects.toMatchObject({ code: "AUTHENTICATION_FAILED" });
  });
});
