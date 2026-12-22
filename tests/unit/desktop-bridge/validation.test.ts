import { describe, expect, it } from "vitest";
import {
  parseCryptoActionResponse,
  parseDesktopSettingsPatch,
  parseDesktopSettingsResponse,
  parseEnableEncryptionRequest,
  parseHistoryQueryRequest,
  parseOverlayStateChangedEvent,
  parseOverlayStateResponse,
  parseProfileChoiceRequest,
  parseResetPassphraseRequest,
  parseRotatePassphraseRequest,
  parseSharedSettingsPatch,
} from "../../../src/desktop-bridge/validation";
import { VALID_QUERY } from "./fixtures";
import { DEFAULT_DESKTOP_SETTINGS } from "../../../src/shared/desktop-settings";

/**
 * The validators the bridge runs on every request and reply. The native side
 * repeats the same checks (it is the trust boundary); these tests pin the
 * renderer half so a drifting contract fails here before it fails at runtime.
 */

describe("overlay warmup state parser", () => {
  it.each([null, "starting", "ready-next-open"] as const)(
    "accepts the exact four-key state with warmup %s",
    (pasteWarmup) => {
      const state = { surface: "tooltip", visible: true, target: null, pasteWarmup };

      expect(parseOverlayStateResponse(state)).toEqual(state);
      expect(parseOverlayStateChangedEvent({ type: "overlay-state-changed", state })).toEqual({
        type: "overlay-state-changed",
        state,
      });
    },
  );

  it("only accepts bounded, distinct suggestion IDs without raw target data", () => {
    const target = { label: "editor", adapter: "window-keystroke", capturedAt: 1 };
    const state = { surface: "quick-armory", visible: true, pasteWarmup: null };
    const parse = (suggestedIds: unknown) =>
      parseOverlayStateResponse({ ...state, target: { ...target, suggestedIds } });
    expect(parse(["c", "a"])?.target?.suggestedIds).toEqual(["c", "a"]);
    for (const invalid of ["a", [23], [" "], ["a", "a"], ["x".repeat(257)], [..."abcdefghi"]]) {
      expect(parse(invalid)).toBeNull();
    }
    expect(parseOverlayStateResponse({ ...state, target: { ...target, windowId: 3 } })).toBeNull();
  });

  it("keeps learning off for existing profiles and rejects non-boolean consent", () => {
    const { contextualRanking, ...legacy } = DEFAULT_DESKTOP_SETTINGS;
    expect(parseDesktopSettingsResponse(legacy)?.contextualRanking).toBe(false);
    expect(parseDesktopSettingsPatch({ contextualRanking: true })).toEqual({ contextualRanking: true });
    expect(parseDesktopSettingsResponse({ ...legacy, contextualRanking: null })).toBeNull();
    expect(parseDesktopSettingsPatch({ contextualRanking: "true" })).toBeNull();
  });

  it("rejects missing, extra, and unsupported warmup fields", () => {
    const state = { surface: "tooltip", visible: true, target: null };

    expect(parseOverlayStateResponse(state)).toBeNull();
    expect(parseOverlayStateResponse({ ...state, pasteWarmup: "ready" })).toBeNull();
    expect(parseOverlayStateResponse({ ...state, pasteWarmup: null, extra: true })).toBeNull();
  });
});

describe("history app and format query validation", () => {
  it("preserves bounded selectors and rejects hostile selectors", () => {
    const filters = { ...VALID_QUERY.filters, app: "/apps/editor", format: "png" };

    expect(parseHistoryQueryRequest({ ...VALID_QUERY, filters })?.filters).toEqual(filters);
    for (const invalid of [
      { app: 42 },
      { app: "a\0exe" },
      { app: "x".repeat(4097) },
      { format: false },
      { format: "a\0" },
      { format: "x".repeat(33) },
    ]) {
      expect(parseHistoryQueryRequest({ ...VALID_QUERY, filters: { ...filters, ...invalid } })).toBeNull();
    }
  });

  it("refuses unknown fields on an otherwise valid query", () => {
    expect(parseHistoryQueryRequest(VALID_QUERY)).toEqual(VALID_QUERY);
    expect(parseHistoryQueryRequest({ ...VALID_QUERY, command: "arbitrary-shell" })).toBeNull();
    expect(parseHistoryQueryRequest({ ...VALID_QUERY, limit: "all" })).toBeNull();
  });
});

