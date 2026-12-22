import { createRequire, syncBuiltinESMExports } from "node:module";
import type * as NodeCrypto from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  FileDesktopHistoryRepository,
  loadCryptoProfileMetadataFromManifest,
} from "../../src-electron/repository/desktop-history-repository";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import { writeAtomicJson } from "../../src-electron/repository/atomic-file";
import {
  createFileLayout,
  safeSegment,
} from "../../src-electron/repository/file-layout";
import { recoverEncryptionMigration } from "../../src-electron/repository/encryption-migration";
import {
  createMailboxWriter,
  listIncomingRecords,
} from "../../src-electron/sync/mailbox";
import type {
  DesktopHistoryRepositoryOptions,
  RepositoryFailPoint,
} from "../../src-electron/repository/types";
import type { ClipboardItem } from "../../src/shared/types";
import type { SyncOperation } from "../../src/shared/sync-contracts";
import type { HistoryQuery } from "../../src/shared/history-query";
import { normalizeHistoryQuery } from "../../src/shared/history-query";
import { clipIdFor, PLAIN_CLIP_ID_KEY } from "../../src/shared/clip-identity";
import {
  fixtureKeyStore,
  deterministicProfileEntropy,
  FIXTURE_PROFILE_ID,
  FIXTURE_PASSPHRASE,
  FIXTURE_RECOVERY_KEY,
} from "./envelope";

