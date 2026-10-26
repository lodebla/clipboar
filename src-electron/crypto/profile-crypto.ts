import {
  createCipheriv,
  createDecipheriv,
  createHash,
  pbkdf2Sync,
  randomBytes as nodeRandomBytes,
} from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeRecoveryKey, passphraseIssue } from "../../src/shared/passphrase-policy";
import type {
  CryptoProfileMetadata,
  EncryptedEnvelope,
  SyncOperation,
  SyncOperationKind,
} from "../../src/shared/sync-contracts";
import { decodeBase64Url } from "../../src/shared/sync-contracts";
import {
  createRepositoryEnvelopeAad,
  decryptAesGcm,
  encodeBase64Url,
  encodeRepositoryEnvelope,
  encryptAesGcm,
  parseRepositoryEnvelope,
  serializeRepositoryAad,
  type EncryptedRepositoryEnvelope,
  type PlainRepositoryEnvelope,
  type RepositoryEnvelopeExpectation,
  type RepositoryRecordType,
  type RepositoryEnvelopeCodec,
  type SensitiveRecord,
} from "../../src/shared/crypto-envelope";
import {
  MemoryWindowsKeyStore,
  UnavailableWindowsKeyStore,
  type WindowsKeyStore,
  WindowsKeyStoreError,
} from "./windows-key-store";
import { deriveClipIdKey } from "../../src/shared/clip-identity";
import {
  deriveMailboxSealingKeys,
  openMailboxRecord,
  type MailboxSealingKeys,
} from "../sync/mailbox-seal";

export {
  MemoryWindowsKeyStore,
  UnavailableWindowsKeyStore,
} from "./windows-key-store";
export type { WindowsKeyStore } from "./windows-key-store";

const AES_KEY_BYTES = 32;
const AES_NONCE_BYTES = 12;
const AES_TAG_BYTES = 16;
const PROFILE_SALT_BYTES = 16;
const PBKDF2_ITERATIONS = 210_000;
const REPOSITORY_SCHEMA_VERSION = 1;

export type ProfileCryptoErrorCode =
  | "AUTHENTICATION_FAILED"
  | "CORRUPT_WRAPPING_SLOT"
  | "CORRUPT_WINDOWS_KEY_BLOB"
  | "INVALID_PROFILE"
  | "PROFILE_LOCKED"
  | "PROFILE_MISMATCH"
  | "UNSUPPORTED_CRYPTO_MODE"
  | "WINDOWS_KEY_STORE_UNAVAILABLE"
  | "WRONG_KEY_VERSION"
  | "WRONG_PASSPHRASE"
  | "WRONG_RECOVERY_KEY"
  | "PASSPHRASE_INVALID"
  | "ALREADY_ENCRYPTED";

export class ProfileCryptoError extends Error {
  readonly code: ProfileCryptoErrorCode;

  constructor(code: ProfileCryptoErrorCode, message: string = code) {
    super(message);
    this.name = "ProfileCryptoError";
    this.code = code;
  }
}

export interface UnlockSuccess {
  success: true;
  mode: "encrypted" | "plain";
  keyVersion: number;
}

export interface UnlockFailure {
  success: false;
  error: ProfileCryptoErrorCode;
}

export type UnlockResult = UnlockSuccess | UnlockFailure;

export interface CreateEncryptedProfileInput {
  profileId: string;
  passphrase: string;
  recoveryKey?: string;
}

export interface ProfileCryptoServiceOptions {
  metadata?: CryptoProfileMetadata;
  keyStore?: WindowsKeyStore;
  randomBytes?: (length: number) => Uint8Array;
}

export interface SyncOperationEnvelopeInput {
  kind: SyncOperationKind;
  targetId: string;
  body: unknown;
}

/**
 * Owns the profile master key, its wrapping slots, and the repository codec.
 * The mailbox key is a separate DPAPI-protected key so encrypted sync material
 * can be persisted while the profile master key is locked.
 */
export class ProfileCryptoService implements RepositoryEnvelopeCodec {
  private metadataValue: CryptoProfileMetadata | null;
  private keyStore: WindowsKeyStore;
  private readonly randomBytes: (length: number) => Uint8Array;
  private masterKey: Uint8Array | null = null;
  private mailboxKey: Uint8Array | null = null;
  private lockGeneration = 0;

  constructor(options: ProfileCryptoServiceOptions = {}) {
    this.metadataValue = options.metadata ? clone(options.metadata) : null;
    this.keyStore = options.keyStore || new UnavailableWindowsKeyStore();
    this.randomBytes =
      options.randomBytes ||
      ((length) => new Uint8Array(nodeRandomBytes(length)));
  }