describe("shared settings IPC contract", () => {
  it("accepts synchronized Tooltip density but rejects browser-local Popup density", () => {
    expect(parseSharedSettingsPatch({ tooltipDensity: "compact" })).toEqual({
      tooltipDensity: "compact",
    });
    expect(parseSharedSettingsPatch({ popupDensity: "compact" })).toBeNull();
  });

  it.each([
    ["armorySize", "large", "huge"],
    ["dateFormat", "absolute", "yesterday"],
    ["showAbsoluteDateInDetail", false, "yes"],
    ["linkPreviews", true, 1],
    ["tooltipDensity", "cards", "kanban"],
    ["ocrEnabled", false, "no"],
    ["colorCategory", true, null],
    ["multiPasteSeparator", "space", "tab"],
  ] as const)("validates the %s setting", (field, valid, invalid) => {
    expect(parseSharedSettingsPatch({ [field]: valid })).toEqual({
      [field]: valid,
    });
    expect(parseSharedSettingsPatch({ [field]: invalid })).toBeNull();
  });

  it("refuses unknown fields on a shared settings patch", () => {
    expect(parseSharedSettingsPatch({ themeName: "nord" })).toEqual({ themeName: "nord" });
    expect(parseSharedSettingsPatch({ themeName: "nord", command: "arbitrary-shell" })).toBeNull();
  });

  it("normalizes ignored executables and rejects hostile lists", () => {
    expect(
      parseDesktopSettingsPatch({ ignoredApps: [" C:\\Apps\\KeePass.EXE ", "c:/apps/keepass.exe"] }),
    ).toEqual({ ignoredApps: ["c:/apps/keepass.exe"] });
    expect(parseDesktopSettingsPatch({ ignoredApps: "keepass.exe" })).toBeNull();
    expect(parseDesktopSettingsPatch({ ignoredApps: ["  "] })).toBeNull();
    expect(parseDesktopSettingsPatch({ ignoredApps: ["a\0b.exe"] })).toBeNull();
    expect(
      parseDesktopSettingsPatch({ ignoredApps: Array.from({ length: 101 }, (_, i) => `${i}.exe`) }),
    ).toBeNull();
  });
});

describe("crypto policy boundary", () => {
  it.each(["", "   ", "short", "😀".repeat(1025), "x".repeat(4096)])(
    "preserves new secrets for the native policy validation (%#)",
    (passphrase) => {
      expect(parseEnableEncryptionRequest({ passphrase, recoveryConfirmation: " key " })?.passphrase).toBe(passphrase);
      expect(parseResetPassphraseRequest({ recoveryKey: " key ", nextPassphrase: passphrase })?.nextPassphrase).toBe(passphrase);
      expect(parseRotatePassphraseRequest({ currentPassphrase: "old", nextPassphrase: passphrase })?.nextPassphrase).toBe(passphrase);
      expect(parseProfileChoiceRequest({ mode: "encrypted", passphrase, recoveryConfirmation: "key" })?.passphrase).toBe(passphrase);
    },
  );

  it.each([
    "WRONG_PASSPHRASE",
    "WRONG_RECOVERY_KEY",
    "PASSPHRASE_INVALID",
    "RECOVERY_MISMATCH",
    "NO_PENDING_RECOVERY_KEY",
    "ALREADY_ENCRYPTED",
    "UNSUPPORTED_CRYPTO_MODE",
    "BUSY",
    "FAILED",
  ])("accepts typed action error %s", (error) => {
    expect(parseCryptoActionResponse({ success: false, error })).toEqual({ success: false, error });
  });

  it("rejects internal errors and unknown action response fields", () => {
    expect(parseCryptoActionResponse({ success: false, error: "AUTHENTICATION_FAILED" })).toBeNull();
    expect(parseCryptoActionResponse({ success: true, secret: "private" })).toBeNull();
  });

  it.each([
    [{ passphrase: "secret", recoveryConfirmation: "key", extra: true }],
    [{ passphrase: "x".repeat(4097), recoveryConfirmation: "key" }],
    [{ passphrase: "secret", recoveryConfirmation: "x".repeat(257) }],
  ])("bounds the enable-encryption request %#", (payload) => {
    expect(parseEnableEncryptionRequest(payload)).toBeNull();
  });
});