export const PROFILE_NOW = 1_700_000_000_000;
export const PROFILE_ACTOR = "desktop-Actor-🍃";
export const IMAGE_PAYLOAD =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=";
export const IMAGE_THUMBNAIL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
export const fixtureThumbnailGenerator = {
  maxWidth: 240,
  maxHeight: 160,
  maxBytes: 128 * 1024,
  async generate(payload: { id: string }, mediaRevision: number) {
    return {
      id: payload.id,
      dataUrl: IMAGE_THUMBNAIL,
      width: 1,
      height: 1,
      format: "image/png" as const,
      byteLength: Buffer.byteLength(IMAGE_THUMBNAIL),
      mediaRevision,
    };
  },
};
export function fixtureIds(prefix = "operation"): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}
export function fixtureRepositoryOptions(
  root: string,
  cryptoProfile?: ProfileCryptoService,
): DesktopHistoryRepositoryOptions {
  return {
    root,
    actorId: PROFILE_ACTOR,
    profileId: FIXTURE_PROFILE_ID,
    cryptoProfile,
    now: () => PROFILE_NOW,
    createId: fixtureIds(),
    thumbnailGenerator: fixtureThumbnailGenerator,
  };
}
export async function putFixture(
  root: string,
  name: string,
  value: unknown,
): Promise<void> {
  const file = path.join(root, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}
export async function fixtureFiles(
  root: string,
  prefix = "",
): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(path.join(root, prefix), {
    withFileTypes: true,
  })) {
    const name = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) result.push(...(await fixtureFiles(root, name)));
    else if (entry.isFile()) result.push(name);
    else throw new Error(`Unsupported fixture entry: ${name}`);
  }
  return result.sort();
}
/** Scope deterministic UUIDs/entropy/time to this fixture process, never production. */
export async function withFixtureProcess<T>(
  work: () => Promise<T>,
): Promise<T> {
  const require = createRequire(import.meta.url);
  const crypto: typeof NodeCrypto = require("node:crypto");
  const oldUuid = crypto.randomUUID;
  const oldRandom = crypto.randomBytes;
  const oldNow = Date.now;
  let id = 0;
  let entropy = 31;
  Reflect.set(
    crypto,
    "randomUUID",
    () => `00000000-0000-4000-8000-${(++id).toString(16).padStart(12, "0")}`,
  );
  Reflect.set(crypto, "randomBytes", (length: number) =>
    Buffer.alloc(length, entropy++ % 255),
  );
  Date.now = () => PROFILE_NOW;
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    Reflect.set(crypto, "randomUUID", oldUuid);
    Reflect.set(crypto, "randomBytes", oldRandom);
    Date.now = oldNow;
    syncBuiltinESMExports();
  }
}
/** The exported real runtime parser is loaded with the same Electron import seam as its unit suite. */
export function historyExportParser(): (
  json: string,
) => Array<Omit<ClipboardItem, "id"> | null> | null {
  const require = createRequire(import.meta.url);
  const module: {
    _load(request: string, ...args: unknown[]): unknown;
  } = require("node:module");
  const original = module._load;
  module._load = function (request: string, ...args: unknown[]) {
    if (request === "electron")
      return { ipcMain: { handle() {}, removeHandler() {} } };
    return original.call(this, request, ...args);
  };
  try {
    const runtime: {
      parseHistoryExport: (
        json: string,
      ) => Array<Omit<ClipboardItem, "id"> | null> | null;
    } = require("../../src-electron/runtime/app-runtime.ts");
    return runtime.parseHistoryExport;
  } finally {
    module._load = original;
  }
}
export function profileItems(): ClipboardItem[] {
  return [
    {
      id: "Text/🍃\ud800",
      timestamp: PROFILE_NOW - 10,
      type: "text",
      content: "Caffè \uFDD0 \udfff — fullwidth Ｎｅｅｄｌｅ and Straße",
      isPinned: false,
      source: "desktop",
      sourceContext: { domain: "example.com", pageTitle: "Ricerche 🍃" },
    },
    {
      id: "image-1",
      timestamp: PROFILE_NOW - 20,
      type: "image",
      content: IMAGE_PAYLOAD,
      isPinned: false,
      source: "extension",
      ocrText: "Fattura 42 — OCR needle",
    },
    {
      id: "link-1",
      timestamp: PROFILE_NOW - 30,
      type: "link",
      content: "https://example.com/article",
      isPinned: false,
      source: "extension",
      sourceContext: { domain: "example.com", pageTitle: "Article metadata" },
    },
    {
      id: "code-1",
      timestamp: PROFILE_NOW - 40,
      type: "code",
      content: "const needle = 'JavaScript';\nconsole.log(needle);",
      language: "javascript",
      isPinned: false,
      source: "desktop",
      sourceApp: {
        name: "Éditeur",
        executable: "C:\\Apps\\Editor.EXE",
        windowTitle: "Rust Port",
      },
    },
    {
      id: "file-1",
      timestamp: PROFILE_NOW - 50,
      type: "file",
      content: "C:/Docs/a.txt\nC:/Docs/b.png",
      isPinned: false,
      source: "desktop",
      files: [
        {
          path: "C:/Docs/a.txt",
          name: "a.txt",
          size: 3,
          extension: ".TXT",
          modifiedAt: PROFILE_NOW - 100,
          preview: { kind: "text", text: "file metadata needle" },
        },
        {
          path: "C:/Docs/b.png",
          name: "b.png",
          size: 68,
          extension: "PNG",
          preview: { kind: "image" },
        },
      ],
      sourceApp: { name: "Explorer", executable: "C:\\Windows\\explorer.exe" },
    },
  ];
}
export async function seedProfile(
  repository: FileDesktopHistoryRepository,
  crypto?: ProfileCryptoService,
): Promise<void> {
  await repository.open();
  await repository.transact(
    profileItems().map((item) => ({ type: "add", item })),
  );
  await repository.transact([
    { type: "assign-slot", slot: 3, itemId: "code-1", replace: false },
    { type: "set-snippet-tag", id: "code-1", tag: "firma" },
    { type: "set-language", id: "code-1", language: "typescript" },
  ]);
  if (
    !(await repository.saveLinkPreview("link-1", {
      url: "https://example.com/article",
      title: "Saved TS title",
      siteName: "Example",
      image: IMAGE_THUMBNAIL,
    }))
  )
    throw new Error("Real TS preview save failed");
  const deletion = await repository.transact([
    { type: "delete", ids: [profileItems()[0]!.id] },
  ]);
  if (!deletion.mutation.undoToken)
    throw new Error("Real TS delete produced no Undo token");
  await repository.transact([
    { type: "restore", undoToken: deletion.mutation.undoToken },
  ]);
  const edit = await repository.transact([
    {
      type: "replace-content",
      id: "code-1",
      content: 'fn needle() { println!("Rust"); }',
    },
  ]);
  if (!edit.mutation.undoToken)
    throw new Error("Real TS edit produced no Undo token");
  await repository.transact([
    { type: "restore", undoToken: edit.mutation.undoToken },
  ]);
  await repository.transact([
    {
      type: "add",
      item: {
        id: "exclusive",
        timestamp: PROFILE_NOW,
        type: "text",
        content: "private category needle",
        isPinned: false,
        source: "extension",
        customCategory: "Work",
        exclusiveCategory: "Work",
      },
    },
    {
      type: "add",
      item: {
        id: "color",
        timestamp: PROFILE_NOW,
        type: "text",
        content: "#a1B2c3",
        isPinned: false,
        source: "desktop",
      },
    },
  ]);
  let operation: SyncOperation = {
    schemaVersion: 1,
    operationId: "browser-settings",
    actorId: "browser-☕",
    clock: { wallTime: PROFILE_NOW + 1.5, counter: 0, actorId: "browser-☕" },
    kind: "shared-setting-set",
    targetId: "shared-settings",
    encryptedBody: {
      mode: "none",
      body: { themeName: "nord", linkPreviews: true },
    },
  };
  if (crypto?.mode === "encrypted")
    operation = {
      ...operation,
      encryptedBody: await crypto.encryptSyncBody({
        kind: operation.kind,
        targetId: operation.targetId,
        body: { themeName: "nord", linkPreviews: true },
      }),
    };
  await repository.applyOperations([operation]);
}
export const PROFILE_QUERIES: HistoryQuery[] = [
  normalizeHistoryQuery({
    clientId: "fixture",
    token: 3.9,
    query: "needle",
    limit: 2,
  }),
  normalizeHistoryQuery({
    clientId: "fixture",
    token: 4,
    query: "Ｎｅｅｄｌｅ",
    limit: 30,
  }),
  normalizeHistoryQuery({
    clientId: "fixture",
    token: 5,
    query: "needel",
    limit: 30,
  }),
  normalizeHistoryQuery({
    clientId: "fixture",
    token: 6,
    query: "",
    offset: 4,
    expectedRevision: -1,
    limit: 2,
  }),
  normalizeHistoryQuery({
    clientId: "fixture",
    token: 7,
    query: "",
    category: "Work",
    limit: 30,
  }),
  normalizeHistoryQuery({
    clientId: "fixture",
    token: 8,
    query: "",
    filters: {
      date: "all",
      pin: "all",
      source: "all",
      language: "",
      app: "c:/apps/editor.exe",
      format: "",
    },
  }),
];
export async function describeProfile(
  repository: FileDesktopHistoryRepository,
): Promise<unknown> {
  const snapshot = await repository.open();
  const catalog = await repository.getCatalogSnapshot();
  const payloads = [];
  const thumbnails = [];
  const previews = [];
  for (const entry of catalog.entries) {
    payloads.push(await repository.getPayload(entry.id));
    const thumbnail = await repository.getThumbnail(entry.id);
    if (thumbnail) thumbnails.push(thumbnail);
    const preview = await repository.getLinkPreview(entry.id);
    if (preview) previews.push({ id: entry.id, preview });
  }
  const pages = [];
  for (const query of PROFILE_QUERIES)
    pages.push({ query, page: await repository.query(query) });
  return {
    snapshot,
    catalog,
    settings: await repository.getSharedSettings(),
    slots: await repository.getQuickSlots(),
    payloads,
    thumbnails,
    previews,
    operations: await repository.exportOperations({}),
    pages,
  };
}
async function createEncrypted(): Promise<ProfileCryptoService> {
  const crypto = new ProfileCryptoService({
    keyStore: fixtureKeyStore(),
    randomBytes: deterministicProfileEntropy(),
  });
  await crypto.createEncryptedProfile({
    profileId: FIXTURE_PROFILE_ID,
    passphrase: FIXTURE_PASSPHRASE,
    recoveryKey: FIXTURE_RECOVERY_KEY,
  });
  return crypto;
}
async function openFixture(
  root: string,
  failPoint?: RepositoryFailPoint,
): Promise<FileDesktopHistoryRepository> {
  await recoverEncryptionMigration(root);
  const metadata = loadCryptoProfileMetadataFromManifest(
    JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8")),
  );
  if (!metadata) throw new Error("Real TS rejected fixture metadata");
  const crypto =
    metadata.mode === "plain"
      ? ProfileCryptoService.createPlain(metadata.profileId)
      : new ProfileCryptoService({
          metadata,
          keyStore: fixtureKeyStore(),
          randomBytes: deterministicProfileEntropy(170),
        });
  if (metadata.mode === "encrypted") {
    const outcome = await crypto.unlockWithPassphrase(FIXTURE_PASSPHRASE);
    if (!outcome.success)
      throw new Error(`Real TS fixture unlock failed: ${outcome.error}`);
  }
  const repo = new FileDesktopHistoryRepository({
    ...fixtureRepositoryOptions(root, crypto),
    failPoint,
    createId: fixtureIds("crash"),
  });
  await repo.open();
  return repo;
}
const CRASH_POINTS: RepositoryFailPoint[] = [
  "after-journal",
  "after-operations",
  "after-object",
  "after-generation",
  "before-current",
  "after-current-publication",
  "journal-cleanup",
  "after-journal-cleanup",
  "before-retention",
  "after-retention",
];
async function crashScenarios(
  group: string,
  base: string,
  temp: string,
): Promise<void> {
  const scenarios = [];
  for (const point of CRASH_POINTS) {
    const root = path.join(temp, `crash-${path.basename(group)}-${point}`);
    await cp(base, root, { recursive: true });
    const repo = await openFixture(root, point);
    let error: string | null = null;
    try {
      await repo.transact([
        { type: "set-pinned", id: "link-1", isPinned: true },
      ]);
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    await repo.close();
    const name = `crashes/${point}`;
    await cp(root, path.join(group, name, "profile"), { recursive: true });
    const recovered = path.join(
      temp,
      `recovered-${path.basename(group)}-${point}`,
    );
    await cp(root, recovered, { recursive: true });
    const opened = await openFixture(recovered);
    const expected = await describeProfile(opened);
    await opened.close();
    await putFixture(group, `${name}/expected.json`, expected);
    scenarios.push({
      point,
      profile: `${name}/profile`,
      expected: `${name}/expected.json`,
      error,
    });
  }
  // Only the predecessor chain may be promoted; a newer unselected generation must not win.
  const invalid = path.join(temp, `invalid-current-${path.basename(group)}`);
  await cp(base, invalid, { recursive: true });
  const current = (
    await readFile(path.join(invalid, "CURRENT"), "utf8")
  ).trim();
  const layout = createFileLayout(invalid);
  const bytes = await readFile(layout.generation(current).catalog);
  bytes[bytes.length - 2] = bytes[bytes.length - 2]! ^ 1;
  await writeFile(layout.generation(current).catalog, bytes);
  await cp(invalid, path.join(group, "crashes/invalid-current/profile"), {
    recursive: true,
  });
  const repaired = await openFixture(invalid);
  await putFixture(
    group,
    "crashes/invalid-current/expected.json",
    await describeProfile(repaired),
  );
  await repaired.close();
  scenarios.push({
    point: "invalid-current",
    profile: "crashes/invalid-current/profile",
    expected: "crashes/invalid-current/expected.json",
    error: null,
  });
  await putFixture(group, "crashes.json", scenarios);
}
async function migrationScenarios(
  group: string,
  base: string,
  temp: string,
): Promise<void> {
  const cases = [];
  for (const point of [
    "encryption-after-stage",
    "encryption-before-manifest",
    "encryption-after-manifest",
    "encryption-after-cleanup",
  ] as const) {
    const root = path.join(temp, point);
    await cp(base, root, { recursive: true });
    const repo = await openFixture(root, point);
    let error: string | null = null;
    try {
      await repo.enableEncryption(
        FIXTURE_PASSPHRASE,
        FIXTURE_RECOVERY_KEY,
        fixtureKeyStore(),
      );
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
    }
    await repo.close();
    const prefix = `migrations/${point}`;
    await cp(root, path.join(group, prefix, "profile"), { recursive: true });
    await recoverEncryptionMigration(root);
    const opened = await openFixture(root);
    const metadata = loadCryptoProfileMetadataFromManifest(
      JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8")),
    );
    await putFixture(group, `${prefix}/expected.json`, {
      metadata,
      profile: await describeProfile(opened),
      files: await fixtureFiles(root),
    });
    await opened.close();
    cases.push({
      point,
      profile: `${prefix}/profile`,
      expected: `${prefix}/expected.json`,
      error,
    });
  }
  const orphan = path.join(temp, "orphan-stage");
  await cp(base, orphan, { recursive: true });
  await mkdir(path.join(orphan, ".encryption-stage"), { recursive: true });
  await writeFile(
    path.join(orphan, ".encryption-stage/orphan"),
    "synthetic abandoned stage",
  );
  await cp(orphan, path.join(group, "migrations/orphan-stage/profile"), {
    recursive: true,
  });
  await recoverEncryptionMigration(orphan);
  const opened = await openFixture(orphan);
  await putFixture(group, "migrations/orphan-stage/expected.json", {
    profile: await describeProfile(opened),
    files: await fixtureFiles(orphan),
  });
  await opened.close();
  cases.push({
    point: "orphan-stage",
    profile: "migrations/orphan-stage/profile",
    expected: "migrations/orphan-stage/expected.json",
    error: null,
  });
  await putFixture(group, "migrations.json", cases);
}
async function bootstrapScenarios(group: string, temp: string): Promise<void> {
  for (const incomplete of [false, true]) {
    const root = path.join(temp, `bootstrap-${incomplete}`);
    const repo = new FileDesktopHistoryRepository(
      fixtureRepositoryOptions(
        root,
        ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID),
      ),
    );
    await repo.open();
    await repo.close();
    await unlink(path.join(root, "CURRENT"));
    if (incomplete)
      await unlink(createFileLayout(root).generation("generation-1").commit);
    const name = incomplete ? "incomplete-bootstrap" : "interrupted-bootstrap";
    await cp(root, path.join(group, `crashes/${name}/profile`), {
      recursive: true,
    });
    const opened = await openFixture(root);
    await putFixture(
      group,
      `crashes/${name}/expected.json`,
      await describeProfile(opened),
    );
    await opened.close();
  }
}
async function mailboxFixture(
  group: string,
  profileRoot: string,
  crypto: ProfileCryptoService,
  options: { check?: boolean },
): Promise<void> {
  const operation: SyncOperation = {
    schemaVersion: 1,
    operationId: "locked-operation",
    actorId: "browser-locked",
    clock: { wallTime: PROFILE_NOW + 5, counter: 0, actorId: "browser-locked" },
    kind: "pin-set",
    targetId: "link-1",
    encryptedBody: await crypto.encryptSyncBody({
      kind: "pin-set",
      targetId: "link-1",
      body: { isPinned: true },
    }),
  };
  crypto.lock();
  const storage = "locked-storage";
  const bytes = await crypto.encodeMailbox(
    "mailbox-operation",
    storage,
    operation,
  );
  await mkdir(path.join(profileRoot, "mailbox/incoming"), { recursive: true });
  await writeFile(
    path.join(profileRoot, "mailbox/incoming", `${storage}.envelope`),
    bytes,
  );
  // Always exercise the real writer so entropy/UUID draws stay identical when a frozen vector exists.
  const writer = createMailboxWriter({
    profileRoot,
    profileId: FIXTURE_PROFILE_ID,
    mode: "encrypted",
    publicKey: await crypto.mailboxSealingPublicKey(),
    quotaBytes: 512 * 1024 * 1024,
  });
  await writer.write([operation]);
  const generated = (await listIncomingRecords(profileRoot)).find(
    (record) => record.kind === "sealed",
  );
  if (!generated) throw new Error("Real TS sealed writer produced no record");
  const source = fileURLToPath(
    new URL(
      "../../src-tauri/fixtures/encrypted-profile/host-sealed.json",
      import.meta.url,
    ),
  );
  let frozen:
    { name: string; bytes: string; operation: SyncOperation } | undefined;
  try {
    frozen = JSON.parse(await readFile(source, "utf8")) as typeof frozen;
  } catch (error) {
    if (
      !(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      ) ||
      options.check
    )
      throw error;
  }
  if (!frozen) {
    frozen = {
      name: generated.name,
      bytes: (await readFile(generated.file)).toString("base64url"),
      operation,
    };
  }
  const opened: unknown = await crypto.openSealedMailbox(
    Buffer.from(frozen.bytes, "base64url"),
  );
  if (JSON.stringify(opened) !== JSON.stringify(frozen.operation))
    throw new Error("Invalid frozen encrypted-profile host mailbox");
  await writeFile(
    path.join(profileRoot, "mailbox/incoming", frozen.name),
    Buffer.from(frozen.bytes, "base64url"),
  );
  await putFixture(group, "host-sealed.json", frozen);
  await putFixture(group, "locked-mailbox.json", {
    storageId: storage,
    operation,
  });
  const unlocked = await crypto.unlockWithPassphrase(FIXTURE_PASSPHRASE);
  if (!unlocked.success) throw new Error("Synthetic fixture unlock failed");
}
async function fieldOrderFixtures(group: string, temp: string): Promise<void> {
  const root = path.join(temp, "field-order");
  const options = {
    ...fixtureRepositoryOptions(
      root,
      ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID),
    ),
    createId: fixtureIds("order-source"),
  };
  const first = new FileDesktopHistoryRepository(options);
  const sourceApp = {
    windowTitle: "Nested order",
    executable: "C:/Apps/order.exe",
    name: "Order",
  };
  await first.transact([
    {
      type: "add",
      item: {
        id: "order-text",
        timestamp: PROFILE_NOW,
        type: "text",
        content: "ordered metadata",
        isPinned: false,
        source: "desktop",
        sourceApp,
      },
    },
    {
      type: "add",
      item: {
        id: "order-image",
        timestamp: PROFILE_NOW - 1,
        type: "image",
        content: IMAGE_PAYLOAD,
        isPinned: false,
        source: "desktop",
      },
    },
  ]);
  await first.close();
  await cp(root, path.join(group, "field-order/profile"), { recursive: true });
  const reopened = new FileDesktopHistoryRepository({
    ...options,
    createId: fixtureIds("order-change"),
  });
  await reopened.transact([
    { type: "set-snippet-tag", id: "order-text", tag: "order-tag" },
    { type: "set-language", id: "order-text", language: "rust" },
    { type: "set-ocr-text", id: "order-image", text: "OCR after reopen" },
  ]);
  const changed = await reopened.open();
  await writeFile(
    path.join(group, "field-order/catalog.envelope"),
    await readFile(
      createFileLayout(root).generation(changed.generation).catalog,
    ),
  );
  await reopened.close();
  const remoteRoot = path.join(temp, "field-order-remote");
  await cp(path.join(group, "field-order/profile"), remoteRoot, {
    recursive: true,
  });
  const remote = new FileDesktopHistoryRepository({
    ...options,
    root: remoteRoot,
  });
  const operation: SyncOperation = {
    schemaVersion: 1,
    operationId: "order-remote-op",
    actorId: "order-remote",
    clock: { wallTime: PROFILE_NOW + 30, counter: 0, actorId: "order-remote" },
    kind: "clip-upsert",
    targetId: "order-file",
    encryptedBody: {
      mode: "none",
      body: {
        item: {
          content: "C:/Docs/order.txt",
          files: [
            {
              extension: "txt",
              size: 4,
              name: "order.txt",
              path: "C:/Docs/order.txt",
              preview: { text: "data", kind: "text" },
            },
          ],
          sourceApp,
          source: "extension",
          isPinned: false,
          timestamp: PROFILE_NOW,
          id: "order-file",
          type: "file",
        },
      },
    },
  };
  await remote.applyOperations([operation]);
  const snapshot = await remote.open();
  const layout = createFileLayout(remoteRoot);
  await putFixture(group, "field-order/remote-operation.json", operation);
  await writeFile(
    path.join(group, "field-order/remote-catalog.envelope"),
    await readFile(layout.generation(snapshot.generation).catalog),
  );
  await writeFile(
    path.join(group, "field-order/remote-clip.envelope"),
    await readFile(layout.clipObject("order-file", snapshot.generation)),
  );
  await writeFile(
    path.join(group, "field-order/remote-stored-operation.json"),
    await readFile(layout.outgoingOperation(operation.operationId)),
  );
  await remote.close();
}