  static createPlain(profileId: string): ProfileCryptoService {
    const normalized = parseProfileId(profileId);
    if (!normalized) throw new ProfileCryptoError("INVALID_PROFILE");
    return new ProfileCryptoService({
      metadata: {
        schemaVersion: 1,
        profileId: normalized,
        mode: "plain",
        keyVersion: 0,
        kdf: {
          name: "PBKDF2-SHA-256",
          salt: "",
          iterations: 0,
        },
        wrappingSlots: [],
      },
    });
  }

  get metadata(): CryptoProfileMetadata | null {
    return this.metadataValue ? clone(this.metadataValue) : null;
  }

  get mode(): "plain" | "encrypted" {
    return this.metadataValue?.mode || "plain";
  }

  get profileId(): string {
    const profileId = this.metadataValue?.profileId;
    if (!profileId) throw new ProfileCryptoError("INVALID_PROFILE");
    return profileId;
  }

  get keyVersion(): number {
    return this.metadataValue?.keyVersion || 0;
  }

  get locked(): boolean {
    return this.mode === "encrypted" && this.masterKey === null;
  }

  async createEncryptedProfile(
    input: CreateEncryptedProfileInput,
  ): Promise<CryptoProfileMetadata> {
    const profileId = parseProfileId(input.profileId);
    if (passphraseIssue(input.passphrase)) {
      throw new ProfileCryptoError("PASSPHRASE_INVALID");
    }
    if (!profileId || !isNonEmptyString(input.passphrase)) {
      throw new ProfileCryptoError("INVALID_PROFILE");
    }
    if (this.metadataValue) {
      throw new ProfileCryptoError(
        "INVALID_PROFILE",
        "Profile is already initialized",
      );
    }

    let masterKey: Uint8Array | null = null;
    let mailboxKey: Uint8Array | null = null;
    try {
      const generatedMasterKey = this.takeRandom(AES_KEY_BYTES);
      masterKey = generatedMasterKey;
      const generatedMailboxKey = this.takeRandom(AES_KEY_BYTES);
      mailboxKey = generatedMailboxKey;
      const salt = this.takeRandom(PROFILE_SALT_BYTES);
      const kdf = {
        name: "PBKDF2-SHA-256" as const,
        salt: encodeBase64Url(salt),
        iterations: PBKDF2_ITERATIONS,
      };
      zeroize(salt);
      const passphraseSlot = await this.createPassphraseSlot(
        profileId,
        "passphrase",
        input.passphrase,
        generatedMasterKey,
        kdf,
      );
      const wrappingSlots: CryptoProfileMetadata["wrappingSlots"] = [
        passphraseSlot,
      ];
      if (isNonEmptyString(input.recoveryKey)) {
        wrappingSlots.push(
          await this.createPassphraseSlot(
            profileId,
            "recovery",
            input.recoveryKey,
            generatedMasterKey,
            kdf,
          ),
        );
      }

      if (!this.keyStore.available) {
        throw new ProfileCryptoError("WINDOWS_KEY_STORE_UNAVAILABLE");
      }
      const windowsSlotId = this.createOpaqueId();
      let windowsWrappedKey: Uint8Array | null = null;
      try {
        windowsWrappedKey = await this.keyStore.protect(
          generatedMasterKey,
          wrappingPurpose(profileId, windowsSlotId, "windows-dpapi"),
        );
        wrappingSlots.push({
          id: windowsSlotId,
          kind: "windows-dpapi",
          wrappedKey: encodeBase64Url(windowsWrappedKey),
        });
      } catch (error) {
        throw mapKeyStoreError(error);
      } finally {
        zeroize(windowsWrappedKey);
      }

      const mailboxKeyId = this.createOpaqueId();
      let wrappedMailboxKey: Uint8Array | null = null;
      try {
        wrappedMailboxKey = await this.keyStore.protect(
          generatedMailboxKey,
          wrappingPurpose(profileId, mailboxKeyId, "mailbox"),
        );
        this.metadataValue = {
          schemaVersion: 1,
          profileId,
          mode: "encrypted",
          keyVersion: 1,
          kdf,
          wrappingSlots,
          mailboxKey: {
            id: mailboxKeyId,
            wrappedKey: encodeBase64Url(wrappedMailboxKey),
          },
        };
      } catch (error) {
        throw mapKeyStoreError(error);
      } finally {
        zeroize(wrappedMailboxKey);
      }

      this.masterKey = new Uint8Array(generatedMasterKey);
      this.mailboxKey = new Uint8Array(generatedMailboxKey);
      const metadata = this.metadataValue;
      if (!metadata) throw new ProfileCryptoError("INVALID_PROFILE");
      return clone(metadata);
    } finally {
      zeroize(masterKey);
      zeroize(mailboxKey);
    }
  }

