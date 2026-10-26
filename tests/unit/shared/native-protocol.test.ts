import { describe, expect, it } from "vitest";
import {
  encodeNativeFrame,
  MAX_NATIVE_MESSAGE_BYTES,
  MAX_OPERATIONS_PER_MESSAGE,
  MAX_TRANSFER_BYTES,
  NativeChunkAssembler,
  NativeMessageParser,
  parseNativeMessage,
  splitNativeMessage,
  type ChunkMessage,
  type NativeMessage,
} from "../../../src/shared/native-protocol";
import { SYNC_RECORD_TYPE_BY_KIND } from "../../../src/shared/sync-contracts";

const hello = {
  protocolVersion: 1,
  id: "hello-0001",
  type: "HELLO",
  client: { kind: "chrome", extensionVersion: "0.7.21" },
};

function frame(message: unknown): Uint8Array {
  return encodeNativeFrame(message)!;
}

function rawFrame(body: string | Uint8Array, declaredLength?: number): Uint8Array {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const out = new Uint8Array(4 + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, declaredLength ?? bytes.byteLength, true);
  out.set(bytes, 4);
  return out;
}

const message = (value: unknown) => ({ ok: true, value });

function operation(id: string, mode: "encrypted" | "plain" = "encrypted") {
  return {
    schemaVersion: 1,
    operationId: id,
    actorId: "browser-a",
    clock: { wallTime: 10, counter: 0, actorId: "browser-a" },
    kind: "pin-set",
    targetId: "clip-1",
    encryptedBody:
      mode === "plain"
        ? { mode: "none", body: { isPinned: true, preview: "secret" } }
        : {
            mode: "aes-256-gcm",
            keyVersion: 1,
            nonce: "AAAAAAAAAAAAAAAA",
            ciphertext: "AAAAAAAAAAAAAAAAAAAAAAAA",
            aad: {
              profileId: "profile-1",
              recordType: SYNC_RECORD_TYPE_BY_KIND["pin-set"],
              recordId: "clip-1",
              schemaVersion: 1,
            },
          },
  };
}

describe("NativeMessageParser", () => {
  it("parses one message split across arbitrary chunks", () => {
    const bytes = frame(hello);
    for (let split = 1; split < bytes.byteLength; split += 1) {
      const parser = new NativeMessageParser({ maxBytes: 1_048_576 });
      expect(parser.push(bytes.subarray(0, split))).toEqual([]);
      expect(parser.push(bytes.subarray(split))).toEqual([message(hello)]);
    }
  });

  it("keeps wire order across valid frames and malformed JSON or UTF-8", () => {
    const parser = new NativeMessageParser();
    const second = { ...hello, id: "hello-0002" };
    const chunk = new Uint8Array([...frame(hello), ...rawFrame("{"), ...rawFrame(new Uint8Array([0xff])), ...frame(second)]);
    expect(parser.push(chunk)).toEqual([
      message(hello),
      { ok: false, code: "MALFORMED_JSON" },
      { ok: false, code: "MALFORMED_JSON" },
      message(second),
    ]);
  });

  it("reports an oversized frame, skips its body as it streams, and stays aligned", () => {
    const parser = new NativeMessageParser();
    const oversized = MAX_NATIVE_MESSAGE_BYTES + 10;
    expect(parser.push(rawFrame(new Uint8Array(0), oversized))).toEqual([{ ok: false, code: "FRAME_TOO_LARGE" }]);
    // The body arrives in pieces; the last piece is followed by a valid frame.
    expect(parser.push(new Uint8Array(oversized - 3))).toEqual([]);
    expect(parser.push(new Uint8Array([...new Uint8Array(3), ...frame(hello)]))).toEqual([message(hello)]);
  });

  it("refuses to encode a frame above the protocol limit", () => {
    expect(encodeNativeFrame({ blob: "x".repeat(MAX_NATIVE_MESSAGE_BYTES) })).toBeNull();
  });
});

describe("chunked transfers", () => {
  const large = (size: number): NativeMessage => ({
    protocolVersion: 1,
    id: "push-large1",
    type: "PUSH_OPERATIONS",
    operations: [
      {
        ...operation("op-image"),
        encryptedBody: { mode: "none", body: { content: "é".repeat(size) } },
      } as never,
    ],
  });

  it("sends a small message as-is and a large one as frame-sized chunks that reassemble exactly", () => {
    expect(splitNativeMessage(hello as NativeMessage)).toEqual([hello]);
    const original = large(1_500_000);
    const parts = splitNativeMessage(original)!;
    expect(parts.length).toBeGreaterThan(2);
    const assembler = new NativeChunkAssembler();
    const results = parts.map((part) => {
      expect(encodeNativeFrame(part)).not.toBeNull();
      const parsed = parseNativeMessage(part, "to-host");
      expect(parsed.ok).toBe(true);
      return assembler.accept((part as ChunkMessage).chunk);
    });
    expect(results.at(-1)).toEqual({ status: "complete", value: original });
    expect(results.slice(0, -1).every((result) => result.status === "pending")).toBe(true);
  });

  it("drops a transfer whose chunks arrive out of order or mixed", () => {
    const parts = splitNativeMessage(large(1_500_000))! as ChunkMessage[];
    const assembler = new NativeChunkAssembler();
    expect(assembler.accept(parts[0]!.chunk)).toEqual({ status: "pending" });
    expect(assembler.accept(parts[2]!.chunk)).toEqual({ status: "invalid", transferId: "push-large1" });
    // After the failure a mid-transfer chunk cannot start a new one.
    expect(assembler.accept(parts[1]!.chunk)).toMatchObject({ status: "invalid" });
    expect(assembler.accept({ ...parts[0]!.chunk })).toEqual({ status: "pending" });
    expect(assembler.accept({ ...parts[1]!.chunk, transferId: "other-transfer" })).toMatchObject({
      status: "invalid",
    });
  });

  it("refuses to split beyond the transfer limit", () => {
    expect(splitNativeMessage(large(Math.ceil(MAX_TRANSFER_BYTES / 2) + 1))).toBeNull();
  });
});

