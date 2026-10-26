// @vitest-environment node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createKeySessionRequest,
  exportPublicKey,
  generateIdentityKeyPair,
  importIdentityPublicKey,
  openKeySessionReply,
  PAIRING_CODE_TTL_MS,
} from "../../../src/shared/key-handoff";
import { createPairingService, type PairingService } from "../../../src-electron/crypto/pairing-service";
import { MemoryWindowsKeyStore } from "../../../src-electron/crypto/windows-key-store";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const masterKey = new Uint8Array(32).fill(9);

async function setup(options: { locked?: () => boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "kb-pairing-"));
  roots.push(directory);
  let now = 1_000_000;
  const revoked: string[] = [];
  const keyStore = new MemoryWindowsKeyStore(new Uint8Array(32).fill(4));
  const make = (): PairingService =>
    createPairingService({
      directory,
      keyStore,
      profileId: () => "profile-1",
      isEncrypted: () => true,
      isLocked: () => options.locked?.() ?? false,
      exportMasterKey: () => {
        if (options.locked?.()) throw Object.assign(new Error("locked"), { code: "PROFILE_LOCKED" });
        return new Uint8Array(masterKey);
      },
      now: () => now,
      onRevoked: (pairingId) => revoked.push(pairingId),
    });
  return { directory, make, revoked, advance: (ms: number) => (now += ms), now: () => now };
}

async function browser(label = "Chrome") {
  const identity = await generateIdentityKeyPair();
  return { identity, label, key: await exportPublicKey(identity.publicKey) };
}

async function pair(service: PairingService, who: Awaited<ReturnType<typeof browser>>) {
  const { code } = await service.startPairing();
  const pending = await service.handlePairRequest({
    browserIdentityKey: who.key,
    browserLabel: who.label,
    pairingCode: code,
  });
  expect(pending.status).toBe("pending");
  await service.approve(pending.pairingId!);
  const approved = await service.handlePairRequest({ browserIdentityKey: who.key, browserLabel: who.label, pairingCode: code });
  expect(approved).toMatchObject({ status: "approved", pairingId: pending.pairingId, profileId: "profile-1" });
  return approved;
}

/** The browser side of a handoff, using the desktop key it stored when pairing. */
async function handoff(
  service: PairingService,
  who: Awaited<ReturnType<typeof browser>>,
  pairing: { pairingId?: string; desktopIdentityKey?: string },
  now: number,
) {
  const { request, ephemeralPrivateKey } = await createKeySessionRequest({
    profileId: "profile-1",
    pairingId: pairing.pairingId!,
    identityPrivateKey: who.identity.privateKey,
  });
  const outcome = await service.handleKeySession(request);
  if (!outcome.ok) return outcome;
  return {
    ok: true as const,
    key: await openKeySessionReply({
      request,
      reply: outcome.reply,
      ephemeralPrivateKey,
      desktopIdentityKey: await importIdentityPublicKey(pairing.desktopIdentityKey!),
      now,
    }),
  };
}

