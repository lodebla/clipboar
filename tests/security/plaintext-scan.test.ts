// @vitest-environment node
import { randomBytes } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clipIdFor,
  deriveClipIdKey,
  PLAIN_CLIP_ID_KEY,
} from "../../src/shared/clip-identity";
import { decodeBase64Url } from "../../src/shared/sync-contracts";
import {
  MemoryWindowsKeyStore,
  ProfileCryptoService,
} from "../../src-electron/crypto/profile-crypto";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import {
  createMailboxWriter,
  drainMailbox,
  listIncomingRecords,
} from "../../src-electron/sync/mailbox";
import { createDiagnosticsService } from "../../src-electron/diagnostics/diagnostics-service";
import { createPairingService } from "../../src-electron/crypto/pairing-service";
import {
  createSecretProtector,
  desktopLinkEndpoint,
  nativeHostConfigDir,
  writeDesktopEndpoint,
  writeLinkSecret,
} from "../../src-electron/sync/desktop-endpoint";
import type { SyncOperation } from "../../src/shared/sync-contracts";
import { ISOLATED_NATIVE_HOST_CONFIG_DIR } from "../setup/isolate-native-host";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
  process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR =
    ISOLATED_NATIVE_HOST_CONFIG_DIR;
});

function patterns(value: string): Buffer[] {
  const bytes = Buffer.from(value, "utf8");
  return [
    bytes,
    Buffer.from(value, "utf16le"),
    Buffer.from(bytes.toString("base64")),
    Buffer.from(bytes.toString("base64url")),
  ];
}

async function scan(
  root: string,
  sentinels: string[],
): Promise<{ files: number; hits: string[] }> {
  const encoded = sentinels.flatMap(patterns);
  const hits: string[] = [];
  let files = 0;
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      for (const needle of encoded)
        if (Buffer.from(entry.name).includes(needle)) hits.push(file);
      if (entry.isDirectory()) await visit(file);
      else {
        files += 1;
        const contents = await readFile(file);
        for (const needle of encoded)
          if (contents.includes(needle)) hits.push(file);
      }
    }
  }
  await visit(root);
  return { files, hits };
}

function item(id: string, content: string, timestamp: number) {
  return {
    id,
    content,
    timestamp,
    type: "text" as const,
    isPinned: false,
    source: "desktop" as const,
  };
}