  async unlockWithWindows(): Promise<UnlockResult> {
    const unlockGeneration = this.advanceLockGeneration();
    const metadata = this.requireEncryptedMetadata();
    const slot = metadata.wrappingSlots.find(
      ({ kind }) => kind === "windows-dpapi",
    );
    if (!slot)
      return { success: false, error: "WINDOWS_KEY_STORE_UNAVAILABLE" };
    if (!this.keyStore.available) {
      return { success: false, error: "WINDOWS_KEY_STORE_UNAVAILABLE" };
    }
    const wrapped = decodeBase64Url(slot.wrappedKey);
    if (!wrapped) return { success: false, error: "CORRUPT_WRAPPING_SLOT" };
    let key: Uint8Array | null = null;
    try {
      key = await this.keyStore.unprotect(
        wrapped,
        wrappingPurpose(metadata.profileId, slot.id, slot.kind),
      );
      if (this.lockGeneration !== unlockGeneration) {
        return { success: false, error: "PROFILE_LOCKED" };
      }
      this.installMasterKey(key);
      return this.unlockSuccess();
    } catch (error) {
      if (error instanceof WindowsKeyStoreError) {
        return {
          success: false,
          error:
            error.code === "WINDOWS_KEY_STORE_UNAVAILABLE"
              ? "WINDOWS_KEY_STORE_UNAVAILABLE"
              : "CORRUPT_WRAPPING_SLOT",
        };
      }
      return { success: false, error: "CORRUPT_WRAPPING_SLOT" };
    } finally {
      zeroize(key);
      zeroize(wrapped);
    }
  }

  async unlockWithPassphrase(passphrase: string): Promise<UnlockResult> {
    return this.unlockWithSecret("passphrase", passphrase, "WRONG_PASSPHRASE");
  }

  async unlockWithRecoveryKey(recoveryKey: string): Promise<UnlockResult> {
    const canonical = normalizeRecoveryKey(recoveryKey);
    const result = await this.unlockWithSecret("recovery", canonical, "WRONG_RECOVERY_KEY");
    return !result.success && canonical !== recoveryKey
      ? this.unlockWithSecret("recovery", recoveryKey, "WRONG_RECOVERY_KEY")
      : result;
  }

  async preparePassphraseRotation(
    currentPassphrase: string,
    replacementPassphrase: string,
  ): Promise<CryptoProfileMetadata> {
    const generation = this.lockGeneration;
    const metadata = this.requireEncryptedMetadata();
    const masterKey = this.requireMasterKey();
    let currentKey: Uint8Array | null = null;
    try {
      if (passphraseIssue(replacementPassphrase)) {
        throw new ProfileCryptoError("PASSPHRASE_INVALID");
      }
      const currentSlot = metadata.wrappingSlots.find(
        ({ kind }) => kind === "passphrase",
      );
      if (!currentSlot) throw new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
      currentKey = this.unwrapPassphraseSlot(
        metadata,
        currentSlot,
        currentPassphrase,
      );
      if (!constantTimeEqual(currentKey, masterKey)) {
        throw new ProfileCryptoError("WRONG_PASSPHRASE");
      }
      const replacementSlot = await this.createPassphraseSlot(
        metadata.profileId,
        "passphrase",
        replacementPassphrase,
        masterKey,
        metadata.kdf,
      );
      if (this.lockGeneration !== generation) {
        throw new ProfileCryptoError("PROFILE_LOCKED");
      }
      return {
        ...metadata,
        wrappingSlots: metadata.wrappingSlots.map((slot) =>
          slot.kind === "passphrase" ? replacementSlot : slot,
        ),
      };
    } finally {
      zeroize(currentKey);
      zeroize(masterKey);
    }
  }

  async preparePassphraseReset(
    recoveryKey: string,
    replacementPassphrase: string,
  ): Promise<CryptoProfileMetadata> {
    if (passphraseIssue(replacementPassphrase)) {
      throw new ProfileCryptoError("PASSPHRASE_INVALID");
    }
    const unlocked = await this.unlockWithRecoveryKey(recoveryKey);
    if (!unlocked.success) throw new ProfileCryptoError(unlocked.error);
    const generation = this.lockGeneration;
    const metadata = this.requireEncryptedMetadata();
    const masterKey = this.requireMasterKey();
    try {
      const replacement = await this.createPassphraseSlot(
        metadata.profileId, "passphrase", replacementPassphrase, masterKey, metadata.kdf,
      );
      if (generation !== this.lockGeneration) throw new ProfileCryptoError("PROFILE_LOCKED");
      return {
        ...metadata,
        wrappingSlots: metadata.wrappingSlots.map(slot => slot.kind === "passphrase" ? replacement : slot),
      };
    } finally {
      zeroize(masterKey);
    }
  }

  installEncryption(candidate: ProfileCryptoService): void {
    if (this.mode !== "plain" || candidate.mode !== "encrypted" || candidate.profileId !== this.profileId) {
      throw new ProfileCryptoError("PROFILE_MISMATCH");
    }
    this.keyStore = candidate.keyStore;
    this.metadataValue = candidate.metadata;
    this.masterKey = candidate.requireMasterKey();
    this.mailboxKey = candidate.mailboxKey ? new Uint8Array(candidate.mailboxKey) : null;
  }

