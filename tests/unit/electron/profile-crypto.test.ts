import { describe, expect, it } from "vitest";
import {
  MemoryWindowsKeyStore,
  ProfileCryptoService,
  UnavailableWindowsKeyStore,
  type WindowsKeyStore,
} from "../../../src-electron/crypto/profile-crypto";
import { loadCryptoProfileMetadataFromManifest } from "../../../src-electron/repository/desktop-history-repository";
import { generateRecoveryKey } from "../../../src-electron/install/first-run";

function deterministicBytes() {
  let value = 1;
  return (length: number): Uint8Array => {
    const bytes = new Uint8Array(length);
    bytes.fill(value);
    value = (value + 1) % 255;
    return bytes;
  };
}
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class BlockingWindowsKeyStore implements WindowsKeyStore {
  readonly available = true;
  readonly unprotectStarted = deferred<void>();
  readonly unprotectRelease = deferred<void>();
  resolvedKey: Uint8Array | null = null;

  constructor(private readonly delegate: WindowsKeyStore) {}

  protect(value: Uint8Array, purpose: string): Promise<Uint8Array> {
    return this.delegate.protect(value, purpose);
  }

  async unprotect(value: Uint8Array, purpose: string): Promise<Uint8Array> {
    const key = await this.delegate.unprotect(value, purpose);
    this.resolvedKey = key;
    this.unprotectStarted.resolve(undefined);
    await this.unprotectRelease.promise;
    return key;
  }
}

async function createService(
  keyStore = new MemoryWindowsKeyStore(),
  recoveryKey = "recovery-key",
): Promise<ProfileCryptoService> {
  const service = new ProfileCryptoService({
    keyStore,
    randomBytes: deterministicBytes(),
  });
  await service.createEncryptedProfile({
    profileId: "profile-1",
    passphrase: "old-passphrase",
    recoveryKey,
  });
  return service;
}

