import { createECDH, createPrivateKey, webcrypto } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createKeySessionRequest,
  createKeySessionReply,
  decodeBase64Url,
  encodeBase64Url,
  exportIdentityPrivateKey,
  exportPublicKey,
  generateIdentityKeyPair,
  identityFingerprint,
  importIdentityPrivateKey,
  importIdentityPublicKey,
  KEY_HANDOFF_TTL_MS,
  NonceReplayCache,
  openKeySessionReply,
  type KeySessionRequest,
  type KeySessionReply,
} from "../../src/shared/key-handoff";

// Node's WebCrypto and the DOM declaration differ only in overload typing.
const realCrypto = webcrypto as unknown as Crypto;
const NOW = 1_700_000_000_000.5;
interface FrozenHandoff {
  now: number;
  masterKey: string;
  browserIdentityPublic: string;
  browserIdentityPrivate: string;
  desktopIdentityPublic: string;
  desktopIdentityPrivate: string;
  browserEphemeralPrivate: string;
  desktopEphemeralPrivate: string;
  browserFingerprint: string;
  desktopFingerprint: string;
  request: KeySessionRequest;
  reply: KeySessionReply;
  requestTranscript: string;
  replyTranscript: string;
  signatureTranscript: string;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid handoff object");
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid handoff string");
  return value;
}
function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error("Invalid handoff number");
  return value;
}
function parseRequest(value: unknown): KeySessionRequest {
  const v = object(value);
  return {
    profileId: string(v.profileId),
    pairingId: string(v.pairingId),
    browserEphemeralKey: string(v.browserEphemeralKey),
    nonce: string(v.nonce),
    browserSignature: string(v.browserSignature),
  };
}
function parseReply(value: unknown): KeySessionReply {
  const v = object(value);
  return {
    desktopEphemeralKey: string(v.desktopEphemeralKey),
    wrappedKey: string(v.wrappedKey),
    signature: string(v.signature),
    expiresAt: number(v.expiresAt),
  };
}
function parseFrozen(value: unknown): FrozenHandoff {
  const v = object(value);
  return {
    now: number(v.now),
    masterKey: string(v.masterKey),
    browserIdentityPublic: string(v.browserIdentityPublic),
    browserIdentityPrivate: string(v.browserIdentityPrivate),
    desktopIdentityPublic: string(v.desktopIdentityPublic),
    desktopIdentityPrivate: string(v.desktopIdentityPrivate),
    browserEphemeralPrivate: string(v.browserEphemeralPrivate),
    desktopEphemeralPrivate: string(v.desktopEphemeralPrivate),
    browserFingerprint: string(v.browserFingerprint),
    desktopFingerprint: string(v.desktopFingerprint),
    request: parseRequest(v.request),
    reply: parseReply(v.reply),
    requestTranscript: string(v.requestTranscript),
    replyTranscript: string(v.replyTranscript),
    signatureTranscript: string(v.signatureTranscript),
  };
}
async function fixedPair(
  scalar: number,
  name: "ECDSA" | "ECDH",
  extractable: boolean,
): Promise<{ pair: CryptoKeyPair; privateDer: Uint8Array }> {
  const d = Buffer.alloc(32, scalar);
  const ec = createECDH("prime256v1");
  ec.setPrivateKey(d);
  const publicBytes = ec.getPublicKey(undefined, "uncompressed");
  const privateKey = createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: d.toString("base64url"),
      x: publicBytes.subarray(1, 33).toString("base64url"),
      y: publicBytes.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
  const privateDer = new Uint8Array(
    privateKey.export({ format: "der", type: "pkcs8" }),
  );
  const algorithm = { name, namedCurve: "P-256" };
  const privateImported = await realCrypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(privateDer),
    algorithm,
    extractable,
    name === "ECDSA" ? ["sign"] : ["deriveBits"],
  );
  const publicImported = await realCrypto.subtle.importKey(
    "raw",
    new Uint8Array(publicBytes),
    algorithm,
    true,
    name === "ECDSA" ? ["verify"] : [],
  );
  return {
    pair: { privateKey: privateImported, publicKey: publicImported },
    privateDer,
  };
}
function bufferBytes(source: BufferSource): Uint8Array {
  return source instanceof ArrayBuffer
    ? new Uint8Array(source)
    : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}
