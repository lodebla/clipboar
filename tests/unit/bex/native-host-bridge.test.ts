import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_TRANSFER_BYTES,
  NativeChunkAssembler,
  splitNativeMessage,
  type ChunkMessage,
  type NativeMessage,
} from "../../../src/shared/native-protocol";
import {
  createNativeHostBridge,
  NATIVE_RECONNECT_MAX_MS,
  nativeReconnectDelay,
  type NativeBridgeStatus,
  type NativePortLike,
} from "../../../src-bex/native-host-bridge";

class FakePort implements NativePortLike {
  sent: Array<Record<string, unknown>> = [];
  disconnected = false;
  private messageListeners: Array<(message: unknown) => void> = [];
  private disconnectListeners: Array<(port: unknown) => void> = [];
  onMessage = { addListener: (listener: (message: unknown) => void) => this.messageListeners.push(listener) };
  onDisconnect = { addListener: (listener: (port: unknown) => void) => this.disconnectListeners.push(listener) };
  postMessage(message: unknown): void {
    this.sent.push(message as Record<string, unknown>);
  }
  disconnect(): void {
    this.disconnected = true;
  }
  receive(message: unknown): void {
    for (const listener of this.messageListeners) listener(message);
  }
  /** The browser closed the port (host missing or exited). */
  drop(): void {
    for (const listener of this.disconnectListeners) listener(this);
  }
  status(
    desktop: "live" | "offline",
    replyTo: string | undefined = this.sent[0]!.id as string,
    profile: "plain" | "encrypted" | "unknown" = "plain",
  ): void {
    this.receive({
      protocolVersion: 1,
      id: `status-${replyTo ?? "event"}`.slice(0, 64),
      type: "STATUS",
      ...(replyTo === undefined ? {} : { replyTo }),
      status: { hostVersion: "0.7.21", desktop, mailbox: "available", profile },
    });
  }
}

