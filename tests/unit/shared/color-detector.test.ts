import { describe, expect, it } from "vitest";
import { detectColor } from "../../../src/shared/color-detector";

describe("detectColor", () => {
  it.each([
    [" #ABC ", "#abc"], ["#abcd", "#abcd"], ["#AABBCC", "#aabbcc"], ["#AABBCC80", "#aabbcc80"],
    ["RGB(255, 0, 12)", "rgb(255 0 12)"], ["rgba(0, 10, 255, 50%)", "rgb(0 10 255 / 0.5)"],
    ["rgb(100% 0% 25% / .25)", "rgb(100% 0% 25% / 0.25)"],
    ["HSL(360, 100%, 0%)", "hsl(360 100% 0%)"], ["hsla(120 50% 25% / 100%)", "hsl(120 50% 25% / 1)"],
  ])("normalizes %s", (input, expected) => expect(detectColor(input)).toBe(expected));
  it.each(["", "red", "#ab", "#abcde", "#ggg", "prefix #abc", "#abc; color:red", "rgb(256 0 0)", "rgb(-1 0 0)", "rgb(101% 0% 0%)", "rgb(10%, 0, 0)", "rgba(0,0,0,1.01)", "rgb(0 0 0 / -1%)", "rgb(0 0 0 / 101%)", "rgb(0,0,0 / .5)", "rgb(NaN 0 0)", "hsl(361 50% 50%)", "hsl(-1 50% 50%)", "hsl(0 101% 0%)", "hsl(0 0 50%)", "hsla(0,0%,0%,2)", "rgb(0 0 0) trailing", " ".repeat(65) + "#abc"])("rejects %s", (input) => expect(detectColor(input)).toBeNull());
  it("limits numbers to four decimals so float noise and exponents never reach CSS", () => {
    expect(detectColor("hsla(10, 20%, 30%, 33.3%)")).toBe("hsl(10 20% 30% / 0.333)");
    expect(detectColor("rgb(1 2 3 / 0.00000001)")).toBe("rgb(1 2 3 / 0)");
    expect(detectColor("rgb(12.123456 0 0)")).toBe("rgb(12.1235 0 0)");
  });
  it("accepts a clip of exactly 64 characters and rejects 65", () => {
    expect(detectColor(`#abc${" ".repeat(60)}`)).toBe("#abc");
    expect(detectColor(`#abc${" ".repeat(61)}`)).toBeNull();
  });
  it.each([
    "rgb(0 0 0); background:url(//evil.test)", "rgb(var(--x) 0 0)", "rgb(calc(1 + 1) 0 0)", "rgb(none 0 0)",
    "rgb(0 0 0 / url(x))", "rgb(1e2 0 0)", "rgb(+1 0 0)", "rgb(1. 0 0)", "color(srgb 1 0 0)", "#abc\u0000",
  ])("keeps %j out of style values", (input) => expect(detectColor(input)).toBeNull());
  it("only ever returns hex digits or plain numbers, never the raw text", () => {
    for (const input of [" #ABC ", "#AABBCC80", "RGB(255, 0, 12)", "rgba(0, 10, 255, 50%)", "rgb(100% 0% 25% / .25)", "hsla(10, 20%, 30%, 33.3%)", "HSL(360 100% 0%)"])
      expect(detectColor(input)).toMatch(/^(?:#[\da-f]+|(?:rgb|hsl)\([\d. %/]+\))$/);
  });
});