async function produceFrozen(): Promise<FrozenHandoff> {
  const browser = await fixedPair(0x11, "ECDSA", true);
  const desktop = await fixedPair(0x22, "ECDSA", true);
  const browserEphemeral = await fixedPair(0x33, "ECDH", false);
  const desktopEphemeral = await fixedPair(0x44, "ECDH", false);
  const identities = [browser.pair, desktop.pair];
  const ephemerals = [browserEphemeral.pair, desktopEphemeral.pair];
  const signInputs: Uint8Array[] = [];
  const encryptInputs: Uint8Array[] = [];
  let randomCounter = 0x51;
  const subtle = new Proxy(realCrypto.subtle, {
    get(target, property) {
      if (property === "generateKey")
        return async (algorithm: AlgorithmIdentifier) => {
          const name =
            typeof algorithm === "string" ? algorithm : algorithm.name;
          const pair = (name === "ECDSA" ? identities : ephemerals).shift();
          if (!pair) throw new Error("Unexpected fixture key generation");
          return pair;
        };
      if (property === "sign")
        return async (
          algorithm: AlgorithmIdentifier | EcdsaParams,
          key: CryptoKey,
          data: BufferSource,
        ) => {
          signInputs.push(bufferBytes(data).slice());
          return target.sign(algorithm, key, data);
        };
      if (property === "encrypt")
        return async (
          algorithm: AlgorithmIdentifier | AesGcmParams,
          key: CryptoKey,
          data: BufferSource,
        ) => {
          if (
            typeof algorithm !== "string" &&
            "additionalData" in algorithm &&
            algorithm.additionalData
          )
            encryptInputs.push(bufferBytes(algorithm.additionalData).slice());
          return target.encrypt(algorithm, key, data);
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const adapter = new Proxy(realCrypto, {
    get(target, property) {
      if (property === "subtle") return subtle;
      if (property === "getRandomValues")
        return (array: Uint8Array) => {
          array.fill(randomCounter++);
          return array;
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    value: adapter,
    configurable: true,
  });
  try {
    const browserIdentity = await generateIdentityKeyPair(true);
    const desktopIdentity = await generateIdentityKeyPair(true);
    const browserIdentityPublic = await exportPublicKey(
      browserIdentity.publicKey,
    );
    const desktopIdentityPublic = await exportPublicKey(
      desktopIdentity.publicKey,
    );
    const session = await createKeySessionRequest({
      profileId: "synthetic-profile-🍃",
      pairingId: "pairing-fixture",
      identityPrivateKey: browserIdentity.privateKey,
    });
    const master = new Uint8Array(32).fill(0x77);
    const reply = await createKeySessionReply({
      request: session.request,
      expectedProfileId: session.request.profileId,
      browserIdentityKey: browserIdentity.publicKey,
      desktopIdentityPrivateKey: desktopIdentity.privateKey,
      masterKey: master,
      replayCache: new NonceReplayCache(),
      now: NOW,
    });
    const requestTranscript = signInputs[0];
    const signatureTranscript = signInputs[1];
    const replyTranscript = encryptInputs[0];
    if (!requestTranscript || !signatureTranscript || !replyTranscript)
      throw new Error("Missing genuine transcript capture");
    return {
      now: NOW,
      masterKey: encodeBase64Url(master),
      browserIdentityPublic,
      browserIdentityPrivate: encodeBase64Url(
        await exportIdentityPrivateKey(browserIdentity.privateKey),
      ),
      desktopIdentityPublic,
      desktopIdentityPrivate: encodeBase64Url(
        await exportIdentityPrivateKey(desktopIdentity.privateKey),
      ),
      browserEphemeralPrivate: encodeBase64Url(browserEphemeral.privateDer),
      desktopEphemeralPrivate: encodeBase64Url(desktopEphemeral.privateDer),
      browserFingerprint: await identityFingerprint(browserIdentityPublic),
      desktopFingerprint: await identityFingerprint(desktopIdentityPublic),
      request: session.request,
      reply,
      requestTranscript: encodeBase64Url(requestTranscript),
      replyTranscript: encodeBase64Url(replyTranscript),
      signatureTranscript: encodeBase64Url(signatureTranscript),
    };
  } finally {
    if (original) Object.defineProperty(globalThis, "crypto", original);
    else Reflect.deleteProperty(globalThis, "crypto");
  }
}
async function ephemeralPrivate(value: string): Promise<CryptoKey> {
  return realCrypto.subtle.importKey(
    "pkcs8",
    new Uint8Array(decodeBase64Url(value)),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
}
export async function verifyFrozenHandoff(
  frozen: FrozenHandoff,
): Promise<void> {
  const identity = await importIdentityPublicKey(frozen.desktopIdentityPublic);
  const opened = await openKeySessionReply({
    request: frozen.request,
    reply: frozen.reply,
    ephemeralPrivateKey: await ephemeralPrivate(frozen.browserEphemeralPrivate),
    desktopIdentityKey: identity,
    now: frozen.now,
  });
  if (
    encodeBase64Url(opened) !== frozen.masterKey ||
    (await identityFingerprint(frozen.browserIdentityPublic)) !==
      frozen.browserFingerprint ||
    (await identityFingerprint(frozen.desktopIdentityPublic)) !==
      frozen.desktopFingerprint
  )
    throw new Error("Frozen handoff verification failed");
  const browser = await importIdentityPublicKey(frozen.browserIdentityPublic);
  if (
    !(await realCrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      browser,
      new Uint8Array(decodeBase64Url(frozen.request.browserSignature)),
      new Uint8Array(decodeBase64Url(frozen.requestTranscript)),
    ))
  )
    throw new Error("Frozen request signature invalid");
  if (
    !(await realCrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      identity,
      new Uint8Array(decodeBase64Url(frozen.reply.signature)),
      new Uint8Array(decodeBase64Url(frozen.signatureTranscript)),
    ))
  )
    throw new Error("Frozen reply signature invalid");
}
export async function generateHandoff(
  outputRoot: string,
  options: { check?: boolean } = {},
): Promise<void> {
  const filename = fileURLToPath(
    new URL(
      "../../src-tauri/fixtures/key-handoff/frozen.json",
      import.meta.url,
    ),
  );
  let frozen: FrozenHandoff;
  try {
    frozen = parseFrozen(JSON.parse(await readFile(filename, "utf8")));
  } catch (error) {
    if (
      !(error instanceof Error && "code" in error && error.code === "ENOENT") ||
      options.check
    )
      throw error;
    frozen = await produceFrozen();
  }
  await verifyFrozenHandoff(frozen);
  const root = path.join(outputRoot, "key-handoff");
  await mkdir(root, { recursive: true });
  await writeFile(
    path.join(root, "frozen.json"),
    `${JSON.stringify(frozen, null, 2)}\n`,
  );
  for (const [name, value] of [
    ["request.transcript", frozen.requestTranscript],
    ["reply.transcript", frozen.replyTranscript],
    ["signature.transcript", frozen.signatureTranscript],
  ] as const)
    await writeFile(path.join(root, name), decodeBase64Url(value));
  await writeFile(
    path.join(root, "boundaries.json"),
    `${JSON.stringify({ now: frozen.now, expiresAt: frozen.reply.expiresAt, ttlMs: KEY_HANDOFF_TTL_MS, expiredAtBoundary: true, futureSkewMs: 60_000, replayExpiresAtBoundary: true }, null, 2)}\n`,
  );
}
/** Rust reverse-interoperability test writes a new reply for the frozen browser request. */
export async function verifyRustHandoff(filename: string): Promise<void> {
  const source = fileURLToPath(
    new URL(
      "../../src-tauri/fixtures/key-handoff/frozen.json",
      import.meta.url,
    ),
  );
  const frozen = parseFrozen(JSON.parse(await readFile(source, "utf8")));
  const result = object(JSON.parse(await readFile(filename, "utf8")));
  const request = parseRequest(result.request);
  const reply = parseReply(result.reply);
  const opened = await openKeySessionReply({
    request,
    reply,
    ephemeralPrivateKey: await ephemeralPrivate(frozen.browserEphemeralPrivate),
    desktopIdentityKey: await importIdentityPublicKey(
      frozen.desktopIdentityPublic,
    ),
    now: frozen.now,
  });
  if (encodeBase64Url(opened) !== frozen.masterKey)
    throw new Error("TS could not open Rust handoff");
  const message = string(result.message);
  const signature = string(result.signature);
  if (
    !(await realCrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      await importIdentityPublicKey(frozen.desktopIdentityPublic),
      new Uint8Array(decodeBase64Url(signature)),
      new TextEncoder().encode(message),
    ))
  )
    throw new Error("TS could not verify Rust P1363 signature");
  const generatedPublic = await importIdentityPublicKey(
    string(result.identityPublic),
  );
  const generatedPrivate = await importIdentityPrivateKey(
    new Uint8Array(decodeBase64Url(string(result.identityPrivate))),
  );
  const crossSignature = await realCrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    generatedPrivate,
    new TextEncoder().encode(message),
  );
  if (
    !(await realCrypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      generatedPublic,
      crossSignature,
      new TextEncoder().encode(message),
    ))
  )
    throw new Error("TS could not import Rust SPKI/PKCS8 identity");
}
