import { describe, expect, it } from "vitest";
import {
  COMMAND_BINDINGS,
  EVENT_BINDINGS,
  decodeJsonText,
} from "../../../src/desktop-bridge/bindings";
import {
  DESKTOP_IPC_CHANNELS,
  DESKTOP_IPC_EVENTS,
  SETUP_IPC_CHANNELS,
} from "../../../src/desktop-bridge/channels";
import { IpcPayloadError } from "../../../src/desktop-bridge/validation";
import { MAX_DERIVED_IMAGE_CHARS } from "../../../src/shared/derived-image";
import {
  COMMAND_METHODS,
  EVENT_BINDINGS as EVENT_FIXTURES,
  METHOD_BINDINGS,
  NULLABLE_METHODS,
  VOID_METHODS,
  commandOf,
} from "./fixtures";

/**
 * The binding tables are the whole contract between the renderer and the
 * Rust command table: one frozen channel, one fixed command per method.
 */

const commandRows = Object.entries(COMMAND_BINDINGS);
const channels: string[] = [
  ...Object.values(DESKTOP_IPC_CHANNELS),
  ...Object.values(SETUP_IPC_CHANNELS),
];

describe("COMMAND_BINDINGS", () => {
  it("has one binding per command method of the frozen API", () => {
    expect(Object.keys(COMMAND_BINDINGS).sort()).toEqual([...COMMAND_METHODS].sort());
  });

  it("covers every frozen request channel exactly once", () => {
    expect(channels).toHaveLength(61);
    expect(commandRows.map(([, binding]) => binding.channel).sort()).toEqual([...channels].sort());
  });

  it("names each command after its channel as the Rust command table does", () => {
    for (const [method, binding] of commandRows) {
      expect(binding.command, method).toBe(commandOf(binding.channel));
      expect(binding.command, method).toMatch(/^[a-z]+(_[a-z]+)+$/);
    }
    expect(new Set(commandRows.map(([, binding]) => binding.command)).size).toBe(61);
  });

  it("binds each method to the channel the renderer contract documents", () => {
    for (const [method, , channel] of METHOD_BINDINGS) {
      expect(COMMAND_BINDINGS[method as keyof typeof COMMAND_BINDINGS].channel, method).toBe(channel);
    }
  });

  it("gives every binding a request builder and a reply decoder", () => {
    for (const [method, binding] of commandRows) {
      expect(binding.request, method).toBeTypeOf("function");
      expect(binding.reply, method).toBeTypeOf("function");
    }
  });

  it("lifts the request bound only for derived images and history import", () => {
    const overridden = commandRows
      .filter(([, binding]) => binding.maxRequestChars !== undefined)
      .map(([method]) => method)
      .sort();

    expect(overridden).toEqual(["addDerivedImage", "importHistory"]);
    expect(COMMAND_BINDINGS.addDerivedImage.maxRequestChars).toBe(MAX_DERIVED_IMAGE_CHARS + 64);
    expect(COMMAND_BINDINGS.importHistory.maxRequestChars).toBe(Infinity);
  });

  it("classifies the void and nullable replies the renderer contract names", () => {
    expect(VOID_METHODS).toHaveLength(9);
    expect(NULLABLE_METHODS).toHaveLength(5);
    for (const method of VOID_METHODS) {
      const binding = COMMAND_BINDINGS[method as keyof typeof COMMAND_BINDINGS];
      expect(binding.reply("anything at all"), method).toBeUndefined();
      expect(binding.reply(undefined), method).toBeUndefined();
    }
    for (const method of NULLABLE_METHODS) {
      const binding = COMMAND_BINDINGS[method as keyof typeof COMMAND_BINDINGS];
      expect(binding.reply("null"), method).toBeNull();
    }
  });
});

describe("EVENT_BINDINGS", () => {
  it("has one binding per subscription of the frozen API", () => {
    expect(Object.keys(EVENT_BINDINGS).sort()).toEqual(EVENT_FIXTURES.map(([method]) => method).sort());
  });

  it("covers every frozen event exactly once", () => {
    expect(Object.values(EVENT_BINDINGS).map((binding) => binding.event).sort()).toEqual(
      Object.values(DESKTOP_IPC_EVENTS).sort(),
    );
  });

  it("binds each subscription to the event the renderer contract documents", () => {
    for (const [method, event] of EVENT_FIXTURES) {
      expect(EVENT_BINDINGS[method as keyof typeof EVENT_BINDINGS].event, method).toBe(event);
    }
  });

  it("never reuses a request channel as an event name", () => {
    for (const binding of Object.values(EVENT_BINDINGS)) {
      expect(channels).not.toContain(binding.event);
      expect(binding.parse).toBeTypeOf("function");
    }
  });
});

describe("decodeJsonText", () => {
  it.each([
    ["null", null],
    ["true", true],
    ["42", 42],
    ['"text"', "text"],
    ['{"a":[1,2]}', { a: [1, 2] }],
    ['"a\\ud800b"', "a\ud800b"],
  ])("decodes the JSON text %s", (text, value) => {
    expect(decodeJsonText(text)).toStrictEqual(value);
  });

  it.each([undefined, null, 42, true, {}, [], "", "{not json", "undefined", "'single'"])(
    "rejects %j with a payload error",
    (text) => {
      expect(() => decodeJsonText(text)).toThrow(IpcPayloadError);
    },
  );
});
