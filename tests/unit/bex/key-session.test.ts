// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NATIVE_PROTOCOL_VERSION, type NativeMessage } from "../../../src/shared/native-protocol";
import { createPairingService, type PairingService } from "../../../src-electron/crypto/pairing-service";
import { MemoryWindowsKeyStore } from "../../../src-electron/crypto/windows-key-store";
import {
  createKeySessionManager,
  type KeyValueSlot,
  type StoredDesktopPairing,
} from "../../../src-bex/key-session";
import { NativeRequestError, type NativeBridgeStatus, type NativeRequestBody } from "../../../src-bex/native-host-bridge";

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const masterKey = new Uint8Array(32).fill(5);

function slot<T>(): KeyValueSlot<T> & { value: T | null } {
  const box = {
    value: null as T | null,
    get: async () => box.value,
    set: async (value: T) => {
      box.value = value;
    },
    remove: async () => {
      box.value = null;
    },
  };
  return box;
}

let ids = 0;
const reply = (body: object) => ({ protocolVersion: NATIVE_PROTOCOL_VERSION, id: `rep-${String(++ids).padStart(6, "0")}`, ...body }) as NativeMessage;

/** A bridge that relays straight into a real desktop pairing service. */
async function setup(options: { locked?: () => boolean; profileId?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "kb-key-session-"));
  roots.push(directory);
  const desktop: PairingService = createPairingService({
    directory,
    keyStore: new MemoryWindowsKeyStore(new Uint8Array(32).fill(4)),
    profileId: () => options.profileId ?? "profile-1",
    isEncrypted: () => true,
    isLocked: () => options.locked?.() ?? false,
    exportMasterKey: () => {
      if (options.locked?.()) throw new Error("PROFILE_LOCKED");
      return new Uint8Array(masterKey);
    },
  });
  let link: NativeBridgeStatus = { sync: "live", desktop: "live", mailbox: "available", profile: "encrypted" };
  let tamper: ((message: NativeMessage) => NativeMessage) | null = null;
  const request = vi.fn(async (body: NativeRequestBody): Promise<NativeMessage> => {
    if (body.type === "PAIR_REQUEST") {
      return reply({ type: "PAIR_RESULT", result: await desktop.handlePairRequest(body.pairing) });
    }
    if (body.type === "OPEN_KEY_SESSION") {
      const outcome = await desktop.handleKeySession(body.session);
      if (!outcome.ok) throw new NativeRequestError(outcome.code, false);
      const message = reply({ type: "OPEN_KEY_SESSION", session: { ...body.session, ...outcome.reply } });
      return tamper ? tamper(message) : message;
    }
    throw new Error("unexpected");
  });
  const pairing = slot<StoredDesktopPairing>();
  let identity: CryptoKeyPair | null = null;
  const manager = createKeySessionManager({
    bridge: { request, status: () => link },
    identities: { load: async () => identity, save: async (pair) => void (identity = pair) },
    pairing,
    browserLabel: "Chrome",
  });
  return {
    desktop,
    manager,
    pairing,
    request,
    setLink: (next: NativeBridgeStatus) => (link = next),
    setTamper: (fn: typeof tamper) => (tamper = fn),
  };
}

async function pairAndConfirm(ctx: Awaited<ReturnType<typeof setup>>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { code } = await ctx.desktop.startPairing();
  const waiting = await ctx.manager.pair(code.toLowerCase());
  expect(waiting.status).toBe("awaiting-desktop");
  const [pending] = (await ctx.desktop.state()).pending;
  // Both surfaces show the same browser fingerprint.
  expect(pending!.fingerprint).toBe(waiting.browserFingerprint);
  await ctx.desktop.approve(pending!.pairingId);
  // The next poll (every 2 s) sees the approval once the desktop's I/O settles.
  await vi.advanceTimersByTimeAsync(2_000);
  await vi.waitFor(async () => expect((await ctx.manager.state()).status).toBe("awaiting-confirmation"));
  const confirming = await ctx.manager.state();
  expect(confirming.desktopFingerprint).toBe((await ctx.desktop.state()).desktopFingerprint);
  expect(ctx.pairing.value).toBeNull(); // nothing stored before the browser confirms
  vi.useRealTimers();
  return ctx.manager.confirm();
}

