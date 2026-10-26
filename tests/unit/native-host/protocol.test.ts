import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createNativeHostRuntime,
  DesktopRelayError,
  type DesktopRelay,
  type RelayedRequest,
} from "../../../native-host/host-runtime";
import { buildNativeHost } from "../../../scripts/build-native-host.mjs";
import {
  MAX_NATIVE_MESSAGE_BYTES,
  NativeChunkAssembler,
  splitNativeMessage,
  type ChunkMessage,
  type NativeMessage,
} from "../../../src/shared/native-protocol";

function encodeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function decodeFrames(bytes: Buffer): Array<Record<string, any>> {
  const messages: Array<Record<string, any>> = [];
  let offset = 0;
  while (offset < bytes.length) {
    const length = bytes.readUInt32LE(offset);
    messages.push(JSON.parse(bytes.subarray(offset + 4, offset + 4 + length).toString("utf8")));
    offset += 4 + length;
  }
  return messages;
}

const hello = (id = "hello-0001", profile?: { profileId: string; mode: "plain" | "encrypted" }) => ({
  protocolVersion: 1,
  id,
  type: "HELLO",
  client: { kind: "chrome" },
  ...(profile ? { profile } : {}),
});

class FakeRelay implements DesktopRelay {
  link: "live" | "offline" = "live";
  profile: "plain" | "encrypted" | "unknown" = "plain";
  forwarded: RelayedRequest[] = [];
  reply: (request: RelayedRequest) => Promise<unknown> = async () => ({
    protocolVersion: 1,
    id: "desk-000001",
    type: "PUSH_OPERATIONS",
    replyTo: "ignored-by-host",
    operations: [],
  });
  closed = false;
  state = () => this.link;
  mailbox = () => "available" as const;
  profileMode = () => this.profile;
  forward = (request: RelayedRequest) => {
    this.forwarded.push(request);
    return this.reply(request);
  };
  onEvent = (listener: (message: unknown) => void) => {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  };
  close = () => {
    this.closed = true;
  };
  emit(message: unknown): void {
    this.listener?.(message);
  }
}

function runtime(relay = new FakeRelay()) {
  const out: Array<Record<string, any>> = [];
  let ids = 0;
  const host = createNativeHostRuntime({
    write: (frame) => out.push(...decodeFrames(Buffer.from(frame))),
    relay,
    hostVersion: "0.7.21",
    newId: () => `host-${String(++ids).padStart(6, "0")}`,
  });
  const send = async (...messages: unknown[]) => {
    for (const message of messages) host.push(encodeFrame(message));
    await vi.runAllTimersAsync();
  };
  return { host, relay, out, send };
}