  installRotatedMetadata(candidate: CryptoProfileMetadata): void {
    const metadata = this.requireEncryptedMetadata();
    if (
      candidate.mode !== "encrypted" ||
      candidate.profileId !== metadata.profileId ||
      candidate.keyVersion !== metadata.keyVersion ||
      !isDeepStrictEqual(candidate.kdf, metadata.kdf) ||
      !isDeepStrictEqual(candidate.mailboxKey, metadata.mailboxKey)
    ) {
      throw new ProfileCryptoError(
        "PROFILE_MISMATCH",
        "Rotation candidate does not match the installed crypto profile",
      );
    }
    this.metadataValue = clone(candidate);
  }

  lock(): void {
    this.advanceLockGeneration();
    this.zeroizeMasterKey();
    zeroize(this.mailboxKey);
    this.mailboxKey = null;
  }

  async encrypt<T>(
    record: SensitiveRecord<T>,
  ): Promise<EncryptedRepositoryEnvelope> {
    const key = this.requireMasterKey();
    try {
      return await this.encryptRepositoryRecord(key, record);
    } finally {
      zeroize(key);
    }
  }

  async decrypt<T>(
    envelope: EncryptedRepositoryEnvelope,
  ): Promise<SensitiveRecord<T>> {
    const generation = this.lockGeneration;
    const key = this.requireMasterKey();
    try {
      return await this.decryptRepositoryRecord(
        key,
        envelope,
        undefined,
        generation,
      );
    } finally {
      zeroize(key);
    }
  }

  async encode<T>(record: SensitiveRecord<T>): Promise<Uint8Array> {
    if (this.mode === "plain") {
      const envelope: PlainRepositoryEnvelope<T> = {
        schemaVersion: 1,
        mode: "none",
        authentication: {
          profileId: this.profileId,
          recordType: record.recordType,
          recordId: record.recordId,
          objectRevision: record.objectRevision,
        },
        body: clone(record.body),
      };
      return encodeRepositoryEnvelope(envelope);
    }
    return encodeRepositoryEnvelope(await this.encrypt(record));
  }
  async decode<T>(
    bytes: Uint8Array,
    expectation: RepositoryEnvelopeExpectation = {},
  ): Promise<SensitiveRecord<T>> {
    const parsedExpectation =
      this.mode === "encrypted"
        ? toEncryptedExpectation(expectation)
        : expectation;
    const envelope = parseRepositoryEnvelope(
      bytesToJson(bytes),
      parsedExpectation,
    );
    if (!envelope) throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    if (envelope.mode === "none") {
      if (this.mode !== "plain") {
        throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
      }
      if (envelope.authentication.profileId !== this.profileId) {
        throw new ProfileCryptoError("PROFILE_MISMATCH");
      }
      return {
        recordType: envelope.authentication.recordType,
        recordId: envelope.authentication.recordId,
        objectRevision: envelope.authentication.objectRevision,
        body: clone(envelope.body) as T,
      };
    }
    if (this.mode !== "encrypted") {
      throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
    }
    const generation = this.lockGeneration;
    const key = this.requireMasterKey();
    try {
      return (await this.decryptRepositoryRecord(
        key,
        envelope as EncryptedRepositoryEnvelope,
        expectation.recordId,
        generation,
      )) as SensitiveRecord<T>;
    } finally {
      zeroize(key);
    }
  }

  async encodeMailbox(
    recordType: "mailbox-operation" | "mailbox-ack",
    recordId: string,
    body: unknown,
  ): Promise<Uint8Array> {
    if (this.mode === "plain") {
      return this.encode({
        recordType,
        recordId,
        objectRevision: "mailbox",
        body,
      });
    }
    const key = await this.requireMailboxKey();
    try {
      const envelope = await this.encryptRepositoryRecord(key, {
        recordType,
        recordId,
        objectRevision: "mailbox",
        body,
      });
      return encodeRepositoryEnvelope(envelope);
    } finally {
      zeroize(key);
    }
  }

  async decodeMailbox<T>(
    bytes: Uint8Array,
    recordType: "mailbox-operation" | "mailbox-ack",
    recordId?: string,
  ): Promise<T> {
    if (this.mode === "plain") {
      const decoded = await this.decode<T>(bytes, {
        profileId: this.profileId,
        recordType,
        ...(recordId ? { recordId } : {}),
      });
      return decoded.body;
    }
    const value = bytesToJson(bytes);
    const envelope = parseRepositoryEnvelope(
      value,
      toEncryptedExpectation({
        profileId: this.profileId,
        recordType,
        ...(recordId ? { recordId } : {}),
      }),
    );
    if (!envelope || envelope.mode !== "aes-256-gcm") {
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    }
    const key = await this.requireMailboxKey();
    try {
      const decoded = await this.decryptRepositoryRecord(
        key,
        envelope,
        recordId,
      );
      return decoded.body as T;
    } finally {
      zeroize(key);
    }
  }

