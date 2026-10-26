import { describe, expect, it } from "vitest";
import {
  normalizeRecoveryKey,
  passphraseIssue,
} from "../../../src/shared/passphrase-policy";

describe("shared passphrase policy", () => {
  it("rejects fewer than eight Unicode code points and accepts eight", () => {
    expect(passphraseIssue("1234567")).toBe("too-short");
    expect(passphraseIssue("12345678")).toBeNull();
  });

  it("limits passphrases to 1024 Unicode code points", () => {
    expect(passphraseIssue("a".repeat(1024))).toBeNull();
    expect(passphraseIssue("a".repeat(1025))).toBe("too-long");
  });

  it("counts an astral character as one code point", () => {
    expect(passphraseIssue("😀".repeat(7))).toBe("too-short");
    expect(passphraseIssue("😀".repeat(8))).toBeNull();
    expect(passphraseIssue("😀".repeat(1024))).toBeNull();
    expect(passphraseIssue("😀".repeat(1025))).toBe("too-long");
  });

  it("distinguishes empty and whitespace-only input", () => {
    expect(passphraseIssue("")).toBe("empty");
    expect(passphraseIssue(" \t\n\u00a0")).toBe("whitespace");
  });

  it("preserves leading and trailing spaces as passphrase content", () => {
    expect(passphraseIssue("  abcdef  ")).toBeNull();
  });
});

describe("recovery key normalization", () => {
  const expected = "ABCDE-FGHIJ-KLMNO-PQRST-UVWXY-23456-789AB-CDEFG";

  it.each([
    [expected.toLowerCase(), expected],
    [expected.replaceAll("-", " "), expected],
    [expected.replaceAll("-", ""), expected],
    ["abcde fghij-klmno pqrst-uvwxy 23456-789ab cdefg", expected],
  ])("normalizes %s to canonical groups", (input, canonical) => {
    expect(normalizeRecoveryKey(input)).toBe(canonical);
  });
});
