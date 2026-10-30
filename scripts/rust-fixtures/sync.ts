import { strict as assert } from "node:assert";
import crypto, { createECDH, createDecipheriv, webcrypto } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as endpoint from "../../src-electron/sync/desktop-endpoint";
import * as link from "../../src-electron/sync/desktop-link";
import * as native from "../../src/shared/native-protocol";
import * as sync from "../../src/shared/sync-contracts";
import * as handoff from "../../src/shared/key-handoff";
import { createPairingService } from "../../src-electron/crypto/pairing-service";
import { MemoryWindowsKeyStore } from "../../src-electron/crypto/windows-key-store";

const fixtureRoot = fileURLToPath(
  new URL("../../src-tauri/fixtures/", import.meta.url),
);
const saveJson = async (file: string, value: unknown) =>
  writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

export async function generateSync(
  outputRoot: string,
  options: { check?: boolean } = {},
): Promise<void> {
  await generateSyncEndpoint(outputRoot);
  await generateSyncLink(outputRoot);
  await generatePairing(outputRoot, options);
}

export async function generateSyncEndpoint(outputRoot: string): Promise<void> {
  const output = path.join(outputRoot, "sync-endpoint");
  await mkdir(output, { recursive: true });
  const cases = [
    {
      platform: "linux",
      configDir: "/fixture/cfg",
      profileRoot: "/fixture/Profile/../profile",
    },
    {
      platform: "linux",
      configDir: "/fixture/cfg",
      profileRoot: "/fixture/PROFILE",
    },
    {
      platform: "linux",
      configDir: "/fixture/cfg",
      profileRoot: "/fixture/è-😀",
    },
    {
      platform: "win32",
      configDir: "/fixture/cfg",
      profileRoot: "/fixture/profile",
    },
  ] as const;
  await saveJson(
    path.join(output, "endpoints.json"),
    cases.map((input) => ({
      ...input,
      endpoint: endpoint.desktopLinkEndpoint(input),
    })),
  );
  const configs = [
    { platform: "linux", env: {}, homeDir: "/fixture/home" },
    {
      platform: "linux",
      env: { CLIPBOARD_NATIVE_HOST_CONFIG_DIR: "/fixture/config/../override" },
      homeDir: "/fixture/home",
    },
    { platform: "win32", env: {}, homeDir: "/fixture/home" },
    {
      platform: "win32",
      env: { LOCALAPPDATA: "/fixture/local" },
      homeDir: "/fixture/home",
    },
  ] as const;
  await saveJson(
    path.join(output, "config-directories.json"),
    configs.map((input) => ({
      ...input,
      directory: endpoint.nativeHostConfigDir(input),
    })),
  );
  const temporary = await mkdtemp(
    path.join(tmpdir(), "sync-endpoint-fixture-"),
  );
  try {
    const plain = {
      schemaVersion: 1,
      profileId: "fixture-profile",
      profileRoot: "/fixture/profile",
      profileMode: "plain",
      endpoint: "/fixture/cfg/desktop-fixture.sock",
      mailboxQuotaBytes: endpoint.MAILBOX_QUOTA_BYTES,
    } as const;
    await endpoint.writeDesktopEndpoint(temporary, plain);
    await cp(
      path.join(temporary, endpoint.DESKTOP_ENDPOINT_FILE),
      path.join(output, "plain.json"),
    );
    const encrypted = {
      schemaVersion: 1,
      profileId: plain.profileId,
      profileRoot: plain.profileRoot,
      profileMode: "encrypted",
      endpoint: plain.endpoint,
      mailboxPublicKey: Buffer.alloc(32, 7).toString("base64url"),
      mailboxQuotaBytes: plain.mailboxQuotaBytes,
    } as const;
    await endpoint.writeDesktopEndpoint(temporary, encrypted);
    await cp(
      path.join(temporary, endpoint.DESKTOP_ENDPOINT_FILE),
      path.join(output, "encrypted.json"),
    );
    await endpoint.writeLinkSecret(
      temporary,
      Uint8Array.from({ length: 32 }, (_, i) => i),
      endpoint.createSecretProtector("linux"),
    );
    await cp(
      path.join(temporary, endpoint.DESKTOP_LINK_SECRET_FILE),
      path.join(output, "desktop-link.secret"),
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function generateSyncLink(outputRoot: string): Promise<void> {
  const output = path.join(outputRoot, "sync-link");
  await mkdir(output, { recursive: true });
  const secret = Uint8Array.from({ length: 32 }, (_, i) => i);
  const serverNonce = Buffer.alloc(32, 2).toString("base64url");
  const clientNonce = Buffer.alloc(32, 3).toString("base64url");
  await saveJson(path.join(output, "proofs.json"), {
    secret: Buffer.from(secret).toString("base64url"),
    serverNonce,
    clientNonce,
    clientProof: link.linkProof(secret, "client", serverNonce, clientNonce),
    serverProof: link.linkProof(secret, "server", serverNonce, clientNonce),
  });
  const message = {
    link: 1,
    type: "request",
    requestId: "request-0001",
    deadline: 1_000_001,
    message: {
      protocolVersion: 1,
      id: "pull-000001",
      type: "PULL_OPERATIONS",
      since: {},
      limit: 1,
    },
  };
  const frame = native.encodeNativeFrame(message, link.MAX_LINK_FRAME_BYTES);
  assert(frame);
  await writeFile(path.join(output, "request.frame"), frame);
  const values = [
    { link: 1, type: "challenge", nonce: serverNonce },
    {
      link: 1,
      type: "auth",
      clientNonce,
      proof: link.linkProof(secret, "client", serverNonce, clientNonce),
    },
    {
      link: 1,
      type: "ready",
      proof: link.linkProof(secret, "server", serverNonce, clientNonce),
      profileMode: "plain",
    },
    message,
    { link: 1, type: "response", requestId: "request-0001", message: null },
    { link: 1, type: "event", message: { arbitrary: "é😀\ud800\ufdd0" } },
    { ...message, deadline: -1 },
    { ...message, deadline: 1.5 },
    { ...message, deadline: 9_007_199_254_740_992 },
    { ...message, extra: true },
    { link: 1, type: "auth", clientNonce: "bad", proof: serverNonce },
    { link: 2, type: "event", message: null },
  ];
  await saveJson(
    path.join(output, "messages.json"),
    values.map((input) => ({
      input,
      valid: link.parseLinkMessage(input) !== null,
    })),
  );
  const operation = sync.parseSyncOperation({
    schemaVersion: 1,
    operationId: "operation-fixture",
    actorId: "browser-fixture",
    clock: { wallTime: 42.5, counter: 0, actorId: "browser-fixture" },
    kind: "clip-upsert",
    targetId: "fixture-clip",
    encryptedBody: {
      mode: "none",
      body: {
        item: {
          id: "fixture-clip",
          type: "text",
          content: "Fixture è 😀",
          timestamp: 42.5,
          isPinned: false,
          source: "extension",
        },
      },
    },
  });
  assert(operation);
  await saveJson(path.join(output, "operations.json"), [operation]);
  // Operation HLCs accept fractional time, but the frozen native protocol's
  // revision vectors require safe integers. Keep both domains covered; real
  // Date.now()-based live transfers use the integer-clock fixture.
  const wireOperation = sync.parseSyncOperation({
    ...operation,
    clock: { ...operation.clock, wallTime: 42 },
  });
  assert(wireOperation);
  await saveJson(path.join(output, "wire-operations.json"), [wireOperation]);
  const numericDomains = [operation, wireOperation].map((candidate) => {
    const ack = {
      protocolVersion: 1,
      id: "ack-domain-01",
      type: "ACK",
      ack: {
        actorId: candidate.actorId,
        vector: {
          [candidate.actorId]: {
            wallTime: candidate.clock.wallTime,
            counter: candidate.clock.counter,
          },
        },
        operationIds: [candidate.operationId],
      },
    };
    return {
      operation: candidate,
      operationAccepted: sync.parseSyncOperation(candidate) !== null,
      ack,
      ackAccepted: native.parseNativeMessage(ack, "to-browser").ok,
    };
  });
  assert.deepEqual(
    numericDomains.map(({ operationAccepted, ackAccepted }) => ({
      operationAccepted,
      ackAccepted,
    })),
    [
      { operationAccepted: true, ackAccepted: false },
      { operationAccepted: true, ackAccepted: true },
    ],
  );
  await saveJson(path.join(output, "numeric-domains.json"), numericDomains);
}

/** Fixture-process-only adapters supply fixed entropy, IDs and P-256 inputs.
 * The real TS service constructs/signs/wraps/persists every output. Production
 * ephemeral keys remain nonextractable; their synthetic input DER is recorded
 * separately. Randomized ECDSA signatures are frozen and verified on --check.
 */
export async function generatePairing(
  outputRoot: string,
  options: { check?: boolean } = {},
): Promise<void> {
  const output = path.join(outputRoot, "pairing");
  if (options.check) {
    await verifyFrozenPairing(path.join(fixtureRoot, "pairing"));
    await cp(path.join(fixtureRoot, "pairing"), output, { recursive: true });
    return;
  }
  await mkdir(output, { recursive: true });
  let randomCursor = 0,
    idCursor = 0,
    keyCursor = 0;
  const random = (n: number) =>
    Uint8Array.from({ length: n }, () => (17 + randomCursor++) & 255);
  const originalRandom = crypto.randomBytes;
  const originalId = crypto.randomUUID;
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const ephemeralInputs: string[] = [];
  crypto.randomBytes = ((n: number) =>
    Buffer.from(random(n))) as typeof crypto.randomBytes;
  crypto.randomUUID = () =>
    `00000000-0000-4000-8000-${String(++idCursor).padStart(12, "0")}`;
  syncBuiltinESMExports();
  const subtle = new Proxy(webcrypto.subtle, {
    get(target, property) {
      if (property === "generateKey")
        return async (
          algorithm: EcKeyGenParams,
          extractable: boolean,
          usages: KeyUsage[],
        ) => {
          if (algorithm.name !== "ECDSA" && algorithm.name !== "ECDH")
            return target.generateKey(algorithm, extractable, usages);
          const d = Buffer.alloc(32, ++keyCursor);
          const ecdh = createECDH("prime256v1");
          ecdh.setPrivateKey(d);
          const point = ecdh.getPublicKey(undefined, "uncompressed");
          const publicJwk = {
            kty: "EC",
            crv: "P-256",
            x: point.subarray(1, 33).toString("base64url"),
            y: point.subarray(33).toString("base64url"),
          };
          const privateJwk = { ...publicJwk, d: d.toString("base64url") };
          const privateUsages = usages.filter(
            (u) => u === "sign" || u === "deriveBits",
          );
          const privateKey = await target.importKey(
            "jwk",
            privateJwk,
            algorithm,
            extractable,
            privateUsages,
          );
          const publicKey = await target.importKey(
            "jwk",
            publicJwk,
            algorithm,
            true,
            usages.filter((u) => u === "verify"),
          );
          if (algorithm.name === "ECDH") {
            const fixtureInput = await target.importKey(
              "jwk",
              privateJwk,
              algorithm,
              true,
              privateUsages,
            );
            ephemeralInputs.push(
              Buffer.from(
                await target.exportKey("pkcs8", fixtureInput),
              ).toString("base64url"),
            );
          }
          return { privateKey, publicKey };
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      subtle,
      getRandomValues: (bytes: Uint8Array) => {
        bytes.set(random(bytes.length));
        return bytes;
      },
      randomUUID: crypto.randomUUID,
    },
  });
  const directory = await mkdtemp(path.join(tmpdir(), "sync-pairing-fixture-"));
  try {
    const service = createPairingService({
      directory,
      keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(4)),
      profileId: () => "fixture-profile",
      exportMasterKey: () => new Uint8Array(32).fill(9),
      isEncrypted: () => true,
      isLocked: () => false,
      now: () => 1_000_000,
    });
    const browser = await handoff.generateIdentityKeyPair(true);
    const browserIdentityKey = await handoff.exportPublicKey(browser.publicKey);
    const code = await service.startPairing();
    const pairRequest = {
      browserIdentityKey,
      browserLabel: "Chrome fixture",
      pairingCode: code.code,
    };
    const pending = await service.handlePairRequest(pairRequest);
    assert(pending.pairingId);
    const pendingState = await service.state();
    await service.approve(pending.pairingId);
    const approved = await service.handlePairRequest(pairRequest);
    const approvedState = await service.state();
    const session = await handoff.createKeySessionRequest({
      profileId: "fixture-profile",
      pairingId: pending.pairingId,
      identityPrivateKey: browser.privateKey,
    });
    const outcome = await service.handleKeySession(session.request);
    assert(outcome.ok);
    const replay = await service.handleKeySession(session.request);
    assert(!replay.ok);
    await cp(
      path.join(directory, "pairing.json"),
      path.join(output, "state.json"),
    );
    await service.revoke(pending.pairingId);
    const revokedState = await service.state();
    const revokedSession = await service.handleKeySession(session.request);
    await cp(
      path.join(directory, "pairing.json"),
      path.join(output, "revoked-state.json"),
    );
    await saveJson(path.join(output, "lifecycle.json"), {
      now: 1_000_000,
      wrappingKey: Buffer.alloc(32, 4).toString("base64url"),
      masterKey: Buffer.alloc(32, 9).toString("base64url"),
      browserIdentityKey,
      browserPrivateKey: Buffer.from(
        await handoff.exportIdentityPrivateKey(browser.privateKey),
      ).toString("base64url"),
      browserEphemeralPrivateKey: ephemeralInputs[0],
      code,
      pairRequest,
      pending,
      pendingState,
      approved,
      approvedState,
      sessionRequest: session.request,
      sessionReply: outcome.reply,
      replay,
      revokedState,
      revokedSession,
    });
  } finally {
    crypto.randomBytes = originalRandom;
    crypto.randomUUID = originalId;
    syncBuiltinESMExports();
    if (originalCrypto)
      Object.defineProperty(globalThis, "crypto", originalCrypto);
    else Reflect.deleteProperty(globalThis, "crypto");
    await rm(directory, { recursive: true, force: true });
  }
}

export async function verifyFrozenPairing(directory: string): Promise<void> {
  const vector = JSON.parse(
    await readFile(path.join(directory, "lifecycle.json"), "utf8"),
  );
  const state = JSON.parse(
    await readFile(path.join(directory, "state.json"), "utf8"),
  );
  const identity = state.identity;
  const bytes = Buffer.from(identity.wrappedPrivateKey, "base64url");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    Buffer.from(vector.wrappingKey, "base64url"),
    bytes.subarray(0, 12),
  );
  cipher.setAAD(
    Buffer.from(`clipboard-manager/pairing/desktop-identity/${identity.id}`),
  );
  cipher.setAuthTag(bytes.subarray(-16));
  const pkcs8 = Buffer.concat([
    cipher.update(bytes.subarray(12, -16)),
    cipher.final(),
  ]);
  try {
    const desktopIdentityKey = await handoff.importIdentityPublicKey(
      identity.publicKey,
    );
    const ephemeralPrivateKey = await globalThis.crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(vector.browserEphemeralPrivateKey, "base64url"),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
    const opened = await handoff.openKeySessionReply({
      request: vector.sessionRequest,
      reply: vector.sessionReply,
      ephemeralPrivateKey,
      desktopIdentityKey,
      now: vector.now,
    });
    assert.deepEqual(
      Buffer.from(opened),
      Buffer.from(vector.masterKey, "base64url"),
    );
    const reply = await handoff.createKeySessionReply({
      request: vector.sessionRequest,
      expectedProfileId: "fixture-profile",
      browserIdentityKey: await handoff.importIdentityPublicKey(
        vector.browserIdentityKey,
      ),
      desktopIdentityPrivateKey: await handoff.importIdentityPrivateKey(pkcs8),
      masterKey: Buffer.from(vector.masterKey, "base64url"),
      replayCache: new handoff.NonceReplayCache(),
      now: vector.now,
    });
    assert.equal(reply.expiresAt, vector.sessionReply.expiresAt);
    const reopened = await handoff.openKeySessionReply({
      request: vector.sessionRequest,
      reply,
      ephemeralPrivateKey,
      desktopIdentityKey,
      now: vector.now,
    });
    assert.deepEqual(
      Buffer.from(reopened),
      Buffer.from(vector.masterKey, "base64url"),
    );
  } finally {
    pkcs8.fill(0);
  }
}
