import { describe, expect, it } from "vitest";
import { themes } from "../../../src/themes";
import { getTooltipThemeColors } from "../../../src-bex/tooltip/styles";

describe("tooltip theme styles", () => {
  it("derives tooltip colors from the shared app theme definitions", () => {
    const lightColors = getTooltipThemeColors("light");

    expect(lightColors.bg).toBe(themes.light["--cb-bg"]);
    expect(lightColors.primary).toBe(themes.light["--cb-primary"]);
    expect(lightColors.secondary).toBe(themes.light["--cb-secondary"]);
    expect(lightColors.accent).toBe(themes.light["--cb-accent"]);
    expect(lightColors.danger).toBe(themes.light["--cb-danger"]);
    expect(lightColors.primaryRgb).toBe(themes.light["--cb-primary-rgb"]);
  });


});