describe("ProfileCryptoService", () => {
  it("does not re-key an existing encrypted profile while locked", async () => {
    const keyStore = new MemoryWindowsKeyStore();
    const original = await createService(keyStore);
    const envelope = await original.encrypt({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-1",
      body: { content: "secret" },
    });
    const metadata = original.metadata;
    if (!metadata) throw new Error("metadata missing");

    const reopened = new ProfileCryptoService({ keyStore, metadata });
    await expect(
      reopened.createEncryptedProfile({
        profileId: "profile-1",
        passphrase: "replacement-passphrase",
      }),
    ).rejects.toMatchObject({ code: "INVALID_PROFILE" });
    await expect(
      reopened.unlockWithPassphrase("old-passphrase"),
    ).resolves.toMatchObject({
      success: true,
    });

    await expect(reopened.decrypt(envelope)).resolves.toMatchObject({
      body: { content: "secret" },
    });
  });

  it("encrypts and decrypts an authenticated sensitive record", async () => {
    const service = await createService();
    const envelope = await service.encrypt({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-2",
      body: { content: "secret" },
    });

    await expect(service.decrypt(envelope)).resolves.toEqual({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-2",
      body: { content: "secret" },
    });
  });

  it("rejects a decrypt that completes after lock", async () => {
    const service = await createService();
    const envelope = await service.encrypt({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-2",
      body: { content: "secret" },
    });

    const pendingDecrypt = service.decrypt(envelope);
    service.lock();

    await expect(pendingDecrypt).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });
  });

  it("rejects a decode that completes after lock", async () => {
    const service = await createService();
    const encoded = await service.encode({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-2",
      body: { content: "secret" },
    });

    const pendingDecode = service.decode(encoded);
    service.lock();

    await expect(pendingDecode).rejects.toMatchObject({
      code: "PROFILE_LOCKED",
    });
  });

  it("rejects authenticated-data tampering without returning plaintext", async () => {
    const service = await createService();
    const envelope = await service.encrypt({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-2",
      body: { content: "secret" },
    });
    envelope.aad.recordId = "other";

    await expect(service.decrypt(envelope)).rejects.toMatchObject({
      code: "AUTHENTICATION_FAILED",
    });
  });

  it("uses a unique nonce for every envelope", async () => {
    const service = await createService();
    const first = await service.encrypt({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-1",
      body: { content: "same" },
    });
    const second = await service.encrypt({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-1",
      body: { content: "same" },
    });

    expect(second.nonce).not.toBe(first.nonce);
    expect(first.nonce).toHaveLength(16);
  });

  it("distinguishes wrong passphrases and corrupt wrapping slots", async () => {
    const service = await createService();
    service.lock();
    await expect(service.unlockWithPassphrase("wrong")).resolves.toMatchObject({
      success: false,
      error: "WRONG_PASSPHRASE",
    });

    const metadata = service.metadata;
    if (!metadata) throw new Error("metadata missing");
    const corrupt = new ProfileCryptoService({
      keyStore: new MemoryWindowsKeyStore(),
      metadata: {
        ...metadata,
        wrappingSlots: metadata.wrappingSlots.map((slot) => ({
          ...slot,
          wrappedKey: "corrupt",
        })),
      },
    });
    await expect(
      corrupt.unlockWithPassphrase("old-passphrase"),
    ).resolves.toMatchObject({
      success: false,
      error: "CORRUPT_WRAPPING_SLOT",
    });
  });

  it("prepares a rotation candidate without installing it and installs it on demand", async () => {
    const service = await createService();
    const metadataBefore = service.metadata;
    if (!metadataBefore) throw new Error("metadata missing");
    const slotBefore = metadataBefore.wrappingSlots.find(
      ({ kind }) => kind === "passphrase",
    );
    if (!slotBefore) throw new Error("passphrase slot missing");

    const candidate = await service.preparePassphraseRotation(
      "old-passphrase",
      "new-passphrase",
    );

    // preparation must not mutate the installed metadata or other slots
    expect(service.metadata).toEqual(metadataBefore);
    const slotCandidate = candidate.wrappingSlots.find(
      ({ kind }) => kind === "passphrase",
    );
    if (!slotCandidate) throw new Error("passphrase slot missing");
    expect(slotCandidate.id).not.toBe(slotBefore.id);
    expect(slotCandidate.wrappedKey).not.toBe(slotBefore.wrappedKey);
    expect(
      candidate.wrappingSlots.filter(({ kind }) => kind !== "passphrase"),
    ).toEqual(
      metadataBefore.wrappingSlots.filter(({ kind }) => kind !== "passphrase"),
    );

    // installation switches the passphrase slot only; the recovery slot still works
    service.installRotatedMetadata(candidate);
    service.lock();
    await expect(
      service.unlockWithPassphrase("new-passphrase"),
    ).resolves.toMatchObject({ success: true });
    service.lock();
    await expect(
      service.unlockWithRecoveryKey("recovery-key"),
    ).resolves.toMatchObject({ success: true });
  });

  it("prepares passphrase resets with normalized generated recovery keys", async () => {
    const generatedRecoveryKey = generateRecoveryKey();
    const service = await createService(
      new MemoryWindowsKeyStore(),
      generatedRecoveryKey,
    );
    const envelope = await service.encrypt({
      recordType: "clip",
      recordId: "reset-clip",
      objectRevision: "generation-1",
      body: { content: "reset-secret" },
    });
    const metadataBefore = service.metadata;
    if (!metadataBefore) throw new Error("metadata missing");

    service.lock();
    const spacedCandidate = await service.preparePassphraseReset(
      generatedRecoveryKey.toLowerCase().replaceAll("-", " "),
      "spaced-key-passphrase",
    );
    expect(service.metadata).toEqual(metadataBefore);
    expect(service.locked).toBe(false);
    expect(
      spacedCandidate.wrappingSlots.filter(({ kind }) => kind !== "passphrase"),
    ).toEqual(
      metadataBefore.wrappingSlots.filter(({ kind }) => kind !== "passphrase"),
    );

    service.lock();
    const separatorFreeCandidate = await service.preparePassphraseReset(
      generatedRecoveryKey.toLowerCase().replaceAll("-", ""),
      "separator-free-passphrase",
    );
    expect(service.metadata).toEqual(metadataBefore);
    expect(separatorFreeCandidate.keyVersion).toBe(metadataBefore.keyVersion);
    expect(separatorFreeCandidate.mailboxKey).toEqual(metadataBefore.mailboxKey);

    service.installRotatedMetadata(separatorFreeCandidate);
    service.lock();
    await expect(
      service.unlockWithPassphrase("old-passphrase"),
    ).resolves.toMatchObject({
      success: false,
      error: "WRONG_PASSPHRASE",
    });
    await expect(
      service.unlockWithPassphrase("separator-free-passphrase"),
    ).resolves.toMatchObject({ success: true });
    await expect(service.decrypt(envelope)).resolves.toMatchObject({
      body: { content: "reset-secret" },
    });
    service.lock();
    await expect(
      service.unlockWithRecoveryKey(generatedRecoveryKey),
    ).resolves.toMatchObject({ success: true });
  });

  it("rejects recovery resets with a wrong recovery code", async () => {
    const service = await createService();
    const metadataBefore = service.metadata;
    service.lock();

    await expect(
      service.preparePassphraseReset("incorrect-recovery-key", "new-passphrase"),
    ).rejects.toMatchObject({ code: "WRONG_RECOVERY_KEY" });
    expect(service.locked).toBe(true);
    expect(service.metadata).toEqual(metadataBefore);
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", " \t\n        "],
    ["too short", "short"],
    ["too many Unicode code points", "\u{1F510}".repeat(1025)],
  ])("rejects %s reset and rotation passphrases", async (_label, passphrase) => {
    const service = await createService();
    const metadataBefore = service.metadata;

    await expect(
      service.preparePassphraseRotation("old-passphrase", passphrase),
    ).rejects.toMatchObject({ code: "PASSPHRASE_INVALID" });
    service.lock();
    await expect(
      service.preparePassphraseReset("recovery-key", passphrase),
    ).rejects.toMatchObject({ code: "PASSPHRASE_INVALID" });
    expect(service.locked).toBe(true);
    expect(service.metadata).toEqual(metadataBefore);
  });

  it("reports an unavailable Windows key store instead of unlocking", async () => {
    const service = await createService();
    const metadata = service.metadata;
    if (!metadata) throw new Error("metadata missing");
    const unavailable = new ProfileCryptoService({
      metadata,
      keyStore: new UnavailableWindowsKeyStore(),
    });

    await expect(unavailable.unlockWithWindows()).resolves.toMatchObject({
      success: false,
      error: "WINDOWS_KEY_STORE_UNAVAILABLE",
    });
  });

  it("unlocks through the Windows slot and rejects plaintext after lock", async () => {
    const service = await createService();
    service.lock();
    await expect(service.unlockWithWindows()).resolves.toMatchObject({
      success: true,
    });
    service.lock();
    await expect(
      service.encrypt({
        recordType: "clip",
        recordId: "locked-clip",
        objectRevision: "generation-1",
        body: { content: "secret" },
      }),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
  });

  it("does not install a Windows key resolved after lock", async () => {
    const keyStore = new MemoryWindowsKeyStore();
    const original = await createService(keyStore);
    const metadata = original.metadata;
    if (!metadata) throw new Error("metadata missing");

    const blockingKeyStore = new BlockingWindowsKeyStore(keyStore);
    const service = new ProfileCryptoService({
      keyStore: blockingKeyStore,
      metadata,
    });
    const pendingUnlock = service.unlockWithWindows();
    await blockingKeyStore.unprotectStarted.promise;

    service.lock();
    blockingKeyStore.unprotectRelease.resolve(undefined);

    await expect(pendingUnlock).resolves.toMatchObject({
      success: false,
      error: "PROFILE_LOCKED",
    });
    expect(blockingKeyStore.resolvedKey).toEqual(new Uint8Array(32));
    expect(service.locked).toBe(true);
    await expect(
      service.encrypt({
        recordType: "clip",
        recordId: "locked-clip",
        objectRevision: "generation-1",
        body: { content: "secret" },
      }),
    ).rejects.toMatchObject({ code: "PROFILE_LOCKED" });
  });

  it("supports a plain profile codec without retaining encryption state", async () => {
    const service = ProfileCryptoService.createPlain("plain-profile");
    const encoded = await service.encode({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-1",
      body: { content: "plain" },
    });

    await expect(service.decode(encoded)).resolves.toMatchObject({
      body: { content: "plain" },
    });
  });
});

