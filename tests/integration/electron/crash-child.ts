import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createNativeHostClient } from "../../helpers/native-host-client";
import {
  ProfileCryptoService,
  MemoryWindowsKeyStore,
} from "../../../src-electron/crypto/profile-crypto";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import { createSecretProtector } from "../../../src-electron/sync/desktop-endpoint";
import { createDesktopSyncService } from "../../../src-electron/sync/desktop-sync-service";
import {
  createMailboxWriter,
  drainMailbox,
} from "../../../src-electron/sync/mailbox";
import type { SyncOperation } from "../../../src/shared/sync-contracts";

export function operation(index: number): SyncOperation {
  const id = `crash-item-${index}`;
  return {
    schemaVersion: 1,
    operationId: `crash-operation-${index}`,
    actorId: "browser-crash",
    clock: { wallTime: 100 + index, counter: 0, actorId: "browser-crash" },
    kind: "clip-upsert",
    targetId: id,
    encryptedBody: {
      mode: "none",
      body: {
        item: {
          id,
          timestamp: 100 + index,
          type: "text",
          content: `crash-content-${index}`,
          isPinned: false,
          source: "extension",
        },
      },
    },
  };
}

const [base, point, marker] = process.argv.slice(2);
if (!base || !point || !marker)
  throw new Error("Crash driver requires base, point and marker");
const root = join(base, "profile");
const configDir = join(base, "config");
process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR = configDir;
let armed = false;
const crash = (observed: string): void => {
  if (!armed || observed !== point) return;
  writeFileSync(marker, observed, { flag: "wx" });
  process.kill(process.pid, "SIGKILL");
  throw new Error("SIGKILL failed");
};

async function main(): Promise<void> {
  const rotation = point.startsWith("rotation-");
  const reset = point.startsWith("reset-");
  const encryption = point.startsWith("encryption-");
  const encryptedMailbox = point.startsWith("encrypted-mailbox-");
  const crypto =
    rotation || reset || encryptedMailbox
      ? new ProfileCryptoService({
          keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(91)),
        })
      : null;
  if (crypto)
    await crypto.createEncryptedProfile({
      profileId: "crash-profile",
      passphrase: "old-passphrase",
      recoveryKey: "ABCDE-FGHIJ-KLMNO-PQRST",
    });
  const repository = new FileDesktopHistoryRepository({
    root,
    actorId: "desktop-crash",
    profileId: "crash-profile",
    cryptoProfile: encryption ? ProfileCryptoService.createPlain("crash-profile") : crypto ?? undefined,
    onFailPoint: (value) => crash(reset ? value.replace("rotation-", "reset-") : value),
  });
  // Bootstrap is not part of the interrupted operation.
  await repository.open();
  await repository.transact([
    {
      type: "add",
      item: {
        id: "baseline",
        timestamp: 1,
        type: "text",
        content: "baseline-readable",
        isPinned: false,
        source: "desktop",
      },
    },
  ]);
  if (point === "before-retention" || point === "after-retention") {
    await repository.transact([
      { type: "set-pinned", id: "baseline", isPinned: true },
    ]);
    await repository.transact([
      { type: "set-pinned", id: "baseline", isPinned: false },
    ]);
  }
  armed = true;
  if (encryption) {
    await repository.enableEncryption("new-passphrase", "ABCDE-FGHIJ-KLMNO-PQRST", new MemoryWindowsKeyStore(new Uint8Array(32).fill(91)));
    throw new Error(`Encryption did not reach ${point}`);
  }
  if (reset && crypto) {
    crypto.lock();
    await repository.resetPassphrase("abcde fghij klmno pqrst", "new-passphrase");
    throw new Error(`Reset did not reach ${point}`);
  }
  if (rotation) {
    await repository.rotatePassphrase("old-passphrase", "new-passphrase");
    throw new Error(`Rotation did not reach ${point}`);
  }
  if (encryptedMailbox && crypto) {
    // Sealed offline records of an encrypted profile, with encrypted bodies.
    const operations = await Promise.all(
      [1, 2, 3].map(async (index) => {
        const plain = operation(index);
        return {
          ...plain,
          encryptedBody: await crypto.encryptSyncBody({
            kind: plain.kind,
            targetId: plain.targetId,
            body: Reflect.get(plain.encryptedBody, "body"),
          }),
        };
      }),
    );
    const writer = createMailboxWriter({
      profileRoot: root,
      profileId: "crash-profile",
      mode: "encrypted",
      publicKey: await crypto.mailboxSealingPublicKey(),
      quotaBytes: 1 << 20,
    });
    await writer.write(operations);
    await drainMailbox({
      profileRoot: root,
      batchSize: 1,
      decodeEnvelope: (bytes, id) =>
        crypto.decodeMailbox(bytes, "mailbox-operation", id),
      openSealed: (bytes) => crypto.openSealedMailbox(bytes),
      apply: async (batch) => {
        await repository.applyOperations(batch);
      },
      acknowledge: async (actorId, vector) => {
        await repository.persistMailboxAcknowledgement(actorId, vector);
      },
      onDrainPoint: (stage) => crash(`encrypted-mailbox-${stage}`),
    });
    throw new Error(`Encrypted mailbox did not reach ${point}`);
  }
  if (point.startsWith("mailbox-")) {
    const writer = createMailboxWriter({
      profileRoot: root,
      profileId: "crash-profile",
      mode: "plain",
      quotaBytes: 1 << 20,
    });
    await writer.write([operation(1), operation(2), operation(3)]);
    await drainMailbox({
      profileRoot: root,
      batchSize: 1,
      decodeEnvelope: async (bytes) =>
        JSON.parse(new TextDecoder().decode(bytes)),
      openSealed: async () => {
        throw new Error("Unexpected sealed record");
      },
      apply: async (operations) => {
        await repository.applyOperations(operations);
      },
      acknowledge: async (actorId, vector) => {
        await repository.persistMailboxAcknowledgement(actorId, vector);
      },
      onDrainPoint: (stage) => crash(`mailbox-${stage}`),
    });
    throw new Error(`Mailbox did not reach ${point}`);
  }
  if (point === "sync-before-ack") {
    const protector = createSecretProtector(process.platform);
    const service = createDesktopSyncService({
      profileRoot: root,
      configDir,
      // Match the real host's native socket transport and secret protection.
      platform: process.platform,
      protector,
      actorId: "desktop-crash",
      profileId: () => "crash-profile",
      repository: () => repository,
      crypto: () => null,
      isLocked: () => false,
      drainIntervalMs: 60_000,
      applyRemote: async (operations) => {
        await repository.applyOperations(operations);
      },
      onPushCommitted: () => crash(point),
    });
    await service.start();
    // A private stdin pipe closes automatically when this driver is SIGKILLed;
    // the orphaned native host then observes EOF and exits without a kill hook.
    const relay = await createNativeHostClient(configDir);
    await relay.waitFor((message) => message.type === "STATUS" && message.status.desktop === "live", "live crash link", { timeoutMs: 10_000 });
    await relay.forward({
      protocolVersion: 1,
      id: "crash-push",
      type: "PUSH_OPERATIONS",
      operations: [operation(1)],
    });
    throw new Error(`Sync did not reach ${point}`);
  }
  await repository.applyOperations([operation(1)]);
  throw new Error(`Repository did not reach ${point}`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