describe("encrypted-profile plaintext and fingerprint gates", () => {
  it("removes every plaintext surface when an existing plain history is encrypted", async () => {
    const root = await mkdtemp(join(tmpdir(), "kb-migration-security-"));
    roots.push(root);
    const sentinel = `migration-${randomBytes(24).toString("hex")}`;
    const sensitiveId = `id-${randomBytes(24).toString("hex")}`;
    const image = `data:image/png;base64,${Buffer.from(`${sentinel}-image`).toString("base64")}`;
    const thumbnail = `data:image/png;base64,${Buffer.from(`${sentinel}-thumbnail`).toString("base64")}`;
    const crypto = ProfileCryptoService.createPlain("migration-security");
    const repository = new FileDesktopHistoryRepository({
      root, actorId: "desktop", cryptoProfile: crypto,
      thumbnailGenerator: {
        maxWidth: 32, maxHeight: 32,
        async generate(payload, mediaRevision) {
          return { id: payload.id, format: "image/png", dataUrl: thumbnail, byteLength: Buffer.byteLength(thumbnail), width: 1, height: 1, mediaRevision };
        },
      },
    });
    await repository.open();
    await repository.transact([
      { type: "add", item: item(sensitiveId, sentinel, 1) },
      { type: "add", item: { ...item(`${sensitiveId}-image`, image, 2), type: "image" } },
      { type: "add", item: { ...item(`${sensitiveId}-link`, `https://${sentinel}.example.com/`, 3), type: "link" } },
    ]);
    await repository.saveLinkPreview(`${sensitiveId}-link`, { url: `https://${sentinel}.example.com/`, title: `${sentinel}-preview` });
    const operations = await repository.exportOperations({});
    await repository.persistMailboxOperation(operations[0]!, "incoming");
    await repository.persistMailboxOperation(operations[0]!, "dead-letter");
    await repository.persistMailboxAcknowledgement("browser", {});
    expect((await scan(root, [sentinel, sensitiveId, image, thumbnail])).hits.length).toBeGreaterThan(0);
    await repository.enableEncryption("new-passphrase", "ABCDE-FGHIJ-KLMNO-PQRST", new MemoryWindowsKeyStore());
    expect((await scan(root, [sentinel, sensitiveId, image, thumbnail, "new-passphrase", "ABCDE-FGHIJ-KLMNO-PQRST"])).hits).toEqual([]);
    expect((await repository.getPayload(sensitiveId))?.content).toBe(sentinel);
    expect((await repository.getThumbnail(`${sensitiveId}-image`))?.dataUrl).toBe(thumbnail);
    expect((await repository.getLinkPreview(`${sensitiveId}-link`))?.title).toBe(`${sentinel}-preview`);
    await repository.close();
  });

  it("finds plaintext in the plain-profile control, but none across encrypted lifecycle artifacts", async () => {
    const root = await mkdtemp(join(tmpdir(), "kb-security-gate-"));
    roots.push(root);
    const profileRoot = join(root, "profile");
    const nativeConfig = join(root, "native-host");
    process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR = nativeConfig;
    await mkdir(nativeConfig);
    const ocrSentinel = `ocr-${randomBytes(24).toString("hex")}`;
    const windowTitleSentinel = `window-${randomBytes(24).toString("hex")}`;
    const filePathSentinel = `path-${randomBytes(24).toString("hex")}`;
    const filePreviewSentinel = `file-preview-${randomBytes(24).toString("hex")}`;
    const snippetSentinel = `tag-${randomBytes(12).toString("hex")}`;
    const editedSentinel = `edited-${randomBytes(24).toString("hex")}`;
    const sentinel = `payload-${randomBytes(24).toString("hex")}`;
    const sensitiveId = `record-${randomBytes(24).toString("hex")}`;
    const passphrase = `passphrase-${randomBytes(24).toString("hex")}`;
    // Image body, its derived thumbnail, and a user-authored shared setting.
    const imageSentinel = `image-${randomBytes(24).toString("hex")}`;
    const thumbnailSentinel = `thumbnail-${randomBytes(24).toString("hex")}`;
    const settingSentinel = `category-${randomBytes(24).toString("hex")}`;
    const linkUrlSentinel = `link-${randomBytes(24).toString("hex")}.example.com`;
    const linkPreviewTitle = `preview-title-${randomBytes(24).toString("hex")}`;
    let thumbnailsGenerated = 0;
    const keyStore = new MemoryWindowsKeyStore();
    const crypto = new ProfileCryptoService({ keyStore });
    await crypto.createEncryptedProfile({
      profileId: "security-profile",
      passphrase,
    });
    const repository = new FileDesktopHistoryRepository({
      root: profileRoot,
      actorId: "desktop-security",
      cryptoProfile: crypto,
      thumbnailGenerator: {
        maxWidth: 64,
        maxHeight: 64,
        async generate(payload, mediaRevision) {
          thumbnailsGenerated += 1;
          const dataUrl = `data:image/png;base64,${Buffer.from(thumbnailSentinel).toString("base64")}`;
          return {
            id: payload.id,
            mediaRevision,
            dataUrl,
            width: 1,
            height: 1,
            format: "image/png",
            byteLength: Buffer.byteLength(dataUrl, "utf8"),
          };
        },
      },
    });
    await repository.open();
    const capturedId = await clipIdFor(
      await crypto.clipIdKey(),
      "text",
      sentinel,
    );
    const added = await repository.transact([
      { type: "add", item: item(capturedId, sentinel, 1) },
      { type: "add", item: item(sensitiveId, sentinel + "-edited", 2) },
    ]);
    expect(
      (await repository.getCatalogSnapshot()).entries.some(
        (entry) => entry.id === capturedId,
      ),
    ).toBe(true);
    await repository.transact([
      {
        type: "add",
        item: {
          id: `image-${randomBytes(8).toString("hex")}`,
          type: "image",
          content: `data:image/png;base64,${Buffer.from(imageSentinel).toString("base64")}`,
          timestamp: 3,
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    const linkId = `link-record-${randomBytes(8).toString("hex")}`;
    const linkUrl = `https://${linkUrlSentinel}/story`;
    await repository.transact([
      {
        type: "add",
        item: {
          id: linkId,
          type: "link",
          content: linkUrl,
          timestamp: 4,
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await repository.saveLinkPreview(linkId, {
      url: linkUrl,
      title: linkPreviewTitle,
    });
    await repository.applyOperations([
      {
        schemaVersion: 1,
        operationId: `settings-${randomBytes(8).toString("hex")}`,
        actorId: "browser-security",
        clock: {
          wallTime: Date.now(),
          counter: 0,
          actorId: "browser-security",
        },
        kind: "shared-setting-set",
        targetId: "shared-settings",
        encryptedBody: await crypto.encryptSyncBody({
          kind: "shared-setting-set",
          targetId: "shared-settings",
          body: {
            categoryRules: [
              {
                id: "rule-1",
                name: settingSentinel,
                regex: settingSentinel,
                flags: "i",
                targetCategory: "custom",
                customCategoryName: settingSentinel,
                exclusive: false,
              },
            ],
          },
        }),
      } as SyncOperation,
    ]);
    expect(await repository.getLinkPreview(linkId)).toEqual({
      url: linkUrl,
      title: linkPreviewTitle,
    });
    // The fixtures really exist (so a zero-hit scan is meaningful).
    expect(thumbnailsGenerated).toBeGreaterThan(0);
    expect(JSON.stringify(await repository.getSharedSettings())).toContain(
      settingSentinel,
    );
    await repository.transact([
      { type: "set-language", id: sensitiveId, language: "text" },
    ]);
    await repository.transact([
      { type: "set-pinned", id: sensitiveId, isPinned: true },
    ]);
    await repository.transact([
      { type: "assign-slot", slot: 1, itemId: sensitiveId, replace: false },
    ]);
    const deleted = await repository.transact([
      { type: "delete", ids: [sensitiveId] },
    ]);
    await repository.transact([
      { type: "restore", undoToken: deleted.mutation.undoToken! },
    ]);
    await repository.transact([{ type: "remove-slot", slot: 1 }]);
    // New clip data (OCR, file references, source window, snippet tag and an
    // edited payload with its Undo) is clip content: encrypted like the rest.
    const featureImageId = `image-${randomBytes(8).toString("hex")}`;
    const fileId = `file-${randomBytes(8).toString("hex")}`;
    const filePath = `/home/user/${filePathSentinel}.txt`;
    await repository.transact([
      {
        type: "add",
        item: {
          id: featureImageId,
          type: "image",
          content: `data:image/png;base64,${Buffer.from(`${imageSentinel}-ocr`).toString("base64")}`,
          timestamp: 5,
          isPinned: false,
          source: "desktop",
        },
      },
      {
        type: "add",
        item: {
          id: fileId,
          type: "file",
          content: filePath,
          files: [
            {
              path: filePath,
              name: `${filePathSentinel}.txt`,
              size: 12,
              extension: "txt",
              modifiedAt: 5,
              preview: { kind: "text", text: filePreviewSentinel },
            },
          ],
          sourceApp: {
            name: "Files",
            executable: "/usr/bin/files",
            windowTitle: windowTitleSentinel,
          },
          timestamp: 6,
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    await repository.setOcrText(featureImageId, ocrSentinel);
    await repository.setSnippetTag(sensitiveId, snippetSentinel);
    const edit = await repository.replaceItemContent(sensitiveId, editedSentinel);
    expect(edit.mutation.replacement?.from).toBe(sensitiveId);
    await repository.transact([
      { type: "restore", undoToken: edit.mutation.undoToken! },
    ]);
    await expect(
      repository.getItemBySnippetTag(snippetSentinel),
    ).resolves.toMatchObject({ id: sensitiveId });
    expect(
      (await repository.getCatalogSnapshot()).entries.find(
        ({ id }) => id === featureImageId,
      )?.ocrText,
    ).toBe(ocrSentinel);
    await expect(repository.getPayload(fileId)).resolves.toMatchObject({
      files: [expect.objectContaining({ path: filePath })],
    });
    await repository.persistMailboxOperation(added.operations[0]!, "outgoing");
    await repository.persistMailboxOperation(
      added.operations[0]!,
      "dead-letter",
    );
    await repository.persistMailboxAcknowledgement(sensitiveId, {
      [sensitiveId]: { wallTime: 1, counter: 0 },
    });
    await repository.close();
    crypto.lock();
    const locked = new FileDesktopHistoryRepository({
      root: profileRoot,
      actorId: "desktop-security",
      cryptoProfile: crypto,
    });
    await locked.persistMailboxOperation(added.operations[0]!, "incoming");
    const writer = createMailboxWriter({
      profileRoot,
      profileId: crypto.profileId,
      mode: "encrypted",
      publicKey: await crypto.mailboxSealingPublicKey(),
      quotaBytes: 1024 * 1024,
    });
    const offline: SyncOperation = {
      ...added.operations[0]!,
      operationId: `offline-${randomBytes(8).toString("hex")}`,
      clock: { wallTime: 100, counter: 0, actorId: "desktop-security" },
    };
    await writer.write([offline]);
    expect(
      (await listIncomingRecords(profileRoot)).some(
        (record) => record.kind === "sealed",
      ),
    ).toBe(true);
    expect(await crypto.unlockWithPassphrase(passphrase)).toMatchObject({
      success: true,
    });
    const reopened = new FileDesktopHistoryRepository({
      root: profileRoot,
      actorId: "desktop-security",
      cryptoProfile: crypto,
    });
    await reopened.open();
    expect(
      (await reopened.getCatalogSnapshot()).entries.some(
        (entry) => entry.id === capturedId,
      ),
    ).toBe(true);
    const drain = await drainMailbox({
      profileRoot,
      decodeEnvelope: (bytes, id) =>
        crypto.decodeMailbox(bytes, "mailbox-operation", id),
      openSealed: (bytes) => crypto.openSealedMailbox(bytes),
      apply: async (operations) => {
        await reopened.applyOperations(operations);
      },
      acknowledge: async (actorId, vector) => {
        await reopened.persistMailboxAcknowledgement(actorId, vector);
      },
    });
    expect(drain.applied).toBeGreaterThan(0);
    await reopened.rotatePassphrase(passphrase, `${passphrase}-rotated`);
    const pairing = createPairingService({
      directory: join(root, "pairing"),
      keyStore,
      profileId: () => crypto.profileId,
      isEncrypted: () => true,
      isLocked: () => crypto.locked,
      exportMasterKey: () => crypto.exportMasterKeyForHandoff(),
    });
    await pairing.startPairing();
    const diagnostics = createDiagnosticsService({
      version: "test",
      platform: "test",
      arch: "test",
      sources: {
        watcher: () => ({ content: sentinel, id: sensitiveId, running: true }),
        crypto: () => ({ mode: "encrypted", passphrase }),
        sync: () => "offline",
        shortcuts: () => ({ content: sentinel }),
        settings: () => ({ content: sentinel }),
      },
    });
    diagnostics.record({
      content: sentinel,
      recordId: sensitiveId,
      code: "CAPTURE_OK",
    });
    await writeFile(
      join(root, "diagnostics-export.json"),
      await diagnostics.export(),
    );
    expect(
      nativeHostConfigDir({
        platform: process.platform,
        env: process.env,
        homeDir: root,
      }),
    ).toBe(nativeConfig);
    await writeDesktopEndpoint(nativeConfig, {
      schemaVersion: 1,
      profileId: crypto.profileId,
      profileRoot,
      profileMode: "encrypted",
      endpoint: desktopLinkEndpoint({
        platform: process.platform,
        configDir: nativeConfig,
        profileRoot,
      }),
      mailboxPublicKey: Buffer.from(
        await crypto.mailboxSealingPublicKey(),
      ).toString("base64url"),
      mailboxQuotaBytes: 1024 * 1024,
    });
    await writeLinkSecret(
      nativeConfig,
      randomBytes(32),
      createSecretProtector("linux"),
    );
    await reopened.close();
    const crash = new FileDesktopHistoryRepository({
      root: profileRoot,
      actorId: "desktop-security",
      cryptoProfile: crypto,
      failPoint: "after-journal",
    });
    await crash.open();
    await expect(
      crash.transact([
        { type: "set-pinned", id: sensitiveId, isPinned: false },
      ]),
    ).rejects.toThrow(/injected crash/);
    await crash.close();
    const recovery = new FileDesktopHistoryRepository({
      root: profileRoot,
      actorId: "desktop-security",
      cryptoProfile: crypto,
    });
    await recovery.open();
    await recovery.close();

    const disk = JSON.parse(
      await readFile(join(profileRoot, "manifest.json"), "utf8"),
    );
    const publicMaterial: Uint8Array[] = [PLAIN_CLIP_ID_KEY];
    function gather(value: unknown): void {
      if (typeof value === "string") {
        publicMaterial.push(Buffer.from(value));
        const decoded = decodeBase64Url(value);
        if (decoded) publicMaterial.push(decoded);
      } else if (Array.isArray(value)) value.forEach(gather);
      else if (value && typeof value === "object")
        Object.values(value).forEach(gather);
    }
    gather(disk);
    async function gatherFiles(directory: string): Promise<void> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        publicMaterial.push(Buffer.from(entry.name));
        const file = join(directory, entry.name);
        if (entry.isDirectory()) await gatherFiles(file);
        else publicMaterial.push(await readFile(file));
      }
    }
    await gatherFiles(profileRoot);
    for (const material of publicMaterial) {
      if (material.byteLength === 0) continue;
      expect(await clipIdFor(material, "text", sentinel)).not.toBe(capturedId);
      expect(
        await clipIdFor(await deriveClipIdKey(material), "text", sentinel),
      ).not.toBe(capturedId);
    }
    expect(await clipIdFor(await crypto.clipIdKey(), "text", sentinel)).toBe(
      capturedId,
    );

    const clean = await scan(root, [
      sentinel,
      sensitiveId,
      passphrase,
      imageSentinel,
      thumbnailSentinel,
      settingSentinel,
      linkUrlSentinel,
      linkPreviewTitle,
      linkId,
      ocrSentinel,
      windowTitleSentinel,
      filePathSentinel,
      filePreviewSentinel,
      snippetSentinel,
      editedSentinel,
    ]);
    expect(clean.hits).toEqual([]);
    const plainRoot = await mkdtemp(join(tmpdir(), "kb-security-plain-"));
    roots.push(plainRoot);
    const plain = new FileDesktopHistoryRepository({
      root: plainRoot,
      actorId: "desktop-security",
    });
    await plain.open();
    await plain.transact([
      { type: "add", item: item(sensitiveId, sentinel, 1) },
    ]);
    await plain.close();
    expect(
      (await scan(plainRoot, [sentinel, sensitiveId])).hits.length,
    ).toBeGreaterThan(0);
    console.info(
      `Plaintext security gate: ${clean.files} encrypted artifact files scanned`,
    );
  });
});