function setup(options: { encrypted?: boolean; connectFails?: boolean } = {}) {
  const ports: FakePort[] = [];
  const statuses: NativeBridgeStatus[] = [];
  const events: unknown[] = [];
  let ids = 0;
  const connect = vi.fn(() => {
    if (options.connectFails) throw new Error("unavailable");
    const port = new FakePort();
    ports.push(port);
    return port;
  });
  const bridge = createNativeHostBridge({
    connect,
    hello: {
      client: { kind: "chrome", extensionVersion: "0.7.21" },
      ...(options.encrypted ? { profile: { profileId: "profile-1", mode: "encrypted" as const } } : {}),
    },
    onStatus: (status) => statuses.push(status),
    onMessage: (message) => events.push(message),
    random: () => 0.5,
    newId: () => `msg-${String(++ids).padStart(6, "0")}`,
  });
  return { bridge, ports, statuses, events, connect };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("nativeReconnectDelay", () => {
  it("doubles from one second, caps at 30 s, and keeps jitter within the upper half", () => {
    expect(nativeReconnectDelay(0, () => 0)).toBe(500);
    expect(nativeReconnectDelay(0, () => 1)).toBe(1_000);
    expect(nativeReconnectDelay(3, () => 0.5)).toBe(6_000);
    expect(nativeReconnectDelay(20, () => 1)).toBe(NATIVE_RECONNECT_MAX_MS);
    expect(nativeReconnectDelay(20, () => 0)).toBe(NATIVE_RECONNECT_MAX_MS / 2);
  });
});

describe("native host bridge", () => {
  it("performs the versioned handshake and reports the desktop link", () => {
    const { bridge, ports, statuses } = setup();
    bridge.start();
    expect(ports[0]!.sent).toEqual([
      {
        protocolVersion: 1,
        id: "msg-000001",
        type: "HELLO",
        client: { kind: "chrome", extensionVersion: "0.7.21" },
      },
    ]);
    expect(bridge.status()).toEqual({ sync: "connecting" });
    ports[0]!.status("live");
    expect(bridge.status()).toEqual({ sync: "live", desktop: "live", mailbox: "available", profile: "plain" });
    expect(statuses.map((status) => status.sync)).toEqual(["connecting", "live"]);
  });

  it("reconnects with capped exponential backoff and resets it after a handshake", () => {
    const { bridge, ports, connect } = setup();
    bridge.start();
    // Host missing: every port drops right away.
    const expected = [750, 1_500, 3_000, 6_000, 12_000, 22_500, 22_500];
    for (const delay of expected) {
      ports.at(-1)!.drop();
      const calls = connect.mock.calls.length;
      vi.advanceTimersByTime(delay - 1);
      expect(connect).toHaveBeenCalledTimes(calls);
      vi.advanceTimersByTime(1);
      expect(connect).toHaveBeenCalledTimes(calls + 1);
    }
    expect(bridge.status()).toMatchObject({ sync: "connecting" });
    ports.at(-1)!.status("offline");
    ports.at(-1)!.drop();
    expect(bridge.status()).toEqual({ sync: "offline", lastError: "HOST_UNAVAILABLE" });
    const calls = connect.mock.calls.length;
    vi.advanceTimersByTime(750);
    expect(connect).toHaveBeenCalledTimes(calls + 1);
  });

  it("keeps retrying when native messaging itself is unavailable", () => {
    const { bridge, connect } = setup({ connectFails: true });
    bridge.start();
    expect(bridge.status()).toEqual({ sync: "offline", lastError: "HOST_UNAVAILABLE" });
    vi.advanceTimersByTime(750);
    expect(connect).toHaveBeenCalledTimes(2);
    bridge.stop();
    vi.advanceTimersByTime(60_000);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("drops a host that does not answer HELLO in time", () => {
    const { bridge, ports } = setup();
    bridge.start();
    vi.advanceTimersByTime(10_000);
    expect(ports[0]!.disconnected).toBe(true);
    expect(bridge.status()).toEqual({ sync: "error", lastError: "TIMEOUT" });
  });

  it("correlates replies, surfaces structured errors, and rejects pending requests on disconnect", async () => {
    const { bridge, ports } = setup();
    await expect(bridge.request({ type: "DIAGNOSTICS" })).rejects.toMatchObject({ code: "NOT_CONNECTED" });
    bridge.start();
    const port = ports[0]!;
    port.status("offline");

    const pull = bridge.request({ type: "PULL_OPERATIONS", since: {}, limit: 10 });
    const pushed = bridge.request({ type: "PUSH_OPERATIONS", operations: [] });
    const [, pullRequest, pushRequest] = port.sent;
    port.receive({
      protocolVersion: 1,
      id: "err-000001",
      type: "ERROR",
      replyTo: pushRequest!.id,
      error: { code: "DESKTOP_UNAVAILABLE", message: "offline", retryable: true },
    });
    await expect(pushed).rejects.toMatchObject({ code: "DESKTOP_UNAVAILABLE", retryable: true });
    port.receive({
      protocolVersion: 1,
      id: "ops-000001",
      type: "PUSH_OPERATIONS",
      replyTo: pullRequest!.id,
      operations: [],
    });
    await expect(pull).resolves.toMatchObject({ type: "PUSH_OPERATIONS", operations: [] });

    const lost = bridge.request({ type: "DIAGNOSTICS" });
    port.drop();
    await expect(lost).rejects.toMatchObject({ code: "DISCONNECTED" });
  });

  it("times out an unanswered request", async () => {
    const { bridge, ports } = setup();
    bridge.start();
    ports[0]!.status("live");
    const request = bridge.request({ type: "DIAGNOSTICS" });
    vi.advanceTimersByTime(30_000);
    await expect(request).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("splits a large request into chunks and reassembles a chunked reply", async () => {
    const { bridge, ports } = setup();
    bridge.start();
    const port = ports[0]!;
    port.status("live");
    const content = "x".repeat(1_500_000);
    const operation = {
      schemaVersion: 1 as const,
      operationId: "op-image",
      actorId: "browser-a",
      clock: { wallTime: 1, counter: 0, actorId: "browser-a" },
      kind: "clip-upsert" as const,
      targetId: "clip-1",
      encryptedBody: { mode: "none" as const, body: { content } },
    };
    const pushed = bridge.request({ type: "PUSH_OPERATIONS", operations: [operation] });
    const chunks = port.sent.slice(1) as unknown as ChunkMessage[];
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((chunk) => chunk.type === "CHUNK")).toBe(true);
    const assembler = new NativeChunkAssembler();
    const assembled = chunks.map((chunk) => assembler.accept(chunk.chunk)).at(-1);
    expect(assembled).toMatchObject({ status: "complete", value: { type: "PUSH_OPERATIONS" } });
    const requestId = (assembled as { value: { id: string } }).value.id;
    port.receive({
      protocolVersion: 1,
      id: "ack-000001",
      type: "ACK",
      replyTo: requestId,
      ack: { actorId: "desktop", vector: {} },
    });
    await expect(pushed).resolves.toMatchObject({ type: "ACK" });

    const pull = bridge.request({ type: "PULL_OPERATIONS", since: {}, limit: 1 });
    const pullId = port.sent.at(-1)!.id as string;
    const reply = {
      protocolVersion: 1,
      id: "ops-000002",
      type: "PUSH_OPERATIONS",
      replyTo: pullId,
      operations: [{ ...operation, operationId: "op-remote" }],
    } as NativeMessage;
    for (const part of splitNativeMessage(reply)!) port.receive(part);
    await expect(pull).resolves.toMatchObject({ operations: [{ operationId: "op-remote" }] });

    const tooLarge = bridge.request({
      type: "PUSH_OPERATIONS",
      operations: [{ ...operation, encryptedBody: { mode: "none", body: { content: "x".repeat(MAX_TRANSFER_BYTES) } } }],
    });
    await expect(tooLarge).rejects.toMatchObject({ code: "FRAME_TOO_LARGE", retryable: false });
  });

  it("enables the plaintext guard when the host reports an encrypted profile", () => {
    const { bridge, ports, events } = setup();
    bridge.start();
    const port = ports[0]!;
    port.status("live", undefined, "encrypted");
    port.status("live", port.sent[0]!.id as string, "encrypted");
    expect(bridge.status()).toMatchObject({ profile: "encrypted" });
    port.receive({
      protocolVersion: 1,
      id: "evt-000009",
      type: "PUSH_OPERATIONS",
      operations: [
        {
          schemaVersion: 1,
          operationId: "op-9",
          actorId: "desktop",
          clock: { wallTime: 1, counter: 0, actorId: "desktop" },
          kind: "pin-set",
          targetId: "clip-1",
          encryptedBody: { mode: "none", body: { isPinned: true } },
        },
      ],
    });
    expect(events).toEqual([]);
  });

  it("ignores invalid host output and plaintext operations in an encrypted session", () => {
    const { bridge, ports, events } = setup({ encrypted: true });
    bridge.start();
    const port = ports[0]!;
    port.receive({ type: "STATUS", status: {} });
    port.status("live", "someone-else");
    expect(bridge.status()).toEqual({ sync: "connecting" });
    port.status("live");

    port.receive({
      protocolVersion: 1,
      id: "evt-000001",
      type: "PUSH_OPERATIONS",
      operations: [
        {
          schemaVersion: 1,
          operationId: "op-1",
          actorId: "desktop",
          clock: { wallTime: 1, counter: 0, actorId: "desktop" },
          kind: "pin-set",
          targetId: "clip-1",
          encryptedBody: { mode: "none", body: { isPinned: true } },
        },
      ],
    });
    port.receive({ protocolVersion: 1, id: "evt-000002", type: "LOCK", reason: "desktop-locked" });
    expect(events).toEqual([
      { protocolVersion: 1, id: "evt-000002", type: "LOCK", reason: "desktop-locked" },
    ]);
  });
});