describe("browser key session", () => {
  it("pairs with confirmation on both surfaces and opens a memory-only key", async () => {
    const ctx = await setup();
    const paired = await pairAndConfirm(ctx);
    expect(paired).toMatchObject({ status: "paired", session: "open" });
    expect(ctx.manager.sessionKey()).toEqual(masterKey);
    expect(Object.keys(ctx.pairing.value!).sort()).toEqual(["desktopFingerprint", "desktopIdentityKey", "pairingId", "profileId"]);
    expect(JSON.stringify(ctx.pairing.value)).not.toContain(Buffer.from(masterKey).toString("base64url"));
  });

  it("refuses a reply the relay tampered with", async () => {
    const ctx = await setup();
    await pairAndConfirm(ctx);
    await ctx.manager.clearSession();
    ctx.setTamper((message) =>
      message.type === "OPEN_KEY_SESSION"
        ? { ...message, session: { ...message.session, expiresAt: message.session.expiresAt! + 1 } }
        : message,
    );
    await expect(ctx.manager.openSession()).resolves.toBe("none");
    expect(ctx.manager.sessionKey()).toBeNull();
  });

  it("discards a handoff that completes after the session was cleared, and re-asks on reconnect", async () => {
    const ctx = await setup();
    await pairAndConfirm(ctx);
    await ctx.manager.clearSession();
    const genuine = ctx.request.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    ctx.request.mockImplementation(async (body) => {
      const message = await genuine(body);
      await gate; // the desktop's reply is still on its way…
      return message;
    });
    const opening = ctx.manager.openSession();
    await ctx.manager.clearSession(); // …when a LOCK arrives
    release();
    await expect(opening).resolves.toBe("none");
    expect(ctx.manager.sessionKey()).toBeNull();

    ctx.request.mockImplementation(genuine);
    await expect(ctx.manager.refreshSession()).resolves.toBe("open");
    expect(ctx.manager.sessionKey()).toEqual(masterKey);
  });

  it("gives up when the desktop never approves before the code expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const ctx = await setup();
    const { code } = await ctx.desktop.startPairing();
    expect((await ctx.manager.pair(code)).status).toBe("awaiting-desktop");
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 4_000);
    await vi.waitFor(async () => expect(await ctx.manager.state()).toMatchObject({ status: "error", error: "EXPIRED" }));
    expect(ctx.pairing.value).toBeNull();
  });

  it("drops the session on desktop lock and forgets a pairing revoked on the desktop", async () => {
    let locked = false;
    const ctx = await setup({ locked: () => locked });
    await pairAndConfirm(ctx);
    await ctx.manager.clearSession(); // LOCK event from the desktop
    expect(ctx.manager.sessionKey()).toBeNull();
    locked = true;
    await expect(ctx.manager.openSession()).resolves.toBe("none");
    expect(ctx.pairing.value).not.toBeNull();
    locked = false;

    await ctx.desktop.revoke((await ctx.desktop.state()).paired[0]!.pairingId);
    await expect(ctx.manager.openSession()).resolves.toBe("none");
    expect(ctx.pairing.value).toBeNull();
    expect((await ctx.manager.state()).status).toBe("unpaired");
  });

  it("does not open a session for another profile or while the desktop is unreachable or plain", async () => {
    const ctx = await setup({ profileId: "profile-1" });
    await pairAndConfirm(ctx);
    await ctx.manager.clearSession();
    const handoffs = () => ctx.request.mock.calls.filter(([body]) => body.type === "OPEN_KEY_SESSION").length;
    const before = handoffs();
    ctx.pairing.value = { ...ctx.pairing.value!, profileId: "profile-2" };
    await expect(ctx.manager.openSession()).resolves.toBe("none");

    ctx.pairing.value = { ...ctx.pairing.value!, profileId: "profile-1" };
    ctx.setLink({ sync: "offline", desktop: "offline", mailbox: "available", profile: "encrypted" });
    await expect(ctx.manager.openSession()).resolves.toBe("none");
    ctx.setLink({ sync: "live", desktop: "live", mailbox: "available", profile: "plain" });
    await expect(ctx.manager.openSession()).resolves.toBe("none");
    // Only the other-profile attempt reached the desktop; offline/plain never ask.
    expect(handoffs() - before).toBe(1);
  });

  it("rejects a pairing whose desktop key changes while waiting for approval", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ctx = await setup();
    const { code } = await ctx.desktop.startPairing();
    await ctx.manager.pair(code);
    const genuine = ctx.request.getMockImplementation()!;
    ctx.request.mockImplementation(async (body) => {
      const message = await genuine(body);
      return message.type === "PAIR_RESULT"
        ? { ...message, result: { ...message.result, desktopIdentityKey: "QUJDRA" } }
        : message;
    });
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(async () =>
      expect(await ctx.manager.state()).toMatchObject({ status: "error", error: "DESKTOP_KEY_CHANGED" }),
    );
  });
});