describe("parseNativeMessage", () => {
  it("accepts a well-formed HELLO and normalizes it", () => {
    expect(parseNativeMessage(hello, "to-host")).toEqual({ ok: true, message: hello });
  });

  it.each([
    [{ ...hello, protocolVersion: 2 }, "UNSUPPORTED_VERSION", "hello-0001"],
    [{ ...hello, id: "bad id" }, "INVALID_ID", undefined],
    [{ ...hello, type: "READ" }, "UNKNOWN_TYPE", "hello-0001"],
    [{ ...hello, type: "STATUS" }, "UNKNOWN_TYPE", "hello-0001"],
    [{ ...hello, extra: true }, "INVALID_MESSAGE", "hello-0001"],
    [{ ...hello, client: { kind: "safari" } }, "INVALID_MESSAGE", "hello-0001"],
    [[hello], "INVALID_MESSAGE", undefined],
  ])("rejects %j with %s", (value, code, replyTo) => {
    const result = parseNativeMessage(value, "to-host");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(code);
    expect(result.replyTo).toBe(replyTo);
  });

  it("announces the supported versions when the version is unsupported", () => {
    const result = parseNativeMessage({ ...hello, protocolVersion: 9 }, "to-host");
    expect(result).toMatchObject({ ok: false, error: { supportedVersions: [1] } });
  });

  it("validates relayed operations and rejects plaintext bodies for encrypted sessions", () => {
    const push = { protocolVersion: 1, id: "push-0001", type: "PUSH_OPERATIONS" };
    expect(parseNativeMessage({ ...push, operations: [operation("op-1")] }, "to-host").ok).toBe(true);
    const plain = { ...push, operations: [operation("op-1"), operation("op-2", "plain")] };
    expect(parseNativeMessage(plain, "to-host").ok).toBe(true);
    expect(parseNativeMessage(plain, "to-host", { requireEncryptedBodies: true })).toMatchObject({
      ok: false,
      error: { code: "PLAINTEXT_IN_ENCRYPTED_PROFILE" },
    });
    expect(parseNativeMessage(plain, "to-browser", { requireEncryptedBodies: true }).ok).toBe(false);

    const duplicate = { ...push, operations: [operation("op-1"), operation("op-1")] };
    expect(parseNativeMessage(duplicate, "to-host").ok).toBe(false);
    const tooMany = {
      ...push,
      operations: Array.from({ length: MAX_OPERATIONS_PER_MESSAGE + 1 }, (_, index) => operation(`op-${index}`)),
    };
    expect(parseNativeMessage(tooMany, "to-host").ok).toBe(false);
  });

  it("carries both ephemeral keys, the wrapped key, and the signature only on key-session replies", () => {
    const request = {
      protocolVersion: 1,
      id: "key-00001",
      type: "OPEN_KEY_SESSION",
      session: {
        profileId: "profile-1",
        pairingId: "pairing-01",
        browserEphemeralKey: "QkVwaA",
        nonce: "bm9uY2U",
        browserSignature: "c2lnbmVk",
      },
    };
    expect(parseNativeMessage(request, "to-host").ok).toBe(true);
    expect(parseNativeMessage({ ...request, replyTo: "key-00001" }, "to-browser").ok).toBe(false);
    const reply = {
      ...request,
      id: "key-00002",
      replyTo: "key-00001",
      session: {
        ...request.session,
        desktopEphemeralKey: "REVwaA",
        wrappedKey: "d3JhcHBlZA",
        signature: "c2ln",
        expiresAt: 300,
      },
    };
    expect(parseNativeMessage(reply, "to-browser").ok).toBe(true);
    expect(parseNativeMessage(reply, "to-host").ok).toBe(false);
    const { desktopEphemeralKey: _omitted, ...withoutDesktopKey } = reply.session;
    expect(parseNativeMessage({ ...reply, session: withoutDesktopKey }, "to-browser").ok).toBe(false);
    const { browserSignature: _unsigned, ...unsigned } = request.session;
    expect(parseNativeMessage({ ...request, session: unsigned }, "to-host").ok).toBe(false);
  });

  it("requires the displayed pairing code in a pairing request", () => {
    const request = {
      protocolVersion: 1,
      id: "pair-00001",
      type: "PAIR_REQUEST",
      pairing: { browserIdentityKey: "U1BLSQ", browserLabel: "Chrome", pairingCode: "K7Q2M9" },
    };
    expect(parseNativeMessage(request, "to-host").ok).toBe(true);
    expect(parseNativeMessage({ ...request, pairing: { ...request.pairing, pairingCode: "k7" } }, "to-host").ok).toBe(
      false,
    );
  });

  it("keeps revision-vector actors named like prototype keys as data", () => {
    const pull = parseNativeMessage(
      JSON.parse(
        '{"protocolVersion":1,"id":"pull-00001","type":"PULL_OPERATIONS","limit":5,"since":{"__proto__":{"wallTime":3,"counter":1}}}',
      ),
      "to-host",
    );
    expect(pull.ok).toBe(true);
    if (!pull.ok || pull.message.type !== "PULL_OPERATIONS") return;
    expect(Object.keys(pull.message.since)).toEqual(["__proto__"]);
    expect(JSON.parse(JSON.stringify(pull.message.since))).toEqual(
      JSON.parse('{"__proto__":{"wallTime":3,"counter":1}}'),
    );
    expect(Object.getPrototypeOf(pull.message.since)).toBe(Object.prototype);
  });
});
