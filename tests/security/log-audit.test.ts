// @vitest-environment node
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { format } from "node:util";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { ProfileCryptoService, MemoryWindowsKeyStore } from "../../src-electron/crypto/profile-crypto";
import { createPairingService } from "../../src-electron/crypto/pairing-service";
import { createDiagnosticsService } from "../../src-electron/diagnostics/diagnostics-service";
import { createInitialProfile, generateRecoveryKey } from "../../src-electron/install/first-run";
import { migrateLegacyHistory, legacyHistoryPath } from "../../src-electron/install/profile-migration";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import { createDesktopSyncService } from "../../src-electron/sync/desktop-sync-service";
import { createSecretProtector } from "../../src-electron/sync/desktop-endpoint";
import type { DesktopSyncService } from "../../src-electron/sync/desktop-sync-service";
import { createMailboxWriter, drainMailbox, listIncomingRecords } from "../../src-electron/sync/mailbox";
import { createNativeHostClient, encodeHostFrame, type NativeHostClient } from "../helpers/native-host-client";
import { createKeySessionRequest, exportPublicKey, generateIdentityKeyPair, importIdentityPublicKey, openKeySessionReply } from "../../src/shared/key-handoff";
import type { SyncOperation } from "../../src/shared/sync-contracts";
import { parseNativeMessage } from "../../src/shared/native-protocol";
import { ISOLATED_NATIVE_HOST_CONFIG_DIR } from "../setup/isolate-native-host";

const sourceRoot = fileURLToPath(new URL("../../", import.meta.url));
// Reviewed callsites: electron-main startup/shutdown, app-runtime overlay and watcher.
const allowedCalls: Record<string, number> = {
  "src-electron/electron-main.ts:console.error": 2,
  "src-electron/runtime/app-runtime.ts:console.error": 2,
};
// Rust logging and protocol privacy are exercised through the real process below.
const allowedStreams: Record<string, number> = {};

function staticCode(expression: ts.Expression): boolean {
  return ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression) ||
    (ts.isConditionalExpression(expression) && staticCode(expression.whenTrue) && staticCode(expression.whenFalse));
}

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const pathname = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(pathname);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [pathname] : [];
  }));
  return nested.flat();
}

function operation(content: string, id: string): SyncOperation {
  return {
    schemaVersion: 1, operationId: id, actorId: "browser-a",
    clock: { wallTime: 123, counter: 0, actorId: "browser-a" }, kind: "clip-upsert", targetId: `clip-${id}`,
    encryptedBody: { mode: "none", body: { content } },
  } as SyncOperation;
}

function assertNoSecrets(output: string[], secrets: string[]): void {
  const text = output.join("\n");
  for (const secret of secrets) {
    const escaped = JSON.stringify(secret).slice(1, -1);
    expect(text, `console/stdout/stderr exposed a protected sentinel`).not.toContain(secret);
    expect(text, `console/stdout/stderr exposed an escaped protected sentinel`).not.toContain(escaped);
  }
}