describe("desktop pairing service", () => {
  it("pairs a browser that knows the code once the user approves it, then hands off the key", async () => {
    const { make, now } = await setup();
    const service = make();
    const chrome = await browser();
    const { code } = await service.startPairing();
    const pending = await service.handlePairRequest({ browserIdentityKey: chrome.key, browserLabel: "Chrome", pairingCode: code });
    expect(pending).toMatchObject({ status: "pending", desktopIdentityKey: expect.any(String) });
    const state = await service.state();
    expect(state.code).toBeNull(); // single use
    expect(state.pending).toEqual([
      { pairingId: pending.pairingId, label: "Chrome", fingerprint: expect.stringMatching(/^[0-9A-Z-]{19}$/), expiresAt: expect.any(Number) },
    ]);
    await expect(service.handleKeySession({} as never)).resolves.toMatchObject({ ok: false, code: "NOT_PAIRED" });

    await service.approve(pending.pairingId!);
    expect((await service.state()).paired).toEqual([expect.objectContaining({ pairingId: pending.pairingId, label: "Chrome" })]);
    const session = await handoff(service, chrome, pending, now());
    expect(session).toMatchObject({ ok: true, key: masterKey });
  });

  it("rejects wrong, expired, and reused codes, and retires a code after five wrong attempts", async () => {
    const { make, advance } = await setup();
    const service = make();
    const chrome = await browser();
    const { code } = await service.startPairing();
    const request = (pairingCode: string, who = chrome) =>
      service.handlePairRequest({ browserIdentityKey: who.key, browserLabel: who.label, pairingCode });
    await expect(request("WRONG123")).resolves.toEqual({ status: "rejected" });
    advance(PAIRING_CODE_TTL_MS + 1);
    await expect(request(code)).resolves.toEqual({ status: "rejected" });

    const fresh = await service.startPairing();
    await expect(request(fresh.code)).resolves.toMatchObject({ status: "pending" });
    const firefox = await browser("Firefox");
    await expect(request(fresh.code, firefox)).resolves.toEqual({ status: "rejected" });

    const next = await service.startPairing();
    for (let attempt = 0; attempt < 5; attempt += 1) await request(`BAD0000${attempt}`, firefox);
    await expect(request(next.code, firefox)).resolves.toEqual({ status: "rejected" });
  });

  it("revokes one browser: its handoffs fail, the others stay paired, sessions are invalidated", async () => {
    const { make, revoked, now } = await setup();
    const service = make();
    const chrome = await browser("Chrome");
    const edge = await browser("Edge");
    const chromePairing = await pair(service, chrome);
    const edgePairing = await pair(service, edge);

    await service.revoke(chromePairing.pairingId!);
    expect(revoked).toEqual([chromePairing.pairingId]);
    await expect(handoff(service, chrome, chromePairing, now())).resolves.toEqual({ ok: false, code: "NOT_PAIRED" });
    await expect(handoff(service, edge, edgePairing, now())).resolves.toMatchObject({ ok: true });
    expect((await service.state()).paired.map((entry) => entry.label)).toEqual(["Edge"]);
  });

  it("keeps a decision already made: a rejection racing an approval does not undo it", async () => {
    const { make } = await setup();
    const service = make();
    const chrome = await browser();
    const { code } = await service.startPairing();
    const pending = await service.handlePairRequest({ browserIdentityKey: chrome.key, browserLabel: "Chrome", pairingCode: code });
    await Promise.all([service.approve(pending.pairingId!), service.reject(pending.pairingId!)]);
    await expect(
      service.handlePairRequest({ browserIdentityKey: chrome.key, browserLabel: "Chrome", pairingCode: code }),
    ).resolves.toMatchObject({ status: "approved" });
    expect((await service.state()).paired).toHaveLength(1);
  });

  it("never releases a key to a pairing revoked while the handoff was being prepared", async () => {
    const { make, now } = await setup();
    const service = make();
    const chrome = await browser();
    const approved = await pair(service, chrome);
    // The revoke is queued first; the handoff arriving meanwhile is decided after it.
    const [, outcome] = await Promise.all([
      service.revoke(approved.pairingId!),
      handoff(service, chrome, approved, now()),
    ]);
    expect(outcome).toEqual({ ok: false, code: "NOT_PAIRED" });
  });

  it("refuses a handoff while the profile is locked", async () => {
    let locked = false;
    const { make, now } = await setup({ locked: () => locked });
    const service = make();
    const chrome = await browser();
    const approved = await pair(service, chrome);
    locked = true;
    await expect(handoff(service, chrome, approved, now())).resolves.toEqual({ ok: false, code: "PROFILE_LOCKED" });
  });

  it("keeps pairings and the desktop identity across restarts without storing private key material in clear", async () => {
    const { make, directory, now } = await setup();
    const first = make();
    const chrome = await browser();
    const approved = await pair(first, chrome);
    const fingerprint = (await first.state()).desktopFingerprint;

    const restarted = make();
    expect((await restarted.state()).desktopFingerprint).toBe(fingerprint);
    await expect(handoff(restarted, chrome, approved, now())).resolves.toMatchObject({ ok: true });
    // Being paired never substitutes for a code: re-pairing needs a fresh one and approval.
    await expect(
      restarted.handlePairRequest({ browserIdentityKey: chrome.key, browserLabel: "Chrome", pairingCode: "ZZZZZZZZ" }),
    ).resolves.toEqual({ status: "rejected" });
    const { code } = await restarted.startPairing();
    await expect(
      restarted.handlePairRequest({ browserIdentityKey: chrome.key, browserLabel: "Chrome", pairingCode: code }),
    ).resolves.toMatchObject({ status: "pending" });
    const stored = await readFile(join(directory, "pairing.json"), "utf8");
    expect(stored).not.toContain("PRIVATE");
    expect(JSON.parse(stored).pairings[0]).toEqual({
      pairingId: approved.pairingId,
      browserIdentityKey: chrome.key,
      label: "Chrome",
      fingerprint: expect.any(String),
      pairedAt: expect.any(Number),
    });
  });
});
