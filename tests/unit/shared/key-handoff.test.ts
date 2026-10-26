// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  createKeySessionReply,
  createKeySessionRequest,
  decodeBase64Url,
  exportPublicKey,
  generateIdentityKeyPair,
  generatePairingCode,
  identityFingerprint,
  KEY_HANDOFF_TTL_MS,
  NonceReplayCache,
  openKeySessionReply,
  pairingCodesEqual,
  type KeySessionReply,
  type KeySessionRequest,
} from "../../../src/shared/key-handoff";

const profileMasterKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
const NOW = 1_700_000_000_000;

async function parties() {
  const browser = await generateIdentityKeyPair();
  const desktop = await generateIdentityKeyPair();
  return { browser, desktop, replayCache: new NonceReplayCache() };
}

async function runKeyHandoff(overrides: { now?: number } = {}) {
  const { browser, desktop, replayCache } = await parties();
  const { request, ephemeralPrivateKey } = await createKeySessionRequest({
    profileId: "profile-1",
    pairingId: "pairing-0001",
    identityPrivateKey: browser.privateKey,
  });
  const reply = await createKeySessionReply({
    request,
    expectedProfileId: "profile-1",
    browserIdentityKey: browser.publicKey,
    desktopIdentityPrivateKey: desktop.privateKey,
    masterKey: profileMasterKey,
    replayCache,
    now: overrides.now ?? NOW,
  });
  return { browser, desktop, replayCache, request, reply, ephemeralPrivateKey };
}

type Transcript = Awaited<ReturnType<typeof runKeyHandoff>>;

function browserDecrypt(transcript: Transcript, reply: KeySessionReply = transcript.reply, now = NOW) {
  return openKeySessionReply({
    request: transcript.request,
    reply,
    ephemeralPrivateKey: transcript.ephemeralPrivateKey,
    desktopIdentityKey: transcript.desktop.publicKey,
    now,
  });
}

/** Everything the relay sees is public: it can only bring its own ECDH key. */
async function relayAttemptDecrypt(transcript: Transcript): Promise<Uint8Array> {
  const relayEphemeral = await globalThis.crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  return openKeySessionReply({
    request: transcript.request,
    reply: transcript.reply,
    ephemeralPrivateKey: relayEphemeral.privateKey,
    desktopIdentityKey: transcript.desktop.publicKey,
    now: NOW,
  });
}

describe("authenticated ECDH key handoff", () => {
  it("prevents the relay from decrypting the wrapped profile key", async () => {
    const transcript = await runKeyHandoff();
    await expect(relayAttemptDecrypt(transcript)).rejects.toThrow();
    expect(await browserDecrypt(transcript)).toEqual(profileMasterKey);
    const wire = JSON.stringify({ request: transcript.request, reply: transcript.reply });
    const raw = Buffer.from(profileMasterKey).toString("base64url");
    expect(wire).not.toContain(raw);
  });

  it("refuses a replayed request", async () => {
    const transcript = await runKeyHandoff();
    await expect(
      createKeySessionReply({
        request: transcript.request,
        expectedProfileId: "profile-1",
        browserIdentityKey: transcript.browser.publicKey,
        desktopIdentityPrivateKey: transcript.desktop.privateKey,
        masterKey: profileMasterKey,
        replayCache: transcript.replayCache,
        now: NOW + 1_000,
      }),
    ).rejects.toMatchObject({ code: "REPLAYED" });
  });

  it("detects relay tampering in either direction", async () => {
    const transcript = await runKeyHandoff();
    const other = await runKeyHandoff();
    // Swapped desktop ephemeral key or wrapped key: the desktop signature breaks.
    await expect(
      browserDecrypt(transcript, { ...transcript.reply, desktopEphemeralKey: other.reply.desktopEphemeralKey }),
    ).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
    await expect(browserDecrypt(transcript, { ...transcript.reply, wrappedKey: other.reply.wrappedKey })).rejects.toMatchObject({
      code: "INVALID_SIGNATURE",
    });
    // A request whose ephemeral key the relay replaced no longer verifies at the desktop.
    const forged: KeySessionRequest = { ...transcript.request, browserEphemeralKey: other.request.browserEphemeralKey };
    await expect(
      createKeySessionReply({
        request: forged,
        expectedProfileId: "profile-1",
        browserIdentityKey: transcript.browser.publicKey,
        desktopIdentityPrivateKey: transcript.desktop.privateKey,
        masterKey: profileMasterKey,
        replayCache: new NonceReplayCache(),
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
  });

  it("refuses a request signed by an identity that is not the paired browser", async () => {
    const { desktop } = await parties();
    const paired = await generateIdentityKeyPair();
    const stranger = await generateIdentityKeyPair();
    const { request } = await createKeySessionRequest({
      profileId: "profile-1",
      pairingId: "pairing-0001",
      identityPrivateKey: stranger.privateKey,
    });
    await expect(
      createKeySessionReply({
        request,
        expectedProfileId: "profile-1",
        browserIdentityKey: paired.publicKey,
        desktopIdentityPrivateKey: desktop.privateKey,
        masterKey: profileMasterKey,
        replayCache: new NonceReplayCache(),
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "INVALID_SIGNATURE" });
  });

  it("refuses a request for another profile", async () => {
    const { browser, desktop } = await parties();
    const { request } = await createKeySessionRequest({
      profileId: "other-profile",
      pairingId: "pairing-0001",
      identityPrivateKey: browser.privateKey,
    });
    await expect(
      createKeySessionReply({
        request,
        expectedProfileId: "profile-1",
        browserIdentityKey: browser.publicKey,
        desktopIdentityPrivateKey: desktop.privateKey,
        masterKey: profileMasterKey,
        replayCache: new NonceReplayCache(),
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: "PROFILE_MISMATCH" });
  });

  it("refuses an expired reply", async () => {
    const transcript = await runKeyHandoff();
    await expect(browserDecrypt(transcript, transcript.reply, NOW + KEY_HANDOFF_TTL_MS)).rejects.toMatchObject({
      code: "EXPIRED",
    });
  });

  it("keeps the browser identity private key non-extractable", async () => {
    const { browser } = await parties();
    expect(browser.privateKey.extractable).toBe(false);
    await expect(globalThis.crypto.subtle.exportKey("pkcs8", browser.privateKey)).rejects.toThrow();
  });
});

describe("pairing identities", () => {
  it("derives a stable, comparable fingerprint from the public key", async () => {
    const { browser } = await parties();
    const spki = await exportPublicKey(browser.publicKey);
    const fingerprint = await identityFingerprint(spki);
    expect(fingerprint).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    expect(await identityFingerprint(spki)).toBe(fingerprint);
    const other = await exportPublicKey((await generateIdentityKeyPair()).publicKey);
    expect(await identityFingerprint(other)).not.toBe(fingerprint);
    expect(decodeBase64Url(spki).byteLength).toBeGreaterThan(64);
  });

  it("generates protocol-valid pairing codes and compares them in constant time", () => {
    const code = generatePairingCode();
    expect(code).toMatch(/^[0-9A-Z]{8}$/);
    expect(pairingCodesEqual(code, code)).toBe(true);
    expect(pairingCodesEqual(code, `${code.slice(0, 7)}${code[7] === "0" ? "1" : "0"}`)).toBe(false);
    expect(pairingCodesEqual(code, code.slice(0, 6))).toBe(false);
  });
});
