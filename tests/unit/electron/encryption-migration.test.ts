// @vitest-environment node
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryWindowsKeyStore, ProfileCryptoService } from "../../../src-electron/crypto/profile-crypto";
import { FileDesktopHistoryRepository, loadCryptoProfileMetadataFromManifest } from "../../../src-electron/repository/desktop-history-repository";
import { recoverEncryptionMigration } from "../../../src-electron/repository/encryption-migration";
import type { RepositoryFailPoint } from "../../../src-electron/repository/types";
import { createMailboxWriter, drainMailbox, MailboxBusyError } from "../../../src-electron/sync/mailbox";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function scan(root: string): Promise<string> {
  const chunks: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    chunks.push(entry.name);
    chunks.push(entry.isDirectory() ? await scan(join(root, entry.name)) : await readFile(join(root, entry.name), "utf8"));
  }
  return chunks.join("\n");
}

async function fixture(failPoint?: RepositoryFailPoint) {
  const root = await mkdtemp(join(tmpdir(), "encryption-migration-"));
  roots.push(root);
  const crypto = ProfileCryptoService.createPlain("migration-profile");
  const keyStore = new MemoryWindowsKeyStore();
  const repository = new FileDesktopHistoryRepository({ root, actorId: "desktop", cryptoProfile: crypto, failPoint });
  await repository.open();
  await repository.transact([{ type: "add", item: { id: "migration-secret-id", timestamp: 1, type: "text", content: "migration-private-sentinel", isPinned: false, source: "desktop" } }]);
  return { root, crypto, keyStore, repository };
}

describe("plain profile encryption migration", () => {
  it("migrates nested offline-host incoming records and refuses a stale plain writer after cutover", async () => {
    const { root, crypto, keyStore, repository } = await fixture();
    const writer = createMailboxWriter({ profileRoot: root, profileId: crypto.profileId, mode: "plain", quotaBytes: 1 << 20 });
    const original = (await repository.exportOperations({}))[0]!;
    const queued = { ...original, operationId: "queued-migration-operation", actorId: "browser", clock: { wallTime: 100, counter: 0, actorId: "browser" } };
    await writer.write([queued]);
    await repository.enableEncryption("new-passphrase", "ABCDE-FGHIJ-KLMNO-PQRST", keyStore);
    expect(await scan(root)).not.toContain("queued-migration-operation");
    await expect(writer.write([queued])).rejects.toBeInstanceOf(MailboxBusyError);
    const drained = await drainMailbox({
      profileRoot: root,
      decodeEnvelope: (bytes, id) => crypto.decodeMailbox(bytes, "mailbox-operation", id),
      openSealed: bytes => crypto.openSealedMailbox(bytes),
      apply: async operations => { await repository.applyOperations(operations); },
      acknowledge: async (actorId, vector) => { await repository.persistMailboxAcknowledgement(actorId, vector); },
    });
    expect(drained.applied).toBe(1);
    expect((await repository.exportOperations({})).some(operation => operation.operationId === queued.operationId)).toBe(true);
    await repository.close();
  });

  it("preserves history, seals operations, removes plaintext and restarts with either credential", async () => {
    const { root, crypto, keyStore, repository } = await fixture();
    await repository.enableEncryption("new-passphrase", "ABCDE-FGHIJ-KLMNO-PQRST", keyStore);
    expect(crypto.mode).toBe("encrypted");
    expect((await scan(root))).not.toContain("migration-private-sentinel");
    expect((await scan(root))).not.toContain("migration-secret-id");
    expect((await repository.getPayload("migration-secret-id"))?.content).toBe("migration-private-sentinel");
    expect((await repository.exportOperations({}))[0]?.encryptedBody.mode).toBe("aes-256-gcm");
    await expect(repository.enableEncryption("new-passphrase", "key", keyStore)).rejects.toMatchObject({ code: "ALREADY_ENCRYPTED" });
    await repository.close();
    const metadata = loadCryptoProfileMetadataFromManifest(JSON.parse(await readFile(join(root, "manifest.json"), "utf8")));
    expect(metadata).not.toBeNull();
    for (const recovery of [false, true]) {
      const reopenedCrypto = new ProfileCryptoService({ metadata: metadata!, keyStore });
      const unlocked = recovery ? await reopenedCrypto.unlockWithRecoveryKey("abcde fghij klmno pqrst") : await reopenedCrypto.unlockWithPassphrase("new-passphrase");
      expect(unlocked.success).toBe(true);
      const reopened = new FileDesktopHistoryRepository({ root, actorId: "desktop", cryptoProfile: reopenedCrypto });
      expect((await reopened.getPayload("migration-secret-id"))?.content).toBe("migration-private-sentinel");
      await reopened.close();
    }
  });

  it.each(["encryption-after-stage", "encryption-before-manifest", "encryption-after-manifest", "encryption-after-cleanup"] as const)("recovers one complete profile after %s", async point => {
    const { root, keyStore, repository } = await fixture(point);
    await expect(repository.enableEncryption("new-passphrase", "ABCDE-FGHIJ-KLMNO-PQRST", keyStore)).rejects.toThrow("injected crash");
    await recoverEncryptionMigration(root);
    const metadata = loadCryptoProfileMetadataFromManifest(JSON.parse(await readFile(join(root, "manifest.json"), "utf8")));
    expect(metadata).not.toBeNull();
    const crypto = metadata!.mode === "plain" ? ProfileCryptoService.createPlain(metadata!.profileId) : new ProfileCryptoService({ metadata: metadata!, keyStore });
    if (crypto.mode === "encrypted") expect((await crypto.unlockWithPassphrase("new-passphrase")).success).toBe(true);
    const reopened = new FileDesktopHistoryRepository({ root, actorId: "desktop", cryptoProfile: crypto });
    expect((await reopened.getPayload("migration-secret-id"))?.content).toBe("migration-private-sentinel");
    if (crypto.mode === "encrypted") expect(await scan(root)).not.toContain("migration-private-sentinel");
    await reopened.close();
  });
});
