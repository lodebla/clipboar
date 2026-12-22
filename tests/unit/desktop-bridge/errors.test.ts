import { describe, expect, it } from "vitest";
import {
  DesktopCommandError,
  normalizeInvokeError,
} from "../../../src/desktop-bridge/errors";
import { IpcPayloadError } from "../../../src/desktop-bridge/validation";

/**
 * The native side rejects `invoke` with the text `<CODE>: <description>`.
 * The renderer matches codes with `includes` on `message` and checks
 * `code` on typed payload errors, so both must survive normalization.
 */

describe("normalizeInvokeError", () => {
  it("passes real errors through untouched", () => {
    const failure = new TypeError("window.__TAURI_INTERNALS__ is undefined");
    const payload = new IpcPayloadError();

    expect(normalizeInvokeError(failure)).toBe(failure);
    expect(normalizeInvokeError(payload)).toBe(payload);
  });

  it.each([
    ["SNIPPET_TAG_CONFLICT: SNIPPET_TAG_CONFLICT", "SNIPPET_TAG_CONFLICT", "SNIPPET_TAG_CONFLICT: SNIPPET_TAG_CONFLICT"],
    ["SHORTCUT_CONFLICT: toggleTooltip,toggleArmory", "SHORTCUT_CONFLICT", "SHORTCUT_CONFLICT: toggleTooltip,toggleArmory"],
    ["HISTORY_EXPORT_TOO_LARGE", "HISTORY_EXPORT_TOO_LARGE", "HISTORY_EXPORT_TOO_LARGE"],
    ["BUSY:no space after the colon", "BUSY", "BUSY:no space after the colon"],
    ["  RUNTIME_UNAVAILABLE: the runtime is not installed \n", "RUNTIME_UNAVAILABLE", "RUNTIME_UNAVAILABLE: the runtime is not installed"],
  ])("types the leading code of the text %j", (text, code, message) => {
    const error = normalizeInvokeError(text);

    expect(error).toBeInstanceOf(DesktopCommandError);
    expect(error).not.toBeInstanceOf(IpcPayloadError);
    expect(error).toMatchObject({ name: "DesktopCommandError", code, message });
  });

  it("keeps the full backend text so substring checks on the code keep working", () => {
    const error = normalizeInvokeError("SHORTCUT_CONFLICT: toggleTooltip,toggleArmory");

    expect(error.message.includes("SHORTCUT_CONFLICT")).toBe(true);
    expect(error.message.includes("HISTORY_EXPORT_TOO_LARGE")).toBe(false);
  });

  it("turns a backend payload rejection into the error local validation throws", () => {
    const remote = normalizeInvokeError("INVALID_IPC_PAYLOAD: Invalid IPC payload");
    const local = new IpcPayloadError();

    expect(remote).toBeInstanceOf(IpcPayloadError);
    expect(remote).toMatchObject({ code: "INVALID_IPC_PAYLOAD" });
    expect(remote.message).toBe(local.message);
    expect(normalizeInvokeError("INVALID_IPC_PAYLOAD")).toBeInstanceOf(IpcPayloadError);
  });

  it("states the rust text by default, so local and remote rejections are identical", () => {
    const error = new IpcPayloadError();

    expect(error.message).toBe("INVALID_IPC_PAYLOAD: Invalid IPC payload");
    expect(error.code).toBe("INVALID_IPC_PAYLOAD");
    expect(error).toBeInstanceOf(Error);
  });

  it.each([
    [JSON.stringify({ code: "SNIPPET_TAG_CONFLICT", message: "tag firma is already assigned" }), "SNIPPET_TAG_CONFLICT", "SNIPPET_TAG_CONFLICT: tag firma is already assigned"],
    [JSON.stringify({ code: "SHORTCUT_CONFLICT", message: "SHORTCUT_CONFLICT: a,b" }), "SHORTCUT_CONFLICT", "SHORTCUT_CONFLICT: a,b"],
    [{ code: "SHORTCUT_CONFLICT", message: "SHORTCUT_CONFLICT" }, "SHORTCUT_CONFLICT", "SHORTCUT_CONFLICT"],
    [{ code: "HISTORY_EXPORT_TOO_LARGE" }, "HISTORY_EXPORT_TOO_LARGE", "HISTORY_EXPORT_TOO_LARGE"],
    [{ code: "BUSY", message: "   " }, "BUSY", "BUSY"],
    [{ code: 7, message: "SNIPPET_TAG_CONFLICT: only the text names the code" }, "SNIPPET_TAG_CONFLICT", "SNIPPET_TAG_CONFLICT: only the text names the code"],
  ])("reads the code and message of the object form %j", (rejection, code, message) => {
    const error = normalizeInvokeError(rejection);

    expect(error).toBeInstanceOf(DesktopCommandError);
    expect(error).toMatchObject({ code, message });
  });

  it("types a backend payload rejection that arrives as an object", () => {
    const error = normalizeInvokeError({ code: "INVALID_IPC_PAYLOAD", message: "Invalid IPC payload" });

    expect(error).toBeInstanceOf(IpcPayloadError);
    expect(error.message).toBe("INVALID_IPC_PAYLOAD: Invalid IPC payload");
  });

  it.each([
    "Error: boom",
    "something went wrong",
    "lowercase_code: details",
    "Mixed_Case: details",
    "9ABC: details",
    "ABC-DEF: details",
    "ABC DEF: details",
    "{broken json",
  ])("keeps the text %j without a leading code as a plain error", (text) => {
    const error = normalizeInvokeError(text);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(DesktopCommandError);
    expect(error.message).toBe(text);
  });

  it.each([
    [{ code: "lower", message: "boom" }, "boom"],
    [{ message: "prose" }, "prose"],
  ])("keeps the message of %j without a usable code as a plain error", (rejection, message) => {
    const error = normalizeInvokeError(rejection);

    expect(error).not.toBeInstanceOf(DesktopCommandError);
    expect(error.message).toBe(message);
  });

  it.each(["", "   \n", "{}", '{"foo":1}', null, undefined, 42, true, {}, { code: "lower" }])(
    "falls back to a generic failure for %j",
    (rejection) => {
      const error = normalizeInvokeError(rejection);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(DesktopCommandError);
      expect(error.message).toBe("Desktop command failed");
    },
  );
});
