import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTauriDesktopBridge } from "../../../src/desktop-bridge/tauri";
import { DesktopCommandError } from "../../../src/desktop-bridge/errors";
import {
  IpcPayloadError,
  MAX_HISTORY_TRANSFER_CHARS,
  MAX_IPC_REQUEST_CHARS,
} from "../../../src/desktop-bridge/validation";
import { MAX_DERIVED_IMAGE_CHARS } from "../../../src/shared/derived-image";
import {
  COMMAND_METHODS,
  EVENT_METHODS,
  INVALID_IPC_PAYLOAD,
  MALFORMED_REQUESTS,
  METHOD_BINDINGS,
  NULLABLE_METHODS,
  REJECTED_RESPONSES,
  RICH_VALID_REPLIES,
  VALID_QUERY,
  VALID_RESPONSES,
  VOID_METHODS,
  commandOf,
  wireReply,
} from "./fixtures";

/**
 * The bridge is exercised exactly as a renderer sees it: `invoke` and
 * `listen` are the only mocks, and every assertion goes through the frozen
 * object that `window.clipboardDesktop` carries.
 */

const tauri = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauri.listen }));

type Method = (...args: unknown[]) => Promise<unknown>;

const bridge = createTauriDesktopBridge({ imageDragSupported: true });
const api = bridge.api as unknown as Record<string, Method>;

const REQUIRED_REPLY_METHODS = METHOD_BINDINGS.filter(
  ([method]) => !VOID_METHODS.includes(method) && !NULLABLE_METHODS.includes(method),
);
const REPLYING_METHODS = METHOD_BINDINGS.filter(([method]) => !VOID_METHODS.includes(method));
const METHOD_OF_CHANNEL = new Map(
  METHOD_BINDINGS.map(([method, args, channel]) => [channel, { method, args }]),
);

function sentRequest(call = 0): string {
  return tauri.invoke.mock.calls[call][1].requestJson as string;
}

beforeEach(() => {
  tauri.invoke.mockReset();
  tauri.listen.mockReset();
});

describe("clipboardDesktop surface", () => {
  it("exposes exactly the 61 commands, the 7 subscriptions and imageDragSupported", () => {
    expect(COMMAND_METHODS).toHaveLength(61);
    expect(EVENT_METHODS).toHaveLength(7);
    expect(Object.keys(api).sort()).toEqual(
      [...COMMAND_METHODS, ...EVENT_METHODS, "imageDragSupported"].sort(),
    );
  });

  it("reports the injected image drag support as a plain boolean", () => {
    expect(bridge.api.imageDragSupported).toBe(true);
    expect(createTauriDesktopBridge({ imageDragSupported: false }).api.imageDragSupported).toBe(false);
  });

  it("is frozen: nothing can be replaced, added or removed", () => {
    expect(Object.isFrozen(bridge.api)).toBe(true);
    expect(() => { api.queryHistory = vi.fn(); }).toThrow(TypeError);
    expect(() => { api.extra = vi.fn(); }).toThrow(TypeError);
    expect(() => { delete api.queryHistory; }).toThrow(TypeError);
    expect(Reflect.set(bridge.api, "imageDragSupported", false)).toBe(false);
    expect(bridge.api.imageDragSupported).toBe(true);
  });

  it("exposes no invoke, listen, emit or other generic escape hatch", () => {
    for (const banned of [
      "invoke",
      "listen",
      "once",
      "emit",
      "emitTo",
      "unlisten",
      "send",
      "postMessage",
      "convertFileSrc",
      "transformCallback",
      "__TAURI__",
      "__TAURI_INTERNALS__",
      "require",
      "process",
      "fs",
      "shell",
      "eval",
    ]) {
      expect(api, `must not expose "${banned}"`).not.toHaveProperty(banned);
    }
    for (const [name, value] of Object.entries(api)) {
      expect(value, `${name} must have its fixed bridge type`).toBeTypeOf(
        name === "imageDragSupported" ? "boolean" : "function",
      );
    }
  });

  it("does nothing until a method is called", () => {
    createTauriDesktopBridge({ imageDragSupported: false });
    expect(tauri.invoke).not.toHaveBeenCalled();
    expect(tauri.listen).not.toHaveBeenCalled();
  });
});