  /**
   * X25519 public key the native host seals offline incoming-mailbox records
   * to (encrypted profiles). Derived from the mailbox key, so it is available
   * while the profile is locked and needs no extra metadata.
   */
  async mailboxSealingPublicKey(): Promise<Uint8Array> {
    const key = await this.requireMailboxKey();
    let keys: MailboxSealingKeys | null = null;
    try {
      keys = deriveMailboxSealingKeys(key);
      return keys.publicKey;
    } finally {
      zeroize(key);
      zeroize(keys?.privateKey ?? null);
    }
  }

  /** Opens a host-sealed incoming-mailbox record (works while locked). */
  async openSealedMailbox<T>(bytes: Uint8Array): Promise<T> {
    const key = await this.requireMailboxKey();
    let keys: MailboxSealingKeys | null = null;
    try {
      keys = deriveMailboxSealingKeys(key);
      return bytesToJson(openMailboxRecord({ profileId: this.profileId, keys, bytes })) as T;
    } catch (error) {
      if (error instanceof ProfileCryptoError) throw error;
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    } finally {
      zeroize(key);
      zeroize(keys?.privateKey ?? null);
    }
  }
  async encryptSyncBody(
    input: SyncOperationEnvelopeInput,
  ): Promise<EncryptedEnvelope> {
    const key = this.requireMasterKey();
    try {
      const recordType = syncRecordType(input.kind);
      const nonce = this.takeRandom(AES_NONCE_BYTES);
      const aad = {
        profileId: this.profileId,
        recordType,
        recordId: input.targetId,
        schemaVersion: REPOSITORY_SCHEMA_VERSION,
      } as const;
      const ciphertext = await encryptAesGcm(
        key,
        nonce,
        new TextEncoder().encode(JSON.stringify(input.body)),
        new TextEncoder().encode(JSON.stringify(aad)),
      );
      return {
        mode: "aes-256-gcm",
        keyVersion: this.keyVersion,
        nonce: encodeBase64Url(nonce),
        ciphertext: encodeBase64Url(ciphertext),
        aad,
      };
    } finally {
      zeroize(key);
    }
  }

  async decryptSyncBody(operation: SyncOperation): Promise<unknown> {
    if (this.mode !== "encrypted") {
      throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
    }
    if (operation.encryptedBody.mode !== "aes-256-gcm") {
      throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
    }
    const envelope = operation.encryptedBody;
    if (
      envelope.keyVersion !== this.keyVersion ||
      envelope.aad.profileId !== this.profileId ||
      envelope.aad.recordId !== operation.targetId ||
      envelope.aad.recordType !== syncRecordType(operation.kind) ||
      envelope.aad.schemaVersion !== REPOSITORY_SCHEMA_VERSION
    ) {
      if (envelope.aad.profileId !== this.profileId) {
        throw new ProfileCryptoError("PROFILE_MISMATCH");
      }
      if (envelope.keyVersion !== this.keyVersion) {
        throw new ProfileCryptoError("WRONG_KEY_VERSION");
      }
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    }
    const nonce = decodeBase64UrlStrict(envelope.nonce, AES_NONCE_BYTES);
    const ciphertext = decodeBase64UrlStrict(
      envelope.ciphertext,
      undefined,
      AES_TAG_BYTES,
    );
    if (!nonce || !ciphertext) {
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    }
    const generation = this.lockGeneration;
    const key = this.requireMasterKey();
    let plaintext: Uint8Array | null = null;
    try {
      plaintext = await decryptAesGcm(
        key,
        nonce,
        ciphertext,
        new TextEncoder().encode(JSON.stringify(envelope.aad)),
      );
      if (this.lockGeneration !== generation) {
        throw new ProfileCryptoError("PROFILE_LOCKED");
      }
      return JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
    } catch (error) {
      if (error instanceof ProfileCryptoError) throw error;
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    } finally {
      zeroize(plaintext);
      zeroize(key);
    }
  }

  private async unlockWithSecret(
    kind: "passphrase" | "recovery",
    secret: string,
    wrongError: "WRONG_PASSPHRASE" | "WRONG_RECOVERY_KEY",
  ): Promise<UnlockResult> {
    const unlockGeneration = this.advanceLockGeneration();
    const metadata = this.requireEncryptedMetadata();
    const slot = metadata.wrappingSlots.find(
      ({ kind: slotKind }) => slotKind === kind,
    );
    if (!slot || !isNonEmptyString(secret)) {
      return { success: false, error: wrongError };
    }
    let key: Uint8Array | null = null;
    try {
      key = this.unwrapPassphraseSlot(metadata, slot, secret);
      if (this.lockGeneration !== unlockGeneration) {
        return { success: false, error: "PROFILE_LOCKED" };
      }
      this.installMasterKey(key);
      return this.unlockSuccess();
    } catch (error) {
      if (error instanceof ProfileCryptoError) {
        return { success: false, error: error.code === "WRONG_PASSPHRASE" ? wrongError : error.code };
      }
      return { success: false, error: "CORRUPT_WRAPPING_SLOT" };
    } finally {
      zeroize(key);
    }
  }