describe("validated manifest bootstrap loader", () => {
  it("reconstructs encrypted CryptoProfileMetadata from a validated manifest value", async () => {
    const keyStore = new MemoryWindowsKeyStore();
    const service = await createService(keyStore);
    const metadata = service.metadata;
    if (!metadata) throw new Error("metadata missing");
    const mailboxKey = metadata.mailboxKey;
    if (!mailboxKey) throw new Error("mailbox key missing");
    const manifest = {
      schemaVersion: 1,
      profileId: metadata.profileId,
      committedGeneration: "generation-1",
      revisionVector: { "desktop-actor": { wallTime: 1, counter: 0 } },
      cipherSuite: "aes-256-gcm",
      kdf: metadata.kdf,
      keyVersion: metadata.keyVersion,
      wrappingSlots: metadata.wrappingSlots,
      mailboxKey,
    };

    const loaded = loadCryptoProfileMetadataFromManifest(manifest);
    expect(loaded).toEqual(metadata);
    if (!loaded) throw new Error("metadata missing");

    const restored = new ProfileCryptoService({ keyStore, metadata: loaded });
    await expect(
      restored.unlockWithPassphrase("old-passphrase"),
    ).resolves.toMatchObject({ success: true });
    const encoded = await restored.encode({
      recordType: "clip",
      recordId: "clip-1",
      objectRevision: "generation-1",
      body: { content: "secret" },
    });
    await expect(restored.decode(encoded)).resolves.toMatchObject({
      body: { content: "secret" },
    });
  });

  it("reconstructs plain CryptoProfileMetadata from a modern plain manifest", async () => {
    const expected = ProfileCryptoService.createPlain(
      "plain-loader-profile",
    ).metadata;
    const manifest = {
      schemaVersion: 1,
      profileId: "plain-loader-profile",
      committedGeneration: "generation-1",
      revisionVector: { "desktop-actor": { wallTime: 0, counter: 0 } },
      cipherSuite: "none",
      kdf: null,
      keyVersion: 0,
      wrappingSlots: [],
    };

    expect(loadCryptoProfileMetadataFromManifest(manifest)).toEqual(expected);
  });

  it("reconstructs plain CryptoProfileMetadata from a legacy manifest without crypto fields", async () => {
    const expected = ProfileCryptoService.createPlain(
      "legacy-loader-profile",
    ).metadata;
    const manifest = {
      schemaVersion: 1,
      profileId: "legacy-loader-profile",
      committedGeneration: "generation-1",
      revisionVector: {},
    };

    expect(loadCryptoProfileMetadataFromManifest(manifest)).toEqual(expected);
  });

  it("rejects malformed and unknown-field manifest values", async () => {
    const keyStore = new MemoryWindowsKeyStore();
    const service = await createService(keyStore);
    const metadata = service.metadata;
    if (!metadata) throw new Error("metadata missing");
    const mailboxKey = metadata.mailboxKey;
    if (!mailboxKey) throw new Error("mailbox key missing");
    const validEncrypted = {
      schemaVersion: 1,
      profileId: metadata.profileId,
      committedGeneration: "generation-1",
      revisionVector: { "desktop-actor": { wallTime: 1, counter: 0 } },
      cipherSuite: "aes-256-gcm",
      kdf: metadata.kdf,
      keyVersion: metadata.keyVersion,
      wrappingSlots: metadata.wrappingSlots,
      mailboxKey,
    };
    expect(loadCryptoProfileMetadataFromManifest(validEncrypted)).toEqual(
      metadata,
    );

    const passphraseSlot = metadata.wrappingSlots.find(
      ({ kind }) => kind === "passphrase",
    );
    const malformed: unknown[] = [
      { ...validEncrypted, unexpectedField: "x" },
      { ...validEncrypted, keyVersion: 0 },
      { ...validEncrypted, kdf: null },
      { ...validEncrypted, cipherSuite: "none" },
      { ...validEncrypted, cipherSuite: "xchacha20" },
      { ...validEncrypted, mailboxKey: undefined },
      {
        ...validEncrypted,
        revisionVector: { "desktop-actor": { wallTime: -1, counter: 0 } },
      },
      { ...validEncrypted, schemaVersion: 2 },
      {
        ...validEncrypted,
        wrappingSlots: passphraseSlot
          ? [{ ...passphraseSlot, wrappedKey: "%%%" }]
          : [],
      },
      "not-an-object",
      null,
    ];
    for (const value of malformed) {
      expect(loadCryptoProfileMetadataFromManifest(value)).toBeNull();
    }
  });
});