describe("native host runtime", () => {
  beforeAll(() => {
    vi.useFakeTimers();
  });
  afterAll(() => {
    vi.useRealTimers();
  });

  it("requires HELLO first and answers it with STATUS", async () => {
    const { out, send, relay } = runtime();
    await send({ protocolVersion: 1, id: "pull-00001", type: "PULL_OPERATIONS", since: {}, limit: 5 }, hello());
    expect(out).toEqual([
      {
        protocolVersion: 1,
        id: "host-000001",
        type: "ERROR",
        replyTo: "pull-00001",
        error: { code: "HANDSHAKE_REQUIRED", message: "Send HELLO before other requests", retryable: true },
      },
      {
        protocolVersion: 1,
        id: "host-000002",
        type: "STATUS",
        replyTo: "hello-0001",
        status: { hostVersion: "0.7.21", desktop: "live", mailbox: "available", profile: "plain" },
      },
    ]);
    expect(relay.forwarded).toEqual([]);
  });

  it("relays a request and returns the validated reply linked to it", async () => {
    const { out, send, relay } = runtime();
    await send(hello(), { protocolVersion: 1, id: "pull-00001", type: "PULL_OPERATIONS", since: {}, limit: 5 });
    expect(relay.forwarded.map((request) => request.id)).toEqual(["pull-00001"]);
    expect(out.at(-1)).toEqual({
      protocolVersion: 1,
      id: "desk-000001",
      type: "PUSH_OPERATIONS",
      replyTo: "pull-00001",
      operations: [],
    });
  });

  it("turns relay failures, wrong reply types, and silence into structured errors", async () => {
    const relay = new FakeRelay();
    const { out, send } = runtime(relay);
    await send(hello());

    relay.reply = async () => {
      throw new DesktopRelayError("DESKTOP_UNAVAILABLE", true);
    };
    await send({ protocolVersion: 1, id: "push-00001", type: "PUSH_OPERATIONS", operations: [] });
    expect(out.at(-1)).toMatchObject({
      type: "ERROR",
      replyTo: "push-00001",
      error: { code: "DESKTOP_UNAVAILABLE", retryable: true },
    });

    relay.reply = async () => ({ protocolVersion: 1, id: "desk-000002", type: "STATUS", status: {} });
    await send({ protocolVersion: 1, id: "push-00002", type: "PUSH_OPERATIONS", operations: [] });
    expect(out.at(-1)).toMatchObject({ type: "ERROR", replyTo: "push-00002", error: { code: "INTERNAL" } });

    relay.reply = () => new Promise(() => undefined);
    await send({ protocolVersion: 1, id: "push-00003", type: "PUSH_OPERATIONS", operations: [] });
    expect(out.at(-1)).toMatchObject({ type: "ERROR", replyTo: "push-00003", error: { code: "TIMEOUT" } });
  });

  it("fails operations closed until the profile encryption mode is known", async () => {
    const relay = new FakeRelay();
    relay.profile = "unknown";
    const { out, send } = runtime(relay);
    await send(hello());
    expect(out.at(-1)).toMatchObject({ type: "STATUS", status: { profile: "unknown" } });
    await send({ protocolVersion: 1, id: "push-00001", type: "PUSH_OPERATIONS", operations: [] });
    expect(out.at(-1)).toMatchObject({ replyTo: "push-00001", error: { code: "PROFILE_UNKNOWN", retryable: true } });
    expect(relay.forwarded).toEqual([]);
    // The desktop learns (or reports) the mode: operations flow.
    relay.profile = "encrypted";
    await send({ protocolVersion: 1, id: "push-00002", type: "PUSH_OPERATIONS", operations: [] });
    expect(relay.forwarded.map((request) => request.id)).toEqual(["push-00002"]);
  });

  it("re-issues desktop status, errors, and events in host-controlled form only", async () => {
    const relay = new FakeRelay();
    const { out, send } = runtime(relay);
    await send(hello());
    relay.link = "offline";
    relay.emit({
      protocolVersion: 1,
      id: "evt-000001",
      type: "STATUS",
      status: { hostVersion: "9.9.9", desktop: "live", mailbox: "full", profile: "plain" },
    });
    expect(out.at(-1)).toMatchObject({
      type: "STATUS",
      status: { hostVersion: "0.7.21", desktop: "offline", mailbox: "available" },
    });
    const before = out.length;
    relay.emit({ protocolVersion: 1, id: "evt-000002", type: "DIAGNOSTICS", diagnostics: { clip: "secret text" } });
    expect(out).toHaveLength(before);

    relay.reply = async () => ({
      protocolVersion: 1,
      id: "desk-000009",
      type: "ERROR",
      error: { code: "MAILBOX_FULL", message: "secret text leaked in a message", retryable: false },
    });
    await send({ protocolVersion: 1, id: "push-00001", type: "PUSH_OPERATIONS", operations: [] });
    expect(out.at(-1)).toMatchObject({
      replyTo: "push-00001",
      error: { code: "MAILBOX_FULL", message: "The offline mailbox is full", retryable: false },
    });
    expect(JSON.stringify(out)).not.toContain("secret text");
  });

  it("reassembles a chunked request and chunks a large reply", async () => {
    const relay = new FakeRelay();
    const { out, send } = runtime(relay);
    const big = "y".repeat(1_500_000);
    const operation = {
      schemaVersion: 1,
      operationId: "op-big",
      actorId: "browser-a",
      clock: { wallTime: 1, counter: 0, actorId: "browser-a" },
      kind: "clip-upsert",
      targetId: "clip-1",
      encryptedBody: { mode: "none", body: { content: big } },
    };
    const request = {
      protocolVersion: 1,
      id: "push-large",
      type: "PUSH_OPERATIONS",
      operations: [operation],
    } as NativeMessage;
    relay.reply = async () => ({
      protocolVersion: 1,
      id: "desk-000010",
      type: "PUSH_OPERATIONS",
      operations: [{ ...operation, operationId: "op-big-reply" }],
    });
    await send(hello(), ...splitNativeMessage(request)!);
    expect(relay.forwarded).toHaveLength(1);
    expect(relay.forwarded[0]).toEqual(request);
    // PUSH_OPERATIONS is answered with ACK, so this reply type is refused.
    expect(out.at(-1)).toMatchObject({ replyTo: "push-large", error: { code: "INTERNAL" } });

    relay.reply = async () => ({
      protocolVersion: 1,
      id: "desk-000011",
      type: "PUSH_OPERATIONS",
      operations: [{ ...operation, operationId: "op-big-reply" }],
    });
    const before = out.length;
    await send({ protocolVersion: 1, id: "pull-large", type: "PULL_OPERATIONS", since: {}, limit: 1 });
    const chunks = out.slice(before) as unknown as ChunkMessage[];
    expect(chunks.length).toBeGreaterThan(2);
    const assembler = new NativeChunkAssembler();
    const assembled = chunks.map((chunk) => assembler.accept(chunk.chunk)).at(-1);
    expect(assembled).toMatchObject({
      status: "complete",
      value: { type: "PUSH_OPERATIONS", replyTo: "pull-large", operations: [{ operationId: "op-big-reply" }] },
    });
  });

  it("answers frames in wire order even when errors are interleaved", async () => {
    const { host, out } = runtime();
    const malformed = Buffer.from([1, 0, 0, 0, 0x7b]);
    host.push(Buffer.concat([encodeFrame(hello()), malformed, encodeFrame({ protocolVersion: 1, id: "diag-00001", type: "DIAGNOSTICS" })]));
    await vi.runAllTimersAsync();
    expect(out.map((message) => message.error?.code ?? message.type)).toEqual(["STATUS", "MALFORMED_JSON", "DIAGNOSTICS"]);
  });

  it("never forwards desktop plaintext bodies to an encrypted session", async () => {
    const relay = new FakeRelay();
    const { out, send } = runtime(relay);
    await send(hello("hello-0001", { profileId: "profile-1", mode: "encrypted" }));
    relay.emit({
      protocolVersion: 1,
      id: "evt-000001",
      type: "PUSH_OPERATIONS",
      operations: [
        {
          schemaVersion: 1,
          operationId: "op-1",
          actorId: "desktop",
          clock: { wallTime: 1, counter: 0, actorId: "desktop" },
          kind: "clip-upsert",
          targetId: "clip-1",
          encryptedBody: { mode: "none", body: { content: "top secret" } },
        },
      ],
    });
    expect(JSON.stringify(out)).not.toContain("top secret");
    expect(out.at(-1)).toMatchObject({ type: "ERROR", error: { code: "PLAINTEXT_IN_ENCRYPTED_PROFILE" } });
  });

  it("answers DIAGNOSTICS locally without message content", async () => {
    const { out, send, relay } = runtime();
    await send(hello(), { protocolVersion: 1, id: "diag-00001", type: "DIAGNOSTICS" });
    expect(relay.forwarded).toEqual([]);
    expect(out.at(-1)).toEqual({
      protocolVersion: 1,
      id: "host-000002",
      type: "DIAGNOSTICS",
      replyTo: "diag-00001",
      diagnostics: {
        hostVersion: "0.7.21",
        protocolVersion: 1,
        desktop: "live",
        mailbox: "available",
        profile: "plain",
        framesIn: 2,
        framesOut: 1,
        errors: 0,
        lastErrorCode: "",
      },
    });
  });

  it("closes the relay once", () => {
    const { host, relay } = runtime();
    host.close();
    host.close();
    expect(relay.closed).toBe(true);
  });
});