  private async createPassphraseSlot(
    profileId: string,
    kind: "passphrase" | "recovery",
    secret: string,
    masterKey: Uint8Array,
    kdf: CryptoProfileMetadata["kdf"],
  ): Promise<CryptoProfileMetadata["wrappingSlots"][number]> {
    const id = this.createOpaqueId();
    const derivedKey = derivePassphraseKey(secret, kdf);
    let wrapped: Uint8Array | null = null;
    try {
      wrapped = wrapKey(
        derivedKey,
        masterKey,
        wrappingPurpose(profileId, id, kind),
        this.takeRandom(AES_NONCE_BYTES),
      );
      return { id, kind, wrappedKey: encodeBase64Url(wrapped) };
    } finally {
      zeroize(wrapped);
      zeroize(derivedKey);
    }
  }

  private unwrapPassphraseSlot(
    metadata: CryptoProfileMetadata,
    slot: CryptoProfileMetadata["wrappingSlots"][number],
    secret: string,
  ): Uint8Array {
    const wrapped = decodeBase64Url(slot.wrappedKey);
    let derivedKey: Uint8Array | null = null;
    try {
      if (!wrapped || wrapped.byteLength < AES_NONCE_BYTES + AES_TAG_BYTES) {
        throw new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
      }
      derivedKey = derivePassphraseKey(secret, metadata.kdf);
      const key = unwrapKey(
        derivedKey,
        wrapped,
        wrappingPurpose(metadata.profileId, slot.id, slot.kind),
      );
      if (key.byteLength !== AES_KEY_BYTES) {
        zeroize(key);
        throw new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
      }
      return key;
    } catch (error) {
      if (error instanceof ProfileCryptoError) throw error;
      throw new ProfileCryptoError("WRONG_PASSPHRASE");
    } finally {
      zeroize(derivedKey);
      zeroize(wrapped);
    }
  }

  private async encryptRepositoryRecord<T>(
    key: Uint8Array,
    record: SensitiveRecord<T>,
  ): Promise<EncryptedRepositoryEnvelope> {
    const nonce = this.takeRandom(AES_NONCE_BYTES);
    const aad = createRepositoryEnvelopeAad(
      this.profileId,
      record.recordType,
      repositoryEnvelopeRecordId(record.recordType, record.recordId),
      record.objectRevision,
      this.keyVersion,
    );
    let plaintext: Uint8Array;
    try {
      plaintext = new TextEncoder().encode(
        JSON.stringify({
          recordType: record.recordType,
          recordId: record.recordId,
          objectRevision: record.objectRevision,
          body: record.body,
        }),
      );
    } catch {
      throw new ProfileCryptoError("INVALID_PROFILE");
    }
    try {
      const ciphertext = await encryptAesGcm(
        key,
        nonce,
        plaintext,
        serializeRepositoryAad(aad),
      );
      return {
        schemaVersion: 1,
        mode: "aes-256-gcm",
        keyVersion: this.keyVersion,
        nonce: encodeBase64Url(nonce),
        ciphertext: encodeBase64Url(ciphertext),
        aad,
      };
    } finally {
      zeroize(plaintext);
    }
  }