async function manifestNumberFixtures(
  root: string,
  manifest: Record<string, unknown>,
): Promise<void> {
  const cases: Array<{ input: unknown; result: unknown }> = [];
  for (const keyVersion of [1, 2 ** 32, 2 ** 53, 1e21, 0, -1, 1.5, "1", null]) {
    const input = { ...manifest, keyVersion };
    cases.push({ input, result: loadCryptoProfileMetadataFromManifest(input) });
  }
  for (const iterations of [1, 2 ** 32, 2 ** 53, 1e21, 0, -1, 1.5, "1", null]) {
    const input = {
      ...manifest,
      kdf: { ...(manifest.kdf as Record<string, unknown>), iterations },
    };
    cases.push({ input, result: loadCryptoProfileMetadataFromManifest(input) });
  }
  await putFixture(root, "path-json/manifest-numbers.json", cases);
}

async function pathJsonFixtures(root: string): Promise<void> {
  const values = [
    "",
    ".",
    "..",
    "Clip",
    "clip",
    "a/b\\c",
    "100%",
    "trail.",
    "trail ",
    "CON",
    "con",
    "con.txt",
    "prn",
    "aux",
    "nul",
    "com1",
    "LPT9",
    "🍃",
    "\ud800",
    "\udfff",
    "\uFDD0",
    "A".repeat(121),
    "🍃".repeat(40),
  ];
  await putFixture(
    root,
    "path-json/paths.json",
    values.map((value) => ({ value, segment: safeSegment(value) })),
  );
  const value = {
    schemaVersion: 1,
    "10": 10,
    "2": 2,
    nested: {
      omitted: undefined,
      explicitNull: null,
      negativeZero: -0,
      large: 1e21,
      small: 1e-7,
      threshold: 1e-6,
      maximumSafe: 9007199254740991,
      lone: "\ud800",
      marker: "\uFDD0",
      astral: "🧪",
    },
  };
  await writeAtomicJson(path.join(root, "path-json/compact.json"), value);
  await putFixture(root, "path-json/pretty.json", value);
  await putFixture(root, "path-json/windows-root.json", {
    appData: "C:\\Users\\Fixture\\AppData\\Roaming",
    userDataRoot: "C:\\Users\\Fixture\\AppData\\Roaming\\ClipBoard Manager",
    profileRoot:
      "C:\\Users\\Fixture\\AppData\\Roaming\\ClipBoard Manager\\profile",
    explicitOverride: "D:\\Portable\\ClipBoardProfile",
  });
}
export async function generateProfile(
  outputRoot: string,
  options: { check?: boolean } = {},
): Promise<void> {
  const temp = await mkdtemp(path.join(os.tmpdir(), "rust-profile-fixture-"));
  try {
    await withFixtureProcess(async () => {
      const plainGroup = path.join(outputRoot, "plain-profile");
      const encryptedGroup = path.join(outputRoot, "encrypted-profile");
      const plainRoot = path.join(temp, "plain");
      const plain = new FileDesktopHistoryRepository(
        fixtureRepositoryOptions(
          plainRoot,
          ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID),
        ),
      );
      await seedProfile(plain);
      await putFixture(
        plainGroup,
        "expected.json",
        await describeProfile(plain),
      );
      await plain.close();
      await cp(plainRoot, path.join(plainGroup, "profile"), {
        recursive: true,
      });
      const legacyRoot = path.join(temp, "legacy");
      const legacy = new FileDesktopHistoryRepository(
        fixtureRepositoryOptions(legacyRoot),
      );
      await seedProfile(legacy);
      await putFixture(
        plainGroup,
        "legacy/expected.json",
        await describeProfile(legacy),
      );
      await legacy.close();
      const oldManifest = JSON.parse(
        await readFile(path.join(legacyRoot, "manifest.json"), "utf8"),
      ) as Record<string, unknown>;
      await writeAtomicJson(path.join(legacyRoot, "manifest.json"), {
        schemaVersion: oldManifest.schemaVersion,
        profileId: oldManifest.profileId,
        committedGeneration: oldManifest.committedGeneration,
        revisionVector: oldManifest.revisionVector,
      });
      await cp(legacyRoot, path.join(plainGroup, "legacy/profile"), {
        recursive: true,
      });
      const encryptedRoot = path.join(temp, "encrypted");
      const crypto = await createEncrypted();
      const encrypted = new FileDesktopHistoryRepository(
        fixtureRepositoryOptions(encryptedRoot, crypto),
      );
      await seedProfile(encrypted, crypto);
      await putFixture(
        encryptedGroup,
        "expected.json",
        await describeProfile(encrypted),
      );
      await encrypted.close();
      await mailboxFixture(encryptedGroup, encryptedRoot, crypto, options);
      await cp(encryptedRoot, path.join(encryptedGroup, "profile"), {
        recursive: true,
      });
      await putFixture(encryptedGroup, "secrets.json", {
        profileId: FIXTURE_PROFILE_ID,
        passphrase: FIXTURE_PASSPHRASE,
        recoveryKey: FIXTURE_RECOVERY_KEY,
        metadata: crypto.metadata,
      });
      await crashScenarios(plainGroup, plainRoot, temp);
      await crashScenarios(encryptedGroup, encryptedRoot, temp);
      await migrationScenarios(plainGroup, plainRoot, temp);
      await bootstrapScenarios(plainGroup, temp);
      await pathJsonFixtures(outputRoot);
      await manifestNumberFixtures(
        outputRoot,
        JSON.parse(
          await readFile(path.join(encryptedRoot, "manifest.json"), "utf8"),
        ) as Record<string, unknown>,
      );
      await fieldOrderFixtures(plainGroup, temp);
      const parse = historyExportParser();
      const input = JSON.stringify({
        format: "clipboard-manager-history",
        version: 1,
        items: [
          {
            type: "text",
            content: "Imported TS text",
            timestamp: PROFILE_NOW,
            source: "extension",
            snippetTag: "import-tag",
          },
          {
            type: "image",
            content: IMAGE_PAYLOAD,
            timestamp: PROFILE_NOW - 1,
            ocrText: "Import OCR",
          },
          {
            type: "text",
            content: "bad",
            timestamp: PROFILE_NOW,
            snippetTag: "UpperCase",
          },
          { type: "file", content: "C:/bad", timestamp: PROFILE_NOW },
        ],
      });
      const candidates = parse(input);
      if (!candidates)
        throw new Error("Real TS parser rejected fixture import document");
      const importedRoot = path.join(temp, "imported");
      const importer = new FileDesktopHistoryRepository(
        fixtureRepositoryOptions(
          importedRoot,
          ProfileCryptoService.createPlain(FIXTURE_PROFILE_ID),
        ),
      );
      let imported = 0;
      for (const item of candidates) {
        if (!item) continue;
        try {
          await importer.transact([
            {
              type: "add",
              item: {
                ...item,
                id: await clipIdFor(PLAIN_CLIP_ID_KEY, item.type, item.content),
              },
            },
          ]);
          imported += 1;
        } catch {
          /* Real repository rejection is the fixture result. */
        }
      }
      await putFixture(plainGroup, "import.json", {
        input,
        parsed: candidates,
        result: { imported, skipped: candidates.length - imported },
        expected: await describeProfile(importer),
      });
      await importer.close();
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
