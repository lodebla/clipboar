// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_NATIVE_MESSAGE_BYTES,
  NativeChunkAssembler,
  type ChunkMessage,
  type HelloMessage,
} from "../../../src/shared/native-protocol";
import {
  createNativeHostClient,
  encodeHostFrame,
} from "../../helpers/native-host-client";

const hello = (id = "hello-0001"): HelloMessage => ({
  protocolVersion: 1,
  id,
  type: "HELLO",
  client: { kind: "chrome" },
});
const request = (type: string, id: string, body: Record<string, unknown> = {}) => ({
  protocolVersion: 1, id, type, ...body,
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