  private async decryptRepositoryRecord<T>(
    key: Uint8Array,
    envelope: EncryptedRepositoryEnvelope,
    expectedRecordId?: string,
    expectedGeneration?: number,
  ): Promise<SensitiveRecord<T>> {
    const parsed = parseRepositoryEnvelope(envelope, {
      profileId: this.profileId,
      keyVersion: this.keyVersion,
    });
    if (!parsed || parsed.mode !== "aes-256-gcm") {
      if (
        isRecord(envelope) &&
        isRecord(envelope.aad) &&
        envelope.aad.profileId !== this.profileId
      ) {
        throw new ProfileCryptoError("PROFILE_MISMATCH");
      }
      if (isRecord(envelope) && envelope.keyVersion !== this.keyVersion) {
        throw new ProfileCryptoError("WRONG_KEY_VERSION");
      }
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    }
    const nonce = decodeBase64UrlStrict(parsed.nonce, AES_NONCE_BYTES);
    const ciphertext = decodeBase64UrlStrict(
      parsed.ciphertext,
      undefined,
      AES_TAG_BYTES,
    );
    if (!nonce || !ciphertext) {
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    }
    let plaintext: Uint8Array | null = null;
    try {
      plaintext = await decryptAesGcm(
        key,
        nonce,
        ciphertext,
        serializeRepositoryAad(parsed.aad),
      );
      if (
        expectedGeneration !== undefined &&
        this.lockGeneration !== expectedGeneration
      ) {
        throw new ProfileCryptoError("PROFILE_LOCKED");
      }
      const inner = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
      if (
        !isRecord(inner) ||
        !isRepositoryRecordType(inner.recordType) ||
        !isNonEmptyString(inner.recordId) ||
        !isNonEmptyString(inner.objectRevision) ||
        !Object.hasOwn(inner, "body") ||
        inner.recordType !== parsed.aad.recordType ||
        (expectedRecordId !== undefined &&
          inner.recordId !== expectedRecordId) ||
        repositoryEnvelopeRecordId(inner.recordType, inner.recordId) !==
          parsed.aad.recordId ||
        inner.objectRevision !== parsed.aad.objectRevision
      ) {
        throw new ProfileCryptoError("AUTHENTICATION_FAILED");
      }
      return {
        recordType: inner.recordType,
        recordId: inner.recordId,
        objectRevision: inner.objectRevision,
        body: inner.body as T,
      };
    } catch (error) {
      if (error instanceof ProfileCryptoError) throw error;
      throw new ProfileCryptoError("AUTHENTICATION_FAILED");
    } finally {
      zeroize(plaintext);
    }
  }
  private async requireMailboxKey(): Promise<Uint8Array> {
    if (this.mode !== "encrypted") {
      throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
    }
    if (this.mailboxKey) return new Uint8Array(this.mailboxKey);
    const metadata = this.requireEncryptedMetadata();
    const mailbox = metadata.mailboxKey;
    if (!mailbox || !this.keyStore.available) {
      throw new ProfileCryptoError("WINDOWS_KEY_STORE_UNAVAILABLE");
    }
    const wrapped = decodeBase64Url(mailbox.wrappedKey);
    if (!wrapped) throw new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
    const generation = this.lockGeneration;
    let key: Uint8Array | null = null;
    try {
      key = await this.keyStore.unprotect(
        wrapped,
        wrappingPurpose(metadata.profileId, mailbox.id, "mailbox"),
      );
      if (key.byteLength !== AES_KEY_BYTES) {
        throw new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
      }
      if (this.lockGeneration !== generation) {
        throw new ProfileCryptoError("PROFILE_LOCKED");
      }
      this.mailboxKey = new Uint8Array(key);
      return new Uint8Array(key);
    } catch (error) {
      if (error instanceof ProfileCryptoError) throw error;
      throw mapKeyStoreError(error);
    } finally {
      zeroize(key);
      zeroize(wrapped);
    }
  }

  private requireEncryptedMetadata(): CryptoProfileMetadata {
    if (!this.metadataValue || this.metadataValue.mode !== "encrypted") {
      throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
    }
    return this.metadataValue;
  }

  /** Content-derived clip-id key of this encrypted profile (Sync Conflict Rule 3). */
  async clipIdKey(): Promise<Uint8Array> {
    const master = this.requireMasterKey();
    try {
      return await deriveClipIdKey(master);
    } finally {
      zeroize(master);
    }
  }

  /**
   * Copy of the unlocked master key, only for wrapping it to a paired
   * browser in the authenticated handoff (Task 13). Callers zeroize it.
   */
  exportMasterKeyForHandoff(): Uint8Array {
    return this.requireMasterKey();
  }

  private requireMasterKey(): Uint8Array {
    if (this.mode !== "encrypted") {
      throw new ProfileCryptoError("UNSUPPORTED_CRYPTO_MODE");
    }
    if (!this.masterKey) throw new ProfileCryptoError("PROFILE_LOCKED");
    return new Uint8Array(this.masterKey);
  }

  private installMasterKey(key: Uint8Array): void {
    if (key.byteLength !== AES_KEY_BYTES) {
      throw new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
    }
    this.zeroizeMasterKey();
    this.masterKey = new Uint8Array(key);
  }

  private zeroizeMasterKey(): void {
    if (this.masterKey) this.masterKey.fill(0);
    this.masterKey = null;
  }
  private advanceLockGeneration(): number {
    this.lockGeneration += 1;
    return this.lockGeneration;
  }

  private unlockSuccess(): UnlockSuccess {
    return { success: true, mode: "encrypted", keyVersion: this.keyVersion };
  }

  private takeRandom(length: number): Uint8Array {
    const value = this.randomBytes(length);
    try {
      if (!(value instanceof Uint8Array) || value.byteLength !== length) {
        throw new ProfileCryptoError("INVALID_PROFILE");
      }
      return new Uint8Array(value);
    } finally {
      zeroize(value);
    }
  }

  private createOpaqueId(): string {
    return encodeBase64Url(this.takeRandom(16));
  }
}

