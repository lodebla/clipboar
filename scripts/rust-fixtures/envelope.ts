import { createCipheriv, createDecipheriv, pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import {
  ProfileCryptoService,
  repositoryStorageSegment,
  type WindowsKeyStore,
} from "../../src-electron/crypto/profile-crypto";
import {
  WindowsKeyStoreError,
  SafeStorageWindowsKeyStore,
} from "../../src-electron/crypto/windows-key-store";
import {
  createRepositoryEnvelopeAad,
  encodeBase64Url,
  encodeRepositoryEnvelope,
  encryptAesGcm,
  parseRepositoryEnvelopeBytes,
  serializeRepositoryAad,
  type EncryptedRepositoryEnvelope,
  type SensitiveRecord,
} from "../../src/shared/crypto-envelope";
import {
  clipIdFor,
  deriveClipIdKey,
  PLAIN_CLIP_ID_KEY,
} from "../../src/shared/clip-identity";
import {
  decodeBase64Url,
  parseSyncOperation,
  type CryptoProfileMetadata,
  type SyncOperation,
} from "../../src/shared/sync-contracts";
import {
  normalizeRecoveryKey,
  passphraseIssue,
} from "../../src/shared/passphrase-policy";
import {
  deriveMailboxSealingKeys,
  openMailboxRecord,
} from "../../src-electron/sync/mailbox-seal";
import {
  createMailboxWriter,
  listIncomingRecords,
  MailboxFullError,
} from "../../src-electron/sync/mailbox";
import { loadCryptoProfileMetadataFromManifest } from "../../src-electron/repository/desktop-history-repository";

export const FIXTURE_PASSPHRASE = "synthetic-passphrase-🔐";
export const FIXTURE_RECOVERY_KEY =
  "ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2-34567-89ABC-DEFGH";
export const FIXTURE_PROFILE_ID = "synthetic-profile-🍃";
export function deterministicProfileEntropy(
  start = 1,
): (length: number) => Uint8Array {
  let counter = start;
  return (length) => new Uint8Array(length).fill(counter++ % 255);
}
/** A fixture-only implementation of the existing KeyStore seam; never user keys. */
export function fixtureKeyStore(): WindowsKeyStore {
  const key = Buffer.alloc(32, 0x63);
  return {
    available: true,
    async protect(value, purpose) {
      const nonce = Buffer.alloc(12, 0xa5);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(Buffer.from(purpose, "utf8"));
      return new Uint8Array(
        Buffer.concat([
          nonce,
          cipher.update(value),
          cipher.final(),
          cipher.getAuthTag(),
        ]),
      );
    },
    async unprotect(value, purpose) {
      try {
        const bytes = Buffer.from(value);
        const cipher = createDecipheriv(
          "aes-256-gcm",
          key,
          bytes.subarray(0, 12),
        );
        cipher.setAAD(Buffer.from(purpose, "utf8"));
        cipher.setAuthTag(bytes.subarray(-16));
        return new Uint8Array(
          Buffer.concat([
            cipher.update(bytes.subarray(12, -16)),
            cipher.final(),
          ]),
        );
      } catch {
        throw new WindowsKeyStoreError("CORRUPT_WINDOWS_KEY_BLOB");
      }
    },
  };
}
async function createProfile(): Promise<ProfileCryptoService> {
  const profile = new ProfileCryptoService({
    keyStore: fixtureKeyStore(),
    randomBytes: deterministicProfileEntropy(),
  });
  await profile.createEncryptedProfile({
    profileId: FIXTURE_PROFILE_ID,
    passphrase: FIXTURE_PASSPHRASE,
    recoveryKey: FIXTURE_RECOVERY_KEY,
  });
  return profile;
}
async function put(
  root: string,
  name: string,
  bytes: string | Uint8Array,
): Promise<void> {
  const filename = path.join(root, name);
  await mkdir(path.dirname(filename), { recursive: true });
  await writeFile(filename, bytes);
}
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
async function failure(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (error) {
    return error !== null &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "string"
      ? error.code
      : "ERROR";
  }
  throw new Error("Fixture negative unexpectedly succeeded");
}

export async function generateEnvelope(
  outputRoot: string,
  options: { check?: boolean } = {},
): Promise<void> {
  const root = path.join(outputRoot, "envelopes");
  const encrypted = await createProfile();
  const plain = ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID);
  const records: SensitiveRecord[] = [
    {
      recordType: "clip",
      recordId: "clip-\ud800-🍃\u0000\uFDD0",
      objectRevision: "generation-1",
      body: {
        content: 'Caffè ☕\n"\\\t\u0000\udfff\uFDD0',
        optional: undefined,
        explicitNull: null,
        "10": 10,
        "2": 2,
        numbers: [1, -0, 1e-7, 1e21, 9007199254740991],
        astral: "🧪",
      },
    },
    {
      recordType: "catalog",
      recordId: "catalog",
      objectRevision: "g-2",
      body: { entries: [], revision: 1.5 },
    },
    {
      recordType: "shared-settings",
      recordId: "shared",
      objectRevision: "g-2",
      body: { language: "it", nullable: null },
    },
    {
      recordType: "quick-slots",
      recordId: "slots",
      objectRevision: "g-2",
      body: [{ slot: 1, itemId: "clip-1" }],
    },
    {
      recordType: "thumbnail",
      recordId: "thumb-1",
      objectRevision: "m-2",
      body: { dataUrl: "data:image/png;base64,AA==" },
    },
    {
      recordType: "link-preview",
      recordId: "url-1",
      objectRevision: "m-2",
      body: null,
    },
    {
      recordType: "search-index",
      recordId: "index",
      objectRevision: "g-2",
      body: { version: "trigram-v2", documents: [] },
    },
    {
      recordType: "journal",
      recordId: "tx-1",
      objectRevision: "g-3",
      body: { omitted: undefined, value: null },
    },
    {
      recordType: "mailbox-operation",
      recordId: "actor/op",
      objectRevision: "mailbox",
      body: { encryptedBody: { mode: "none", body: null } },
    },
    {
      recordType: "mailbox-ack",
      recordId: "ack",
      objectRevision: "mailbox",
      body: { actor: 0 },
    },
    {
      recordType: "recovery",
      recordId: "recovery",
      objectRevision: "g-3",
      body: [],
    },
  ];
  const cases = [];
  for (const [index, record] of records.entries()) {
    const stem = `${String(index).padStart(2, "0")}-${record.recordType}`;
    const plainFile = `${stem}.plain.envelope`;
    const encryptedFile = `${stem}.encrypted.envelope`;
    await put(root, plainFile, await plain.encode(record));
    const bytes = await encrypted.encode(record);
    await put(root, encryptedFile, bytes);
    const envelope = parseRepositoryEnvelopeBytes(bytes);
    if (!envelope || envelope.mode !== "aes-256-gcm")
      throw new Error("TS produced invalid encrypted envelope");
    const identityHex = repositoryStorageSegment(
      record.recordType,
      record.recordId,
    );
    const aad = createRepositoryEnvelopeAad(
      FIXTURE_PROFILE_ID,
      record.recordType,
      encodeBase64Url(Buffer.from(identityHex, "hex")),
      record.objectRevision,
      1,
    );
    const aadFile = `${stem}.aad`;
    await put(root, aadFile, serializeRepositoryAad(aad));
    const identityFile = `${stem}.identity.utf16le`;
    await put(
      root,
      identityFile,
      Buffer.from(`${record.recordType}\0${record.recordId}`, "utf16le"),
    );
    cases.push({
      record,
      plainFile,
      encryptedFile,
      aadFile,
      identityFile,
      identityHex,
      recordIdHash: envelope.aad.recordId,
    });
  }
  const original = parseRepositoryEnvelopeBytes(
    await readFile(path.join(root, cases[0]!.encryptedFile)),
  );
  if (!original || original.mode !== "aes-256-gcm")
    throw new Error("TS produced invalid encrypted envelope");
  const expectation = {
    profileId: FIXTURE_PROFILE_ID,
    recordType: records[0]!.recordType,
    recordId: records[0]!.recordId,
    objectRevision: records[0]!.objectRevision,
    keyVersion: 1,
  };
  const negatives = [];
  for (const [label, changed] of [
    ["wrong-profile", { ...expectation, profileId: "other-profile" }],
    ["wrong-type", { ...expectation, recordType: "thumbnail" }],
    ["wrong-id", { ...expectation, recordId: "other-id" }],
    ["wrong-revision", { ...expectation, objectRevision: "other-generation" }],
    ["wrong-version", { ...expectation, keyVersion: 2 }],
  ] as const) {
    negatives.push({
      label,
      file: cases[0]!.encryptedFile,
      expectation: changed,
      error: await failure(() =>
        encrypted.decode(encodeRepositoryEnvelope(original), changed),
      ),
    });
  }
  const mutations: Array<
    [string, (value: EncryptedRepositoryEnvelope) => unknown]
  > = [
    ["nonce-short", (value) => ({ ...value, nonce: "AA" })],
    ["nonce-invalid", (value) => ({ ...value, nonce: "!" })],
    [
      "tag-tampered",
      (value) => {
        const bytes = Buffer.from(value.ciphertext, "base64url");
        bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
        return { ...value, ciphertext: bytes.toString("base64url") };
      },
    ],
    ["ciphertext-short", (value) => ({ ...value, ciphertext: "AA" })],
    [
      "aad-tampered",
      (value) => ({
        ...value,
        aad: { ...value.aad, objectRevision: "changed" },
      }),
    ],
    [
      "profile-mismatch",
      (value) => ({
        ...value,
        aad: { ...value.aad, profileId: "other-profile" },
      }),
    ],
    [
      "version-mismatch",
      (value) => ({
        ...value,
        keyVersion: 2,
        aad: { ...value.aad, keyVersion: 2 },
      }),
    ],
    ["missing-aad", (value) => ({ ...value, aad: undefined })],
    [
      "missing-body-plain",
      (value) => ({
        ...value,
        mode: "none",
        authentication: {
          profileId: FIXTURE_PROFILE_ID,
          recordType: "clip",
          recordId: "id",
          objectRevision: "g",
        },
      }),
    ],
  ];
  for (const [label, mutate] of mutations) {
    const value = mutate(structuredClone(original));
    const bytes = new TextEncoder().encode(`${JSON.stringify(value)}\n`);
    const file = `negative-${label}.envelope`;
    await put(root, file, bytes);
    negatives.push({
      label,
      file,
      expectation: {},
      error: await failure(() => encrypted.decode(bytes)),
    });
  }
  for (const [label, key, inner] of [
    ["wrong-key", new Uint8Array(32).fill(0xff), records[0]!],
    [
      "inner-id",
      new Uint8Array(32).fill(1),
      { ...records[0]!, recordId: "wrong-original" },
    ],
    [
      "inner-type",
      new Uint8Array(32).fill(1),
      { ...records[0]!, recordType: "thumbnail" },
    ],
    [
      "inner-revision",
      new Uint8Array(32).fill(1),
      { ...records[0]!, objectRevision: "wrong-generation" },
    ],
  ] as const) {
    const value = structuredClone(original);
    value.ciphertext = encodeBase64Url(
      await encryptAesGcm(
        key,
        Buffer.from(value.nonce, "base64url"),
        new TextEncoder().encode(JSON.stringify(inner)),
        serializeRepositoryAad(value.aad),
      ),
    );
    const bytes = encodeRepositoryEnvelope(value);
    const file = `negative-${label}.envelope`;
    await put(root, file, bytes);
    negatives.push({
      label,
      file,
      expectation: {},
      error: await failure(() => encrypted.decode(bytes)),
    });
  }
  const clipIdCases = [];
  const clipKey = await deriveClipIdKey(new Uint8Array(32).fill(1));
  for (const [type, content] of [
    ["text", "  Caffè\r\n☕  "],
    ["code", "\tconst a = 1;\r\n"],
    ["link", " https://example.test/a "],
    ["image", "data:image/png;base64,AA=="],
    ["file", " A\r\nB "],
    ["text", "\ud800\uFDD0🍃"],
  ] as const) {
    clipIdCases.push({
      type,
      content,
      plain: await clipIdFor(PLAIN_CLIP_ID_KEY, type, content),
      encrypted: await clipIdFor(clipKey, type, content),
    });
  }
  const syncCases = [];
  for (const kind of [
    "clip-upsert",
    "clip-delete",
    "clip-replace",
    "pin-set",
    "language-set",
    "ocr-set",
    "snippet-set",
    "slot-assign",
    "slot-remove",
    "shared-setting-set",
  ] as const) {
    const body = { content: "sync-☕", nullable: null, omitted: undefined };
    const targetId = `target-${kind}`;
    const encryptedBody = await encrypted.encryptSyncBody({
      kind,
      targetId,
      body,
    });
    const operation: SyncOperation = {
      schemaVersion: 1,
      operationId: `op-${kind}`,
      actorId: "actor-fixture",
      clock: {
        wallTime: 1700000000000.5,
        counter: 0,
        actorId: "actor-fixture",
      },
      kind,
      targetId,
      encryptedBody,
    };
    syncCases.push({
      operation,
      body,
      aadBytes: encodeBase64Url(
        new TextEncoder().encode(JSON.stringify(encryptedBody.aad)),
      ),
    });
  }
  const base64Cases = [
    "AA",
    "AA=",
    "AA==",
    "AB",
    "A_",
    "AAAA==",
    "A",
    "AA===",
    "A=A",
    "+A",
    "AA\n",
    "",
  ].map((value) => ({
    value,
    decoded: decodeBase64Url(value)
      ? Array.from(decodeBase64Url(value)!)
      : null,
  }));
  const policyCases = [
    "",
    " \t\ufeff",
    "short",
    "12345678",
    "🧪".repeat(8),
    "x".repeat(1024),
    "x".repeat(1025),
    "\ud800".repeat(8),
  ].map((value) => ({ value, issue: passphraseIssue(value) }));
  const recoveryCases = [
    " abcd-ef ghij ",
    "aß-bc-de",
    FIXTURE_RECOVERY_KEY.toLowerCase().replaceAll("-", " "),
    "",
    "a\u0085b",
    "a\uFDD0\ud800b",
  ].map((value) => ({ value, normalized: normalizeRecoveryKey(value) }));
  // Exercise the real SafeStorage adapter with the documented portable v10 outer layer.
  const osKey = Buffer.alloc(32, 0x42);
  const safeNonce = Buffer.alloc(12, 0x19);
  const safeStorage = new SafeStorageWindowsKeyStore({
    isEncryptionAvailable: () => true,
    encryptString(text) {
      const cipher = createCipheriv("aes-256-gcm", osKey, safeNonce);
      return Buffer.concat([
        Buffer.from("v10"),
        safeNonce,
        cipher.update(text, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
    },
    decryptString(bytes) {
      const cipher = createDecipheriv(
        "aes-256-gcm",
        osKey,
        bytes.subarray(3, 15),
      );
      cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([
        cipher.update(bytes.subarray(15, -16)),
        cipher.final(),
      ]).toString("utf8");
    },
  });
  const safePurpose =
    "clipboard-manager/profile/fixture/key/windows-dpapi/slot";
  const safeValue = new Uint8Array(32).fill(0x77);
  await put(
    root,
    "safe-storage.v10",
    await safeStorage.protect(safeValue, safePurpose),
  );
  await put(
    root,
    "safe-storage-local-state.json",
    json({
      os_crypt: {
        encrypted_key: Buffer.concat([
          Buffer.from("DPAPI"),
          Buffer.from("synthetic-protected-os-key"),
        ]).toString("base64"),
      },
    }),
  );
  await put(
    root,
    "fixtures.json",
    json({
      profileId: FIXTURE_PROFILE_ID,
      metadata: encrypted.metadata,
      passphrase: FIXTURE_PASSPHRASE,
      recoveryKey: FIXTURE_RECOVERY_KEY,
      masterKey: encodeBase64Url(new Uint8Array(32).fill(1)),
      mailboxKey: encodeBase64Url(new Uint8Array(32).fill(2)),
      fixtureWrappingKey: encodeBase64Url(new Uint8Array(32).fill(0x63)),
      cases,
      negatives,
      clipIdCases,
      syncCases,
      base64Cases,
      policyCases,
      recoveryCases,
      safeStorage: {
        key: encodeBase64Url(osKey),
        nonce: encodeBase64Url(safeNonce),
        purpose: safePurpose,
        value: encodeBase64Url(safeValue),
      },
    }),
  );
  // Historical input metadata deliberately uses a persisted non-default KDF.
  // Expected acceptance and envelope bytes still come from the public TS service.
  const legacy = encrypted.metadata;
  if (!legacy) throw new Error("Missing TS profile metadata");
  legacy.kdf.iterations = 17;
  legacy.wrappingSlots = legacy.wrappingSlots.filter(
    (slot) => slot.kind !== "recovery",
  );
  const legacySlot = legacy.wrappingSlots.find(
    (slot) => slot.kind === "passphrase",
  );
  if (!legacySlot) throw new Error("Missing passphrase slot");
  const legacyNonce = Buffer.alloc(12, 0x2a);
  const legacyKey = pbkdf2Sync(
    FIXTURE_PASSPHRASE,
    Buffer.from(legacy.kdf.salt, "base64url"),
    legacy.kdf.iterations,
    32,
    "sha256",
  );
  try {
    const cipher = createCipheriv("aes-256-gcm", legacyKey, legacyNonce);
    cipher.setAAD(
      Buffer.from(
        `clipboard-manager/profile/${legacy.profileId}/key/passphrase/${legacySlot.id}`,
        "utf8",
      ),
    );
    legacySlot.wrappedKey = Buffer.concat([
      legacyNonce,
      cipher.update(new Uint8Array(32).fill(1)),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64url");
  } finally {
    legacyKey.fill(0);
  }
  const legacyProfile = new ProfileCryptoService({
    metadata: legacy,
    keyStore: fixtureKeyStore(),
    randomBytes: deterministicProfileEntropy(0x31),
  });
  if (!(await legacyProfile.unlockWithPassphrase(FIXTURE_PASSPHRASE)).success)
    throw new Error("TS rejected historical KDF input");
  await put(root, "legacy-kdf-metadata.json", json(legacyProfile.metadata));
  await put(
    root,
    "legacy-kdf.envelope",
    await legacyProfile.encode(records[0]!),
  );
  const rawRecovery = new ProfileCryptoService({
    keyStore: fixtureKeyStore(),
    randomBytes: deterministicProfileEntropy(50),
  });
  await rawRecovery.createEncryptedProfile({
    profileId: FIXTURE_PROFILE_ID,
    passphrase: FIXTURE_PASSPHRASE,
    recoveryKey: "recovery-key",
  });
  rawRecovery.lock();
  if (!(await rawRecovery.unlockWithRecoveryKey("recovery-key")).success)
    throw new Error("TS raw recovery fallback failed");
  await put(root, "raw-recovery-metadata.json", json(rawRecovery.metadata));
  await put(
    root,
    "raw-recovery.envelope",
    await rawRecovery.encode(records[0]!),
  );
  await generateNumericEnvelopeVectors(outputRoot);
  await generateSealedMailbox(outputRoot, options);
}

/** Preserve the intentionally different JS-number predicates at each boundary. */
export async function generateNumericEnvelopeVectors(
  outputRoot: string,
): Promise<void> {
  const root = path.join(outputRoot, "envelopes");
  const original = await createProfile();
  const base = original.metadata;
  if (!base) throw new Error("Missing numeric fixture metadata");
  const record: SensitiveRecord = {
    recordType: "clip",
    recordId: "numeric-🍃",
    objectRevision: "generation-1",
    body: { content: "JS-number boundaries", nullable: null },
  };
  const repositoryCases = [];
  const syncCases = [];
  for (const [label, keyVersion] of [
    ["above-u32", 2 ** 32],
    ["max-safe", Number.MAX_SAFE_INTEGER],
    ["unsafe", 2 ** 53],
    ["huge-integer", 1e100],
  ] as const) {
    const metadata = { ...structuredClone(base), keyVersion };
    const profile = new ProfileCryptoService({
      metadata,
      keyStore: fixtureKeyStore(),
      randomBytes: deterministicProfileEntropy(0x71),
    });
    if (!(await profile.unlockWithWindows()).success)
      throw new Error("Numeric fixture Windows unlock failed");
    const encoded = await profile.encode(record);
    const envelope = JSON.parse(
      new TextDecoder().decode(encoded),
    ) as EncryptedRepositoryEnvelope;
    const file = `numeric-${label}.envelope`;
    await put(root, file, encoded);
    const accepted = parseRepositoryEnvelopeBytes(encoded) !== null;
    const decodeError = accepted
      ? (await profile.decode(encoded), null)
      : await failure(() => profile.decode(encoded));
    repositoryCases.push({
      label,
      metadata,
      record,
      file,
      aadBytes: encodeBase64Url(serializeRepositoryAad(envelope.aad)),
      accepted,
      decodeError,
    });
    const encryptedBody = await profile.encryptSyncBody({
      kind: "clip-upsert",
      targetId: record.recordId,
      body: record.body,
    });
    const operation: SyncOperation = {
      schemaVersion: 1,
      operationId: `numeric-${label}`,
      actorId: "actor-numeric",
      clock: {
        wallTime: 1700000000000.5,
        counter: 0,
        actorId: "actor-numeric",
      },
      kind: "clip-upsert",
      targetId: record.recordId,
      encryptedBody,
    };
    await profile.decryptSyncBody(operation);
    syncCases.push({
      label: `key-version-${label}`,
      metadata,
      operation,
      body: record.body,
      aadBytes: encodeBase64Url(
        new TextEncoder().encode(JSON.stringify(encryptedBody.aad)),
      ),
      accepted: parseSyncOperation(operation) !== null,
      decryptError: null,
    });
  }
  const encryptedBody = await original.encryptSyncBody({
    kind: "clip-upsert",
    targetId: record.recordId,
    body: record.body,
  });
  const operation: SyncOperation = {
    schemaVersion: 1,
    operationId: "numeric-schema",
    actorId: "actor-numeric",
    clock: { wallTime: 1700000000000.5, counter: 0, actorId: "actor-numeric" },
    kind: "clip-upsert",
    targetId: record.recordId,
    encryptedBody,
  };
  for (const [label, schemaVersion] of [
    ["above-u32", 2 ** 32],
    ["unsafe", 2 ** 53],
    ["zero", 0],
    ["negative", -1],
    ["fraction", 0.5],
  ] as const) {
    const changed = structuredClone(operation);
    if (changed.encryptedBody.mode !== "aes-256-gcm")
      throw new Error("Numeric fixture is not encrypted");
    const aad = { ...changed.encryptedBody.aad, schemaVersion };
    // Authenticate even invalid schema values: rejection must be the schema binding,
    // not an accidentally invalid GCM tag after merely mutating the AAD.
    changed.encryptedBody.aad = aad;
    changed.encryptedBody.ciphertext = encodeBase64Url(
      await encryptAesGcm(
        new Uint8Array(32).fill(1),
        Buffer.from(changed.encryptedBody.nonce, "base64url"),
        new TextEncoder().encode(JSON.stringify(record.body)),
        new TextEncoder().encode(JSON.stringify(aad)),
      ),
    );
    syncCases.push({
      label: `schema-version-${label}`,
      metadata: base,
      operation: changed,
      body: record.body,
      aadBytes: encodeBase64Url(new TextEncoder().encode(JSON.stringify(aad))),
      accepted: parseSyncOperation(changed) !== null,
      decryptError: await failure(() => original.decryptSyncBody(changed)),
    });
  }
  const metadataCases = [];
  for (const field of ["keyVersion", "iterations"] as const) {
    for (const [label, number] of [
      ["zero", 0],
      ["negative", -1],
      ["fraction", 0.5],
      ["above-u32", 2 ** 32],
      ["unsafe", 2 ** 53],
      ["huge-integer", 1e100],
    ] as const) {
      const metadata: CryptoProfileMetadata = structuredClone(base);
      if (field === "keyVersion") metadata.keyVersion = number;
      else metadata.kdf.iterations = number;
      const manifest = {
        schemaVersion: 1,
        profileId: metadata.profileId,
        committedGeneration: "generation-1",
        revisionVector: {},
        cipherSuite: "aes-256-gcm",
        kdf: metadata.kdf,
        keyVersion: metadata.keyVersion,
        wrappingSlots: metadata.wrappingSlots,
        mailboxKey: metadata.mailboxKey,
      };
      metadataCases.push({
        label: `${field}-${label}`,
        metadata,
        accepted: loadCryptoProfileMetadataFromManifest(manifest) !== null,
      });
    }
  }
  const kdfCases = [];
  // Never execute the huge-but-valid KDF boundary itself. These values fail either
  // the TS safe-integer check or Node's signed-31-bit PBKDF2 argument check first.
  for (const [label, iterations] of [
    ["above-node-max", 2 ** 31],
    ["above-u32", 2 ** 32],
    ["max-safe", Number.MAX_SAFE_INTEGER],
    ["unsafe", 2 ** 53],
    ["huge-integer", 1e100],
  ] as const) {
    const metadata = structuredClone(base);
    metadata.kdf.iterations = iterations;
    const profile = new ProfileCryptoService({
      metadata,
      keyStore: fixtureKeyStore(),
      randomBytes: deterministicProfileEntropy(),
    });
    kdfCases.push({
      label,
      metadata,
      passphraseResult: await profile.unlockWithPassphrase(FIXTURE_PASSPHRASE),
      recoveryResult: await profile.unlockWithRecoveryKey(FIXTURE_RECOVERY_KEY),
    });
  }
  await put(
    root,
    "numeric-contracts.json",
    json({ repositoryCases, syncCases, metadataCases, kdfCases }),
  );
}

interface FrozenMailbox {
  profileId: string;
  mailboxKey: string;
  recipientPrivateKey: string;
  recipientPublicKey: string;
  plaintext: string;
  sealed: string;
  sealedName: string;
  plainName: string;
  actorId: string;
  operationId: string;
}
function parseFrozenMailbox(value: unknown): FrozenMailbox {
  if (!value || typeof value !== "object")
    throw new Error("Invalid frozen mailbox");
  function field(name: string): string {
    if (!value || typeof value !== "object" || !(name in value))
      throw new Error(`Missing mailbox ${name}`);
    const result: unknown = Reflect.get(value, name);
    if (typeof result !== "string") throw new Error(`Invalid mailbox ${name}`);
    return result;
  }
  return {
    profileId: field("profileId"),
    mailboxKey: field("mailboxKey"),
    recipientPrivateKey: field("recipientPrivateKey"),
    recipientPublicKey: field("recipientPublicKey"),
    plaintext: field("plaintext"),
    sealed: field("sealed"),
    sealedName: field("sealedName"),
    plainName: field("plainName"),
    actorId: field("actorId"),
    operationId: field("operationId"),
  };
}
/** Ordinary checks validate and copy genuine frozen random X25519 output. */
export async function generateSealedMailbox(
  outputRoot: string,
  options: { check?: boolean } = {},
): Promise<void> {
  const root = path.join(outputRoot, "sealed-mailbox");
  const source = fileURLToPath(
    new URL(
      "../../src-tauri/fixtures/sealed-mailbox/frozen.json",
      import.meta.url,
    ),
  );
  let frozen: FrozenMailbox | undefined;
  try {
    frozen = parseFrozenMailbox(JSON.parse(await readFile(source, "utf8")));
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error && error.code === "ENOENT") ||
      options.check
    )
      throw error;
  }
  const keys = deriveMailboxSealingKeys(new Uint8Array(32).fill(2));
  const temp = await mkdtemp(path.join(tmpdir(), "rust-mailbox-fixture-"));
  try {
    const operation: SyncOperation = {
      schemaVersion: 1,
      operationId: "operation-☕",
      actorId: "Actor-🍃",
      clock: { wallTime: 1700000000000.5, counter: 1, actorId: "Actor-🍃" },
      kind: "clip-delete",
      targetId: "clip-1",
      encryptedBody: { mode: "none", body: null },
    };
    const plainRoot = path.join(temp, "plain");
    const encryptedRoot = path.join(temp, "encrypted");
    const writer = createMailboxWriter({
      profileRoot: encryptedRoot,
      profileId: FIXTURE_PROFILE_ID,
      mode: "encrypted",
      publicKey: keys.publicKey,
      quotaBytes: 512 * 1024 * 1024,
    });
    const plainWriter = createMailboxWriter({
      profileRoot: plainRoot,
      profileId: FIXTURE_PROFILE_ID,
      mode: "plain",
      quotaBytes: 512 * 1024 * 1024,
    });
    await writer.write([operation]);
    await plainWriter.write([operation]);
    const sealedRecords = await listIncomingRecords(encryptedRoot);
    const plainRecords = await listIncomingRecords(plainRoot);
    const record = sealedRecords[0];
    const plainRecord = plainRecords[0];
    if (!record || !plainRecord)
      throw new Error("Mailbox writer produced no files");
    const sealed = await readFile(record.file);
    const plaintext = await readFile(plainRecord.file);
    await writer.write([operation]);
    const resent = await readFile(record.file);
    if (
      !sealed.equals(resent) ||
      (await listIncomingRecords(encryptedRoot)).length !== 1
    )
      throw new Error("Resend changed persisted mailbox bytes");
    let quotaError = false;
    try {
      await createMailboxWriter({
        profileRoot: path.join(temp, "quota"),
        profileId: FIXTURE_PROFILE_ID,
        mode: "plain",
        quotaBytes: 1,
      }).write([operation]);
    } catch (error) {
      if (!(error instanceof MailboxFullError)) throw error;
      quotaError = true;
    }
    if (!quotaError) throw new Error("Mailbox quota not enforced");
    frozen ??= {
      profileId: FIXTURE_PROFILE_ID,
      mailboxKey: encodeBase64Url(new Uint8Array(32).fill(2)),
      recipientPrivateKey: encodeBase64Url(keys.privateKey),
      recipientPublicKey: encodeBase64Url(keys.publicKey),
      plaintext: encodeBase64Url(plaintext),
      sealed: encodeBase64Url(sealed),
      sealedName: record.name,
      plainName: plainRecord.name,
      actorId: operation.actorId,
      operationId: operation.operationId,
    };
    const opened = openMailboxRecord({
      profileId: frozen.profileId,
      keys,
      bytes: Buffer.from(frozen.sealed, "base64url"),
    });
    if (
      Buffer.from(opened).toString("base64url") !== frozen.plaintext ||
      Buffer.from(keys.publicKey).toString("base64url") !==
        frozen.recipientPublicKey ||
      frozen.sealedName !== record.name ||
      frozen.plainName !== plainRecord.name
    )
      throw new Error("Frozen mailbox vector is invalid");
    await put(root, "frozen.json", json(frozen));
    await put(
      root,
      "operation.sealed",
      Buffer.from(frozen.sealed, "base64url"),
    );
    await put(
      root,
      "operation.plain.json",
      Buffer.from(frozen.plaintext, "base64url"),
    );
    await put(
      root,
      "behavior.json",
      json({ resendPreservesBytes: true, quotaError: "MAILBOX_FULL" }),
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  const profile = await createProfile();
  profile.lock();
  await put(
    root,
    "locked-operation.envelope",
    await profile.encodeMailbox("mailbox-operation", "actor/op", {
      content: "locked synthetic mailbox",
      nullable: null,
    }),
  );
  await put(
    root,
    "locked-ack.envelope",
    await profile.encodeMailbox("mailbox-ack", "ack-id", {
      actor: { wallTime: 1700000000000.5, counter: 1 },
    }),
  );
  await put(root, "metadata.json", json(profile.metadata));
}

/** Same-user Windows CI only. DPAPI data is generated per run, never committed. */
export async function runWindowsSafeStorageInterop(
  outputRoot: string,
): Promise<void> {
  if (process.platform !== "win32")
    throw new Error("Windows SafeStorage interop requires Windows");
  const require = createRequire(import.meta.url);
  const electron: unknown = require("electron");
  if (typeof electron !== "string")
    throw new Error("Electron binary is unavailable");
  const root = path.resolve(outputRoot);
  const userData = path.join(root, "electron-user-data");
  const blob = path.join(root, "electron-key.v10");
  const purpose =
    "clipboard-manager/profile/windows-ci/key/windows-dpapi/synthetic-slot";
  const value = new Uint8Array(32).fill(0x77);
  let plaintext = "";
  const adapter = new SafeStorageWindowsKeyStore({
    isEncryptionAvailable: () => true,
    encryptString(text) {
      plaintext = text;
      return Buffer.from(text, "utf8");
    },
    decryptString(bytes) {
      return bytes.toString("utf8");
    },
  });
  await adapter.protect(value, purpose);
  await mkdir(userData, { recursive: true });
  const temp = await mkdtemp(path.join(tmpdir(), "rust-safestorage-electron-"));
  const helper = path.join(temp, "same-user.cjs");
  const source = `
const { app, safeStorage } = require("electron");
const fs = require("node:fs");
app.setPath("userData", process.env.DESKTOP_SAFESTORAGE_USER_DATA);
app.whenReady().then(() => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("SafeStorage unavailable");
  const file = process.env.DESKTOP_SAFESTORAGE_BLOB;
  const expected = process.env.DESKTOP_SAFESTORAGE_PLAINTEXT;
  if (process.env.DESKTOP_SAFESTORAGE_MODE === "write") {
    fs.writeFileSync(file, safeStorage.encryptString(expected));
  } else {
    const opened = safeStorage.decryptString(fs.readFileSync(file.replace(/\\.v10$/, ".rust-v10")));
    if (opened !== expected) throw new Error("Electron could not read Rust v10 output");
  }
  app.quit();
}).catch(error => { console.error(error.message); app.exit(1); });
`;
  await writeFile(helper, source);
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    DESKTOP_SAFESTORAGE_USER_DATA: userData,
    DESKTOP_SAFESTORAGE_BLOB: blob,
    DESKTOP_SAFESTORAGE_PURPOSE: purpose,
    DESKTOP_SAFESTORAGE_PLAINTEXT: plaintext,
  };
  delete environment.ELECTRON_RUN_AS_NODE;
  const run = promisify(execFile);
  try {
    await run(electron, [helper], {
      env: { ...environment, DESKTOP_SAFESTORAGE_MODE: "write" },
    });
    const localState = path.join(userData, "Local State");
    await run(
      "cargo",
      [
        "test",
        "-p",
        "desktop-crypto",
        "--test",
        "mailbox_and_safestorage",
        "--",
        "--ignored",
      ],
      {
        cwd: fileURLToPath(new URL("../../src-tauri", import.meta.url)),
        env: { ...environment, DESKTOP_SAFESTORAGE_LOCAL_STATE: localState },
      },
    );
    await run(electron, [helper], {
      env: { ...environment, DESKTOP_SAFESTORAGE_MODE: "read" },
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