describe("command transport", () => {
  it.each(METHOD_BINDINGS)(
    "binds %s to its fixed command and validates request and reply",
    async (method, args, channel, expectedRequest) => {
      tauri.invoke.mockResolvedValueOnce(wireReply(VALID_RESPONSES[method]));

      const result = await api[method](...args);

      if (VOID_METHODS.includes(method)) expect(result).toBeUndefined();
      else expect(result).toEqual(VALID_RESPONSES[method]);
      expect(tauri.invoke).toHaveBeenCalledTimes(1);
      const call = tauri.invoke.mock.calls[0];
      // Exactly (command, { requestJson }): no channel, no extra options.
      expect(call).toHaveLength(2);
      expect(call[0]).toBe(commandOf(channel));
      expect(Object.keys(call[1])).toEqual(["requestJson"]);
      const requestJson = sentRequest();
      expect(requestJson).toBeTypeOf("string");
      expect(JSON.parse(requestJson)).toStrictEqual(expectedRequest ?? {});
      expect(requestJson).toBe(JSON.stringify(JSON.parse(requestJson)));
      expect(tauri.listen).not.toHaveBeenCalled();
    },
  );

  it("sends the empty object for no-argument commands and ignores surplus arguments", async () => {
    tauri.invoke.mockResolvedValue("null");
    await api.hideTooltip(new Event("click"));
    await api.hideArmory("junk", 1);
    expect(sentRequest(0)).toBe("{}");
    expect(sentRequest(1)).toBe("{}");
    tauri.invoke.mockResolvedValueOnce(wireReply(VALID_RESPONSES.getPayload));
    await api.getPayload("clip-1", { forged: true });
    expect(sentRequest(2)).toBe('{"id":"clip-1"}');
  });

  it("always returns a promise: invalid requests reject instead of throwing", async () => {
    let pending: Promise<unknown> | undefined;
    expect(() => { pending = api.setPinned(123, true); }).not.toThrow();
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).rejects.toBeInstanceOf(IpcPayloadError);
  });

  it("keeps concurrent calls independent", async () => {
    const replies = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
    tauri.invoke
      .mockReturnValueOnce(replies[0].promise)
      .mockReturnValueOnce(replies[1].promise);

    const first = api.getFileAvailability("clip-1");
    const second = api.getFileAvailability("clip-2");
    replies[1].resolve("true");
    replies[0].resolve("false");

    await expect(second).resolves.toBe(true);
    await expect(first).resolves.toBe(false);
    expect(tauri.invoke.mock.calls.map(([, { requestJson }]) => requestJson)).toEqual([
      '{"id":"clip-1"}',
      '{"id":"clip-2"}',
    ]);
  });
});