describe("desktop logging privacy gate", () => {
  it("logs only approved static codes at every console and stdout/stderr use in desktop TypeScript sources", async () => {
    const callsites: Record<string, number> = {};
    const streams: Record<string, number> = {};
    for (const directory of ["src-electron"]) {
      for (const file of await sourceFiles(join(sourceRoot, directory))) {
        const source = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest, true);
        const visit = (node: ts.Node): void => {
          if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
              ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "console" &&
              ["log", "error", "warn"].includes(node.expression.name.text)) {
            const location = `${relative(sourceRoot, file).replaceAll("\\", "/")}:console.${node.expression.name.text}`;
            callsites[location] = (callsites[location] ?? 0) + 1;
            expect(allowedCalls[location], `Unreviewed logging callsite: ${location}`).toBeDefined();
            expect(node.arguments.length, `No payload arguments: ${location}`).toBe(1);
            for (const argument of node.arguments) expect(staticCode(argument), `Non-static console argument: ${location}`).toBe(true);
            // The reviewed call is complete; its `console` identifier is not an alias.
            for (const argument of node.arguments) ts.forEachChild(argument, visit);
            return;
          }
          // Any other use of `console` (aliases, computed access, other methods) is unreviewed.
          if (ts.isIdentifier(node) && node.text === "console") {
            expect.fail(`Unreviewed console use: ${relative(sourceRoot, file).replaceAll("\\", "/")}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
          }
          if (
            ts.isPropertyAccessExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "process" &&
            (node.name.text === "stdout" || node.name.text === "stderr")
          ) {
            const location = `${relative(sourceRoot, file).replaceAll("\\", "/")}:process.${node.name.text}`;
            streams[location] = (streams[location] ?? 0) + 1;
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
    }
    expect(callsites).toEqual(allowedCalls);
    expect(streams).toEqual(allowedStreams);
  });

  it("never sends lifecycle secrets to console, stdout or stderr across main services and native host", async () => {
    const root = await mkdtemp(join(tmpdir(), "kb-log-audit-"));
    const previousConfig = process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR;
    process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR = join(root, "native-config");
    const output: string[] = [];
    const spies = (["log", "error", "warn", "info", "debug", "trace", "dir", "dirxml", "table",
      "assert", "clear", "count", "countReset", "group", "groupCollapsed", "groupEnd", "time", "timeEnd", "timeLog"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...arguments_: unknown[]) => { output.push(format(...arguments_)); }),
    );
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      output.push(Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : chunk);
      return true;
    });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      output.push(Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString("utf8") : chunk);
      return true;
    });
    let repository: FileDesktopHistoryRepository | undefined;
    let relay: NativeHostClient | undefined;
    let sync: DesktopSyncService | undefined;
    try {
      // Positive control: both sink families are intercepted.
      console.warn("audit-control-console");
      process.stdout.write("audit-control-stream");
      expect(output).toContain("audit-control-console");
      expect(output).toContain("audit-control-stream");
      expect(() => assertNoSecrets([`escaped ${JSON.stringify("private-\npreview")}`], ["private-\npreview"])).toThrow();
      const token = randomBytes(12).toString("hex");
      const content = `clipboard-${token}`;
      const passphrase = `passphrase-${token}`;
      const wrongPassphrase = `wrong-passphrase-${token}`;
      const rotatedPassphrase = `rotated-passphrase-${token}`;
      const preview = `preview-"${token}\nend`;
      const recoveryKey = generateRecoveryKey();
      const domain = `source-${token}.example`;
      const decryptedBody = `decrypted-body-${token}`;
      const keyStore = new MemoryWindowsKeyStore();
      const crypto = new ProfileCryptoService({ keyStore });
      await crypto.createEncryptedProfile({ profileId: "profile-a", passphrase, recoveryKey });
      const masterKey = crypto.exportMasterKeyForHandoff();
      const profileRoot = join(root, "profile");
      repository = new FileDesktopHistoryRepository({ root: profileRoot, actorId: "desktop-a", cryptoProfile: crypto });
      await repository.open();
      const added = await repository.transact([{ type: "add", item: {
        id: `clip-${token}`, content, timestamp: 123, type: "text", isPinned: false, source: "desktop",
        sourceContext: { domain, pageTitle: preview },
      } }]);
      expect((await repository.getPayload(`clip-${token}`))?.content).toBe(content);
      const encrypted = await crypto.encryptSyncBody({ kind: "clip-upsert", targetId: `clip-sync-${token}`, body: { content: decryptedBody } });
      const syncOp: SyncOperation = { ...added.operations[0]!, operationId: `sync-${token}`, encryptedBody: encrypted };
      crypto.lock();
      expect(await crypto.unlockWithPassphrase(wrongPassphrase)).toMatchObject({ success: false });
      expect(await crypto.unlockWithRecoveryKey(recoveryKey)).toMatchObject({ success: true });
      await repository.rotatePassphrase(passphrase, rotatedPassphrase);
      crypto.lock();
      expect(await crypto.unlockWithPassphrase(rotatedPassphrase)).toMatchObject({ success: true });

      const identity = await generateIdentityKeyPair();
      const pairing = createPairingService({ directory: join(root, "pairing"), keyStore,
        profileId: () => crypto.profileId, isEncrypted: () => true, isLocked: () => crypto.locked,
        exportMasterKey: () => crypto.exportMasterKeyForHandoff(),
      });
      const { code } = await pairing.startPairing();
      const browserIdentityKey = await exportPublicKey(identity.publicKey);
      const pending = await pairing.handlePairRequest({ browserIdentityKey, browserLabel: "Chrome", pairingCode: code });
      expect(pending.status).toBe("pending");
      await pairing.approve(pending.pairingId!);
      const approved = await pairing.handlePairRequest({ browserIdentityKey, browserLabel: "Chrome", pairingCode: code });
      expect(approved.status).toBe("approved");
      const handoff = await createKeySessionRequest({ profileId: crypto.profileId, pairingId: pending.pairingId!, identityPrivateKey: identity.privateKey });
      const reply = await pairing.handleKeySession(handoff.request);
      expect(reply.ok).toBe(true);
      if (reply.ok) expect(await openKeySessionReply({ request: handoff.request, reply: reply.reply,
        ephemeralPrivateKey: handoff.ephemeralPrivateKey, desktopIdentityKey: await importIdentityPublicKey(approved.desktopIdentityKey!),
        now: Date.now(),
      })).toEqual(masterKey);
      await pairing.revoke(pending.pairingId!);
      expect(await pairing.handleKeySession(handoff.request)).toMatchObject({ ok: false, code: "NOT_PAIRED" });

      sync = createDesktopSyncService({ profileRoot, configDir: join(root, "config"), platform: process.platform,
        protector: createSecretProtector(process.platform), actorId: "desktop-a", profileId: () => crypto.profileId,
        repository: () => repository!, crypto: () => crypto, isLocked: () => crypto.locked,
        applyRemote: async (operations) => { await repository!.applyOperations(operations); },
        pairing,
        drainIntervalMs: 60_000,
      });
      await sync.start();
      relay = await createNativeHostClient(join(root, "config"), { hello: {
        protocolVersion: 1, id: "hello-0001", type: "HELLO", client: { kind: "chrome" },
        profile: { profileId: crypto.profileId, mode: "encrypted" },
      } });
      await relay.waitFor((message) => message.type === "STATUS" && message.status.desktop === "live", "live audit link", { timeoutMs: 10_000 });
      expect(relay.state()).toBe("live");
      expect(await relay.forward({ protocolVersion: 1, type: "PULL_OPERATIONS", id: "pull-00001", since: {}, limit: 10 }))
        .toMatchObject({ type: "ERROR", error: { code: "NOT_PAIRED" } });
      const fresh = await pairing.startPairing();
      const pendingAgain = await pairing.handlePairRequest({ browserIdentityKey, browserLabel: "Chrome", pairingCode: fresh.code });
      await pairing.approve(pendingAgain.pairingId!);
      const session = await createKeySessionRequest({ profileId: crypto.profileId, pairingId: pendingAgain.pairingId!, identityPrivateKey: identity.privateKey });
      expect(await relay.forward({ protocolVersion: 1, type: "OPEN_KEY_SESSION", id: "session-0001", session: session.request }))
        .toMatchObject({ type: "OPEN_KEY_SESSION" });
      expect(await relay.forward({ protocolVersion: 1, type: "PULL_OPERATIONS", id: "pull-00002", since: {}, limit: 10 }))
        .toMatchObject({ type: "PUSH_OPERATIONS" });
      expect(await relay.forward({ protocolVersion: 1, type: "PUSH_OPERATIONS", id: "push-00001", operations: [added.operations[0]!] }))
        .toMatchObject({ type: "ACK" });
      const plaintext = operation(decryptedBody, "plain-0001");
      expect(await relay.forward({ protocolVersion: 1, id: "push-00002", type: "PUSH_OPERATIONS", operations: [plaintext] }))
        .toMatchObject({ type: "ERROR", error: { code: "PLAINTEXT_IN_ENCRYPTED_PROFILE" } });
      expect(await relay.forward({ protocolVersion: 1, id: "pull-guard", type: "PULL_OPERATIONS", since: {}, limit: 10 }))
        .toMatchObject({ type: "PUSH_OPERATIONS" });
      await relay.write(Buffer.from([1, 0, 0, 0, 123])); // malformed JSON frame
      await relay.write(encodeHostFrame({ protocolVersion: 1, id: "bad-000001", type: "PUSH_OPERATIONS", operations: [{ ...plaintext, kind: domain }] }));
      await relay.write(encodeHostFrame({ unexpected: content, preview, domain }));
      await relay.forward({ protocolVersion: 1, id: "diag-audit", type: "DIAGNOSTICS" });
      expect(relay.messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "STATUS" }),
        expect.objectContaining({ type: "ERROR", error: expect.objectContaining({ code: "PLAINTEXT_IN_ENCRYPTED_PROFILE" }) }),
        expect.objectContaining({ type: "ERROR", error: expect.objectContaining({ code: "MALFORMED_JSON" }) }),
      ]));
      expect(await relay.close()).toEqual({ code: 0, signal: null });
      expect(Buffer.concat(relay.stderr).toString("utf8")).toBe("");
      for (const message of relay.messages) {
        expect(parseNativeMessage(message, "to-browser", { requireEncryptedBodies: true })).toMatchObject({ ok: true });
      }
      // Include the actual child streams: parent-process spies cannot see them.
      output.push(Buffer.concat(relay.stdout).toString("utf8"), Buffer.concat(relay.stderr).toString("utf8"));
      relay = undefined;
      await sync.stop(); sync = undefined;

      const offline = createMailboxWriter({ profileRoot, profileId: crypto.profileId, mode: "encrypted",
        publicKey: await crypto.mailboxSealingPublicKey(), quotaBytes: 1024 * 1024 });
      await offline.write([syncOp]);
      expect(await listIncomingRecords(profileRoot)).toHaveLength(1);
      const invalid = join(profileRoot, "mailbox", "incoming", "broken.json");
      await mkdir(join(profileRoot, "mailbox", "incoming"), { recursive: true });
      await writeFile(invalid, `{ "${domain}": "${content}"`);
      const drained = await drainMailbox({ profileRoot,
        decodeEnvelope: (bytes, id) => crypto.decodeMailbox(bytes, "mailbox-operation", id),
        openSealed: (bytes) => crypto.openSealedMailbox(bytes),
        apply: async (operations) => { await repository!.applyOperations(operations); },
        acknowledge: async (actorId, vector) => { await repository!.persistMailboxAcknowledgement(actorId, vector); },
      });
      expect(drained.deadLettered).toBeGreaterThan(0);

      const diagnostics = createDiagnosticsService({ version: "test", platform: "linux", arch: "x64", sources: {
        watcher: () => ({ running: true, content, preview, domain }),
        crypto: () => ({ mode: "encrypted", passphrase, recoveryKey }), sync: () => "offline",
        shortcuts: () => ({ content }), settings: () => ({ decryptedBody }),
      } });
      diagnostics.record({ code: "CAPTURE_OK", content, preview, passphrase, domain, decryptedBody });
      const exported = await diagnostics.export();
      assertNoSecrets([exported], [content, preview, passphrase, domain, decryptedBody]);
      const onboarding = join(root, "onboarding");
      await createInitialProfile({ userData: onboarding, keyStore: () => keyStore,
        choice: { mode: "encrypted", passphrase, recoveryKey } });
      await expect(createInitialProfile({ userData: onboarding, keyStore: () => keyStore,
        choice: { mode: "encrypted", passphrase, recoveryKey } })).rejects.toThrow("PROFILE_EXISTS");
      const legacy = legacyHistoryPath(root);
      await mkdir(join(root, ".clipboard-manager"), { recursive: true });
      await writeFile(legacy, `{ "${domain}": "${content}"`);
      expect(await migrateLegacyHistory({ homeDir: root, importItems: async () => { throw new Error(decryptedBody); } })).toMatchObject({ status: "failed" });
      await writeFile(legacy, JSON.stringify([{ id: "legacy", content, timestamp: 1, type: "text", isPinned: false, source: "extension" }]));
      expect(await migrateLegacyHistory({ homeDir: root, importItems: async () => { throw new Error(decryptedBody); } })).toMatchObject({ status: "failed", code: "IMPORT_FAILED" });
      await repository.close();
      repository = undefined;
      assertNoSecrets(output, [content, preview, passphrase, wrongPassphrase, rotatedPassphrase, recoveryKey, domain,
        decryptedBody, Buffer.from(masterKey).toString("hex"), Buffer.from(masterKey).toString("base64"),
        Buffer.from(masterKey).toString("base64url")]);
    } finally {
      await relay?.close();
      await sync?.stop();
      await repository?.close();
      spies.forEach((spy) => spy.mockRestore());
      stdout.mockRestore(); stderr.mockRestore();
      await rm(root, { recursive: true, force: true });
      process.env.CLIPBOARD_NATIVE_HOST_CONFIG_DIR = previousConfig ?? ISOLATED_NATIVE_HOST_CONFIG_DIR;
    }
  });
});