describe("bundled native host process", () => {
  let outdir: string;
  let hostPath: string;

  beforeAll(async () => {
    outdir = await mkdtemp(join(tmpdir(), "kb-native-host-"));
    hostPath = (await buildNativeHost(outdir)).host;
  });

  afterAll(async () => {
    await rm(outdir, { recursive: true, force: true });
  });

  async function runHost(chunks: readonly Buffer[]) {
    // An empty config dir: no desktop endpoint, whatever this machine has.
    const child = spawn(process.execPath, [hostPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CLIPBOARD_NATIVE_HOST_CONFIG_DIR: join(outdir, "no-desktop") },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    for (const chunk of chunks) {
      const written = Promise.withResolvers<void>();
      child.stdin.write(chunk, (error) => (error ? written.reject(error) : written.resolve()));
      await written.promise;
      const turn = Promise.withResolvers<void>();
      setImmediate(turn.resolve);
      await turn.promise;
    }
    child.stdin.end();
    const exit = Promise.withResolvers<number | null>();
    child.once("error", exit.reject);
    child.once("close", exit.resolve);
    const code = await exit.promise;
    return {
      code,
      types: decodeFrames(Buffer.concat(stdout)).map((message) => message.error?.code ?? message.type),
      stderr: Buffer.concat(stderr).toString("utf8"),
    };
  }

  it("handles split headers and bodies, several frames per chunk, and exits cleanly", async () => {
    const first = encodeFrame(hello());
    const second = encodeFrame({ protocolVersion: 1, id: "diag-00001", type: "DIAGNOSTICS" });
    const result = await runHost([first.subarray(0, 2), first.subarray(2, 9), Buffer.concat([first.subarray(9), second])]);
    expect(result).toEqual({ code: 0, types: ["STATUS", "DIAGNOSTICS"], stderr: "" });
  });

  it("reports malformed JSON and oversized frames, then keeps serving", async () => {
    const malformed = Buffer.from([1, 0, 0, 0, 0x7b]);
    const oversizedHeader = Buffer.alloc(4);
    oversizedHeader.writeUInt32LE(MAX_NATIVE_MESSAGE_BYTES + 1, 0);
    const result = await runHost([
      malformed,
      oversizedHeader,
      Buffer.alloc(MAX_NATIVE_MESSAGE_BYTES + 1),
      encodeFrame(hello()),
      encodeFrame({ protocolVersion: 1, id: "push-00001", type: "PUSH_OPERATIONS", operations: [] }),
    ]);
    // The offline relay does not know the profile mode yet: operations fail closed.
    expect(result.types).toEqual(["MALFORMED_JSON", "FRAME_TOO_LARGE", "STATUS", "PROFILE_UNKNOWN"]);
    expect(result.code).toBe(0);
  });
});