describe("request validation", () => {
  it.each(MALFORMED_REQUESTS)(
    "rejects a malformed %s request without invoking the backend (#%#)",
    async (method, args) => {
      await expect(api[method](...args)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
      expect(tauri.invoke).not.toHaveBeenCalled();
    },
  );

  it("rejects a request whose serialized form is over the common bound", async () => {
    const overhead = JSON.stringify({ id: "clip-1", content: "" }).length;
    tauri.invoke.mockResolvedValue(wireReply(VALID_RESPONSES.replaceItemContent));

    await api.replaceItemContent("clip-1", "x".repeat(MAX_IPC_REQUEST_CHARS - overhead));
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
    expect(sentRequest()).toHaveLength(MAX_IPC_REQUEST_CHARS);

    await expect(
      api.replaceItemContent("clip-1", "x".repeat(MAX_IPC_REQUEST_CHARS - overhead + 1)),
    ).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    expect(tauri.invoke).toHaveBeenCalledTimes(1);
  });

  it("measures the serialized text, not the source characters", async () => {
    // Every quote is escaped: half the bound in characters is the whole bound in JSON.
    const content = '"'.repeat(MAX_IPC_REQUEST_CHARS / 2);
    await expect(api.replaceItemContent("clip-1", content)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("rejects an over-long query instead of sending it", async () => {
    const query = { ...VALID_QUERY, query: "q".repeat(MAX_IPC_REQUEST_CHARS) };
    await expect(api.queryHistory(query)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("allows more than the common bound only for bounded derived raster captures", async () => {
    const dataUrl = `data:image/png;base64,${"A".repeat(2 * 1024 * 1024)}`;
    tauri.invoke.mockResolvedValue(wireReply(VALID_RESPONSES.addDerivedImage));

    await expect(api.addDerivedImage(dataUrl)).resolves.toEqual(VALID_RESPONSES.addDerivedImage);
    expect(sentRequest().length).toBeGreaterThan(MAX_IPC_REQUEST_CHARS);
    expect(sentRequest().length).toBeLessThanOrEqual(MAX_DERIVED_IMAGE_CHARS + 64);

    tauri.invoke.mockClear();
    await expect(api.replaceItemContent("clip-1", dataUrl)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("exempts history import from the common bound but keeps its own", async () => {
    const json = JSON.stringify({ items: [], padding: "p".repeat(2 * MAX_IPC_REQUEST_CHARS) });
    tauri.invoke.mockResolvedValue(wireReply(VALID_RESPONSES.importHistory));

    await expect(api.importHistory(json)).resolves.toEqual(VALID_RESPONSES.importHistory);
    expect(sentRequest().length).toBeGreaterThan(MAX_IPC_REQUEST_CHARS);

    tauri.invoke.mockClear();
    await expect(
      api.importHistory("x".repeat(MAX_HISTORY_TRANSFER_CHARS + 1)),
    ).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    expect(tauri.invoke).not.toHaveBeenCalled();
  });
});

describe("reply validation", () => {
  it.each(REQUIRED_REPLY_METHODS)("fails closed when %s receives the JSON null", async (method, args) => {
    tauri.invoke.mockResolvedValueOnce("null");

    await expect(api[method](...args)).rejects.toBeInstanceOf(IpcPayloadError);
  });

  it.each(REPLYING_METHODS)("rejects replies of %s that are not JSON text", async (method, args) => {
    for (const reply of [undefined, null, 42, true, {}, ["x"], "", "{not json", "undefined"]) {
      tauri.invoke.mockResolvedValueOnce(reply);
      await expect(api[method](...args)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    }
  });

  it.each(NULLABLE_METHODS)("resolves %s with null for the JSON null", async (method) => {
    const [, args] = METHOD_BINDINGS.find(([name]) => name === method)!;
    tauri.invoke.mockResolvedValueOnce("null");

    await expect(api[method](...args)).resolves.toBeNull();
  });

  it.each(VOID_METHODS)("resolves %s with undefined whatever the backend returns", async (method) => {
    const [, args] = METHOD_BINDINGS.find(([name]) => name === method)!;
    for (const reply of ["null", null, undefined, "{}", "not json", 42]) {
      tauri.invoke.mockResolvedValueOnce(reply);
      await expect(api[method](...args)).resolves.toBeUndefined();
    }
  });

  it.each(RICH_VALID_REPLIES)("accepts a rich valid reply for %s", async (method, reply) => {
    const [, args] = METHOD_BINDINGS.find(([name]) => name === method)!;
    tauri.invoke.mockResolvedValueOnce(wireReply(reply));

    await expect(api[method](...args)).resolves.toEqual(reply);
  });

  it.each(REJECTED_RESPONSES)("fails closed when %s replies with an unsupported shape", async (channel, reply) => {
    const { method, args } = METHOD_OF_CHANNEL.get(channel)!;
    tauri.invoke.mockResolvedValueOnce(wireReply(reply));

    await expect(api[method](...args)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
  });

  it("requires a boolean from the file availability probe", async () => {
    for (const reply of ['"true"', "1", "{}", "[]"]) {
      tauri.invoke.mockResolvedValueOnce(reply);
      await expect(api.getFileAvailability("clip-1")).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    }
  });

  it("accepts picker cancellation but rejects malformed executable responses", async () => {
    tauri.invoke.mockResolvedValueOnce("null");
    await expect(api.pickIgnoredAppExecutable()).resolves.toBeNull();
    for (const response of ["", "a\0b", "x".repeat(4097), { path: "/private" }]) {
      tauri.invoke.mockResolvedValueOnce(JSON.stringify(response));
      await expect(api.pickIgnoredAppExecutable()).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    }
  });

  it("accepts unavailable ignored icons but rejects unsafe media responses", async () => {
    tauri.invoke.mockResolvedValueOnce("null");
    await expect(api.getIgnoredAppIcon("editor.exe")).resolves.toBeNull();
    for (const response of [
      "file:///private/icon.png",
      "data:image/svg+xml;base64,eA==",
      "data:image/png;base64," + "x".repeat(65536),
    ]) {
      tauri.invoke.mockResolvedValueOnce(JSON.stringify(response));
      await expect(api.getIgnoredAppIcon("editor.exe")).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    }
  });

  it.each([
    ["rotatePassphrase", ["   ", " raw key "], { currentPassphrase: "   ", nextPassphrase: " raw key " }],
    ["enableEncryption", ["   ", " raw key "], { passphrase: "   " }],
    ["resetPassphrase", [" raw key ", "   "], { recoveryKey: " raw key ", nextPassphrase: "   " }],
  ])(
    "returns typed action errors from %s without trimming secrets",
    async (method, args, sent) => {
      for (const error of ["PASSPHRASE_INVALID", "BUSY", "WRONG_RECOVERY_KEY"]) {
        tauri.invoke.mockResolvedValueOnce(JSON.stringify({ success: false, error }));
        await expect(api[method](...args)).resolves.toEqual({ success: false, error });
      }
      expect(JSON.parse(sentRequest())).toMatchObject(sent);
      tauri.invoke.mockResolvedValueOnce(JSON.stringify({ success: false, error: "ROTATION_FAILED" }));
      await expect(api[method](...args)).rejects.toMatchObject(INVALID_IPC_PAYLOAD);
    },
  );
});

describe("lone surrogates", () => {
  it("leave the request as JSON escapes that parse back unchanged", async () => {
    tauri.invoke.mockResolvedValueOnce(wireReply(VALID_RESPONSES.updateLanguage));

    await api.updateLanguage("clip-1", "a\ud800b\udc00");

    const requestJson = sentRequest();
    expect(requestJson).toContain("\\ud800");
    expect(requestJson).toContain("\\udc00");
    // The envelope itself is well-formed text: nothing for a UTF-8 hop to corrupt.
    expect(() => encodeURIComponent(requestJson)).not.toThrow();
    expect(JSON.parse(requestJson).language).toBe("a\ud800b\udc00");
  });

  it("are restored from the escapes of a reply", async () => {
    tauri.invoke.mockResolvedValueOnce('"a\\ud800b"');
    await expect(api.exportHistory()).resolves.toBe("a\ud800b");

    tauri.invoke.mockResolvedValueOnce('{"revision":2,"reason":"pin","ids":["clip-\\udc00"]}');
    await expect(api.setPinned("clip-1", true)).resolves.toEqual({
      revision: 2,
      reason: "pin",
      ids: ["clip-\udc00"],
    });
  });
});

describe("backend failures", () => {
  it("rejects with a typed error that keeps the backend text", async () => {
    tauri.invoke.mockRejectedValueOnce("SNIPPET_TAG_CONFLICT: SNIPPET_TAG_CONFLICT");

    const error = await api.setSnippetTag("clip-1", "firma").catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(DesktopCommandError);
    expect(error).toMatchObject({
      code: "SNIPPET_TAG_CONFLICT",
      message: "SNIPPET_TAG_CONFLICT: SNIPPET_TAG_CONFLICT",
    });
  });

  it("reports a backend payload rejection exactly like a local one", async () => {
    tauri.invoke.mockRejectedValueOnce("INVALID_IPC_PAYLOAD: Invalid IPC payload");
    const remote = await api.getCryptoStatus().catch((reason: unknown) => reason);
    const local = await api.getPayload("").catch((reason: unknown) => reason);

    expect(remote).toBeInstanceOf(IpcPayloadError);
    expect(local).toBeInstanceOf(IpcPayloadError);
    expect(remote).toHaveProperty("message", "INVALID_IPC_PAYLOAD: Invalid IPC payload");
    expect(local).toHaveProperty("message", "INVALID_IPC_PAYLOAD: Invalid IPC payload");
    expect(remote).toMatchObject(INVALID_IPC_PAYLOAD);
  });

  it("lets genuine errors through untouched and keeps later calls working", async () => {
    const failure = new TypeError("window.__TAURI_INTERNALS__ is undefined");
    tauri.invoke.mockRejectedValueOnce(failure);
    await expect(api.getCryptoStatus()).rejects.toBe(failure);

    tauri.invoke.mockResolvedValueOnce(wireReply(VALID_RESPONSES.getCryptoStatus));
    await expect(api.getCryptoStatus()).resolves.toEqual(VALID_RESPONSES.getCryptoStatus);
  });

  it("does not validate a reply when the command rejected", async () => {
    tauri.invoke.mockRejectedValueOnce("RUNTIME_UNAVAILABLE: runtime is not installed");

    await expect(api.lock()).rejects.toMatchObject({ code: "RUNTIME_UNAVAILABLE" });
  });
});