function derivePassphraseKey(
  passphrase: string,
  kdf: CryptoProfileMetadata["kdf"],
): Uint8Array {
  const salt = decodeBase64Url(kdf.salt);
  try {
    if (
      !salt ||
      salt.byteLength === 0 ||
      kdf.name !== "PBKDF2-SHA-256" ||
      !Number.isSafeInteger(kdf.iterations) ||
      kdf.iterations <= 0
    ) {
      throw new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
    }
    return new Uint8Array(
      pbkdf2Sync(
        passphrase,
        Buffer.from(salt),
        kdf.iterations,
        AES_KEY_BYTES,
        "sha256",
      ),
    );
  } finally {
    zeroize(salt);
  }
}

function wrapKey(
  key: Uint8Array,
  plaintext: Uint8Array,
  purpose: string,
  nonce: Uint8Array,
): Uint8Array {
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(purpose, "utf8"));
  return new Uint8Array(
    Buffer.concat([
      nonce,
      cipher.update(Buffer.from(plaintext)),
      cipher.final(),
      cipher.getAuthTag(),
    ]),
  );
}

function unwrapKey(
  key: Uint8Array,
  wrapped: Uint8Array,
  purpose: string,
): Uint8Array {
  const bytes = Buffer.from(wrapped);
  const nonce = bytes.subarray(0, AES_NONCE_BYTES);
  const ciphertext = bytes.subarray(AES_NONCE_BYTES, -AES_TAG_BYTES);
  const tag = bytes.subarray(-AES_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(purpose, "utf8"));
  decipher.setAuthTag(tag);
  return new Uint8Array(
    Buffer.concat([decipher.update(ciphertext), decipher.final()]),
  );
}

function wrappingPurpose(
  profileId: string,
  slotId: string,
  kind: string,
): string {
  return `clipboard-manager/profile/${profileId}/key/${kind}/${slotId}`;
}

function syncRecordType(kind: SyncOperationKind): string {
  switch (kind) {
    case "clip-upsert":
    case "clip-delete":
    case "clip-replace":
    case "pin-set":
    case "language-set":
    case "ocr-set":
    case "snippet-set":
      return "clip";
    case "slot-assign":
    case "slot-remove":
      return "quick-slot";
    case "shared-setting-set":
      return "shared-setting";
  }
}

function repositoryEnvelopeRecordId(
  recordType: RepositoryRecordType,
  recordId: string,
): string {
  return encodeBase64Url(repositoryIdentityDigest(recordType, recordId));
}

export function repositoryStorageSegment(
  recordType: RepositoryRecordType,
  recordId: string,
): string {
  return repositoryIdentityDigest(recordType, recordId).toString("hex");
}

function repositoryIdentityDigest(
  recordType: RepositoryRecordType,
  recordId: string,
): Buffer {
  return createHash("sha256")
    .update(Buffer.from(`${recordType}\u0000${recordId}`, "utf16le"))
    .digest();
}

function toEncryptedExpectation(
  expectation: RepositoryEnvelopeExpectation,
): RepositoryEnvelopeExpectation {
  if (!expectation.recordType || !expectation.recordId) return expectation;
  return {
    ...expectation,
    recordId: repositoryEnvelopeRecordId(
      expectation.recordType,
      expectation.recordId,
    ),
  };
}

function isRepositoryRecordType(value: unknown): value is RepositoryRecordType {
  return (
    value === "catalog" ||
    value === "shared-settings" ||
    value === "quick-slots" ||
    value === "clip" ||
    value === "thumbnail" ||
    value === "link-preview" ||
    value === "search-index" ||
    value === "journal" ||
    value === "mailbox-operation" ||
    value === "mailbox-ack" ||
    value === "recovery"
  );
}

function decodeBase64UrlStrict(
  value: unknown,
  exactLength?: number,
  minimumLength?: number,
): Uint8Array | null {
  const decoded = decodeBase64Url(value);
  if (!decoded) return null;
  if (exactLength !== undefined && decoded.byteLength !== exactLength)
    return null;
  if (minimumLength !== undefined && decoded.byteLength < minimumLength)
    return null;
  return decoded;
}

function mapKeyStoreError(error: unknown): ProfileCryptoError {
  if (
    error instanceof WindowsKeyStoreError &&
    error.code === "WINDOWS_KEY_STORE_UNAVAILABLE"
  ) {
    return new ProfileCryptoError("WINDOWS_KEY_STORE_UNAVAILABLE");
  }
  return new ProfileCryptoError("CORRUPT_WRAPPING_SLOT");
}
function zeroize(value: Uint8Array | null | undefined): void {
  if (value instanceof Uint8Array) value.fill(0);
}

function parseProfileId(value: unknown): string | null {
  return isNonEmptyString(value) ? value.trim() : null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}

function bytesToJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new ProfileCryptoError("AUTHENTICATION_FAILED");
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
