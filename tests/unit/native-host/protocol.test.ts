// @vitest-environment node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MAX_NATIVE_MESSAGE_BYTES,
  NativeChunkAssembler,
  type ChunkMessage,
  type HelloMessage,
  type NativeProfileMode,
} from "../../../src/shared/native-protocol";
import {
  createNativeHostClient,
  encodeHostFrame,
} from "../../helpers/native-host-client";
import { createNativeHostDesktopPeer } from "../../helpers/native-host-desktop-peer";

const hello = (id = "hello-0001", profile?: { profileId: string; mode: "plain" | "encrypted" }): HelloMessage => ({
  protocolVersion: 1,
  id,
  type: "HELLO",
  client: { kind: "chrome" },
  ...(profile ? { profile } : {}),
});
const request = (type: string, id: string, body: Record<string, unknown> = {}) => ({
  protocolVersion: 1, id, type, ...body,
});
const cleanup: Array<() => Promise<unknown>> = [];
let hostVersion: string;

beforeAll(async () => {
  hostVersion = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")).version;
});
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function fixture(options: { profileMode?: NativeProfileMode; hello?: HelloMessage | false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "kb-host-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const peer = await createNativeHostDesktopPeer(root, options);
  cleanup.push(() => peer.stop());
  const host = await createNativeHostClient(peer.configDir, { hello: options.hello ?? hello() });
  cleanup.push(() => host.close());
  if (options.hello !== false) {
    await host.waitFor((message) => message.type === "STATUS" && message.status.desktop === "live", "live desktop status");
  }
  return { host, peer };
}

describe("native host over an authenticated desktop socket", () => {
  it("requires HELLO first and answers it with STATUS", async () => {
    const { host, peer } = await fixture({ hello: false });
    const gated = await host.forward(request("PULL_OPERATIONS", "pull-00001", { since: {}, limit: 5 }));
    const ready = await host.forward(hello());
    expect(gated).toEqual({
      protocolVersion: 1,
      id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/),
      type: "ERROR",
      replyTo: "pull-00001",
      error: { code: "HANDSHAKE_REQUIRED", message: "Send HELLO before other requests", retryable: true },
    });
    expect(ready).toEqual({
      protocolVersion: 1,
      id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/),
      type: "STATUS",
      replyTo: "hello-0001",
      status: { hostVersion, desktop: "live", mailbox: "available", profile: "plain" },
    });
    expect(peer.forwarded).toEqual([]);
  });

  it("relays a request and returns the validated reply linked to it", async () => {
    const { host, peer } = await fixture();
    const reply = await host.forward(request("PULL_OPERATIONS", "pull-00001", { since: {}, limit: 5 }));
    expect(peer.forwarded.map((entry) => entry.id)).toEqual(["pull-00001"]);
    expect(reply).toEqual({
      protocolVersion: 1, id: "desk-000001", type: "PUSH_OPERATIONS", replyTo: "pull-00001", operations: [],
    });
  });

  it("turns a dropped authenticated relay into a structured error", async () => {
    const { host, peer } = await fixture();
    peer.reply = async () => {
      await peer.stop();
      return Promise.withResolvers<never>().promise;
    };
    expect(await host.forward(request("PUSH_OPERATIONS", "push-00001", { operations: [] }))).toMatchObject({
      type: "ERROR", replyTo: "push-00001", error: { code: "DESKTOP_UNAVAILABLE", retryable: true },
    });
  });

  it("turns malformed and wrong-type desktop replies into structured errors", async () => {
    const { host, peer } = await fixture();
    peer.reply = async () => ({ protocolVersion: 1, id: "desk-000002", type: "STATUS", status: {} });
    expect(await host.forward(request("PUSH_OPERATIONS", "push-00002", { operations: [] }))).toMatchObject({
      type: "ERROR", replyTo: "push-00002", error: { code: "INTERNAL" },
    });
    peer.reply = async () => ({ protocolVersion: 1, id: "desk-000003", type: "PUSH_OPERATIONS", operations: [] });
    expect(await host.forward(request("PUSH_OPERATIONS", "push-00003", { operations: [] }))).toMatchObject({
      type: "ERROR", replyTo: "push-00003", error: { code: "INTERNAL" },
    });
  });

  it("times out a silent desktop at the production 15-second request timeout", { timeout: 25_000 }, async () => {
    const { host, peer } = await fixture();
    const silence = Promise.withResolvers<never>();
    peer.reply = () => silence.promise;
    const started = Date.now();
    expect(await host.forward(request("PUSH_OPERATIONS", "push-silent", { operations: [] }))).toMatchObject({
      type: "ERROR", replyTo: "push-silent", error: { code: "TIMEOUT", retryable: true },
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(14_900);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("fails operations closed until the profile encryption mode is known", async () => {
    const { host, peer } = await fixture({ profileMode: "unknown" });
    expect(host.messages).toContainEqual(expect.objectContaining({ type: "STATUS", status: expect.objectContaining({ profile: "unknown" }) }));
    expect(await host.forward(request("PUSH_OPERATIONS", "push-00001", { operations: [] }))).toMatchObject({
      replyTo: "push-00001", error: { code: "PROFILE_UNKNOWN", retryable: true },
    });
    expect(peer.forwarded).toEqual([]);
    // Live ready is authoritative; reconnect with the newly known mode.
    await peer.restart("encrypted");
    await host.waitFor((message) => message.type === "STATUS" && message.status.profile === "encrypted", "encrypted desktop status");
    await host.forward(request("PUSH_OPERATIONS", "push-00002", { operations: [] }));
    expect(peer.forwarded.map((entry) => entry.id)).toEqual(["push-00002"]);
  });

  it("re-issues desktop status, errors, and events in host-controlled form only", async () => {
    const { host, peer } = await fixture();
    const before = host.messages.length;
    peer.emit({
      protocolVersion: 1, id: "evt-000001", type: "STATUS",
      status: { hostVersion: "9.9.9", desktop: "offline", mailbox: "full", profile: "encrypted" },
    });
    const status = await host.waitFor((message) => message.type === "STATUS", "reissued desktop status", { after: before });
    expect(status).toMatchObject({ type: "STATUS", status: { hostVersion, desktop: "live", mailbox: "available", profile: "plain" } });
    expect(status.id).not.toBe("evt-000001");
    const frameCount = host.frames.length;
    peer.emit({ protocolVersion: 1, id: "evt-000002", type: "DIAGNOSTICS", diagnostics: { clip: "secret text" } });
    peer.reply = async () => ({
      protocolVersion: 1, id: "desk-000009", type: "ERROR",
      error: { code: "MAILBOX_FULL", message: "secret text leaked in a message", retryable: false },
    });
    expect(await host.forward(request("PUSH_OPERATIONS", "push-00001", { operations: [] }))).toMatchObject({
      replyTo: "push-00001", error: { code: "MAILBOX_FULL", message: "The offline mailbox is full", retryable: false },
    });
    expect(host.frames).toHaveLength(frameCount + 1);
    expect(JSON.stringify(host.messages)).not.toContain("secret text");
    const offlineAt = host.messages.length;
    await peer.stop();
    expect(await host.waitFor((message) => message.type === "STATUS", "offline desktop status", { after: offlineAt }))
      .toMatchObject({ status: { hostVersion, desktop: "offline", mailbox: "available", profile: "plain" } });
  });

  it("reassembles a chunked request and chunks a large reply", async () => {
    const { host, peer } = await fixture();
    const operation = {
      schemaVersion: 1, operationId: "op-big", actorId: "browser-a",
      clock: { wallTime: 1, counter: 0, actorId: "browser-a" }, kind: "clip-upsert", targetId: "clip-1",
      encryptedBody: { mode: "none", body: { content: "y".repeat(1_500_000) } },
    };
    peer.reply = async () => ({
      protocolVersion: 1, id: "desk-000010", type: "PUSH_OPERATIONS",
      operations: [{ ...operation, operationId: "op-big-reply" }],
    });
    const large = request("PUSH_OPERATIONS", "push-large", { operations: [operation] });
    expect(await host.forward(large)).toMatchObject({ replyTo: "push-large", error: { code: "INTERNAL" } });
    expect(peer.forwarded).toEqual([large]);
    const before = host.frames.length;
    await host.forward(request("PULL_OPERATIONS", "pull-large", { since: {}, limit: 1 }));
    const chunks = host.frames.slice(before) as ChunkMessage[];
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((message) => message.type === "CHUNK")).toBe(true);
    const assembler = new NativeChunkAssembler();
    expect(chunks.map((chunk) => assembler.accept(chunk.chunk)).at(-1)).toMatchObject({
      status: "complete",
      value: { type: "PUSH_OPERATIONS", replyTo: "pull-large", operations: [{ operationId: "op-big-reply" }] },
    });
  });

  it("never forwards desktop plaintext bodies to an encrypted session", async () => {
    const { host, peer } = await fixture({ hello: hello("hello-0001", { profileId: "profile-1", mode: "encrypted" }) });
    peer.emit({
      protocolVersion: 1, id: "evt-000001", type: "PUSH_OPERATIONS",
      operations: [{
        schemaVersion: 1, operationId: "op-1", actorId: "desktop",
        clock: { wallTime: 1, counter: 0, actorId: "desktop" }, kind: "clip-upsert", targetId: "clip-1",
        encryptedBody: { mode: "none", body: { content: "top secret" } },
      }],
    });
    expect(await host.waitFor((message) => message.type === "ERROR", "plaintext guard error"))
      .toMatchObject({ type: "ERROR", error: { code: "PLAINTEXT_IN_ENCRYPTED_PROFILE" } });
    expect(JSON.stringify(host.messages)).not.toContain("top secret");
  });

  it("answers DIAGNOSTICS locally without message content", async () => {
    const { host, peer } = await fixture();
    const framesOut = host.frames.length;
    expect(await host.forward(request("DIAGNOSTICS", "diag-00001"))).toEqual({
      protocolVersion: 1, id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/), type: "DIAGNOSTICS", replyTo: "diag-00001",
      diagnostics: {
        hostVersion, protocolVersion: 1, desktop: "live", mailbox: "available", profile: "plain",
        framesIn: 2, framesOut, errors: 0, lastErrorCode: "",
      },
    });
    expect(peer.forwarded).toEqual([]);
  });

  it("closes the authenticated link once when stdin ends, and close is idempotent", async () => {
    const { host, peer } = await fixture();
    expect(peer.sessions()).toBe(1);
    const first = host.close();
    const second = host.close();
    expect(first).toBe(second);
    expect(await first).toEqual({ code: 0, signal: null });
    await vi.waitFor(() => expect(peer.sessions()).toBe(0), { timeout: 10_000 });
    expect(Buffer.concat(host.stderr).toString("utf8")).toBe("");
  });
});

describe("native host framed process", () => {
  let root: string;
  beforeAll(async () => { root = await mkdtemp(join(tmpdir(), "kb-host-frames-")); });
  afterAll(async () => { await rm(root, { recursive: true, force: true }); });

  async function runHost(chunks: readonly Buffer[]) {
    const host = await createNativeHostClient(join(root, "no-desktop"), { hello: false });
    try {
      for (const chunk of chunks) await host.write(chunk);
      const { code } = await host.close();
      return {
        code,
        types: host.frames.map((message) => message.error?.code ?? message.type),
        stderr: Buffer.concat(host.stderr).toString("utf8"),
      };
    } finally {
      await host.close();
    }
  }

  it("handles split headers and bodies, several frames per chunk, and exits cleanly", async () => {
    const first = encodeHostFrame(hello());
    const second = encodeHostFrame(request("DIAGNOSTICS", "diag-00001"));
    expect(await runHost([first.subarray(0, 2), first.subarray(2, 9), Buffer.concat([first.subarray(9), second])]))
      .toEqual({ code: 0, types: ["STATUS", "DIAGNOSTICS"], stderr: "" });
  });

  it("answers frames in wire order even when errors are interleaved", async () => {
    const malformed = Buffer.from([1, 0, 0, 0, 0x7b]);
    expect((await runHost([Buffer.concat([
      encodeHostFrame(hello()), malformed, encodeHostFrame(request("DIAGNOSTICS", "diag-00001")),
    ])])).types).toEqual(["STATUS", "MALFORMED_JSON", "DIAGNOSTICS"]);
  });

  it("reports malformed JSON and oversized frames, then keeps serving", async () => {
    const oversizedHeader = Buffer.alloc(4);
    oversizedHeader.writeUInt32LE(MAX_NATIVE_MESSAGE_BYTES + 1, 0);
    const result = await runHost([
      Buffer.from([1, 0, 0, 0, 0x7b]), oversizedHeader, Buffer.alloc(MAX_NATIVE_MESSAGE_BYTES + 1),
      encodeHostFrame(hello()), encodeHostFrame(request("PUSH_OPERATIONS", "push-00001", { operations: [] })),
    ]);
    expect(result.types).toEqual(["MALFORMED_JSON", "FRAME_TOO_LARGE", "STATUS", "PROFILE_UNKNOWN"]);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
  });

  it.each(["frame", "chunked transfer"])("rejects deeply nested JSON in a %s and keeps serving", async (encoding) => {
    const host = await createNativeHostClient(join(root, "no-desktop"), { hello: false });
    try {
      const depth = 200_000;
      const body = Buffer.from(`${"[".repeat(depth)}${"]".repeat(depth)}`);
      let frames: Buffer[];
      if (encoding === "frame") {
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length, 0);
        frames = [Buffer.concat([header, body])];
      } else {
        const middle = Math.floor(body.length / 2);
        frames = [body.subarray(0, middle), body.subarray(middle)].map((part, index) => encodeHostFrame({
          protocolVersion: 1,
          id: `chunk-deep-${index}`,
          type: "CHUNK",
          chunk: { transferId: "transfer-deep", index, count: 2, data: part.toString("base64url") },
        }));
      }
      const reply = host.waitFor(
        (message) => message.type === "ERROR" && message.error?.code === "INVALID_MESSAGE",
        "deeply nested invalid-message error",
      );
      await host.write(Buffer.concat(frames));
      expect(await reply).toEqual({
        protocolVersion: 1,
        id: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/),
        type: "ERROR",
        error: { code: "INVALID_MESSAGE", message: "Malformed message", retryable: false },
      });
      expect(await host.forward(hello("hello-0002"))).toMatchObject({
        type: "STATUS",
        replyTo: "hello-0002",
      });
    } finally {
      await host.close();
    }
  });
});
