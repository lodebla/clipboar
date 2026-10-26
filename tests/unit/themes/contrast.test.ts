import { afterEach, describe, expect, it, vi } from "vitest";
import { THEME_NAMES, THEME_SCALE, motionDurationMs, themes } from "../../../src/themes";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5]
    .map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255)
    .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio of two opaque `#rrggbb` colors. */
function contrast(foreground: string, background: string): number {
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (lighter + 0.05) / (darker + 0.05);
}

describe.each(THEME_NAMES)("%s theme contrast", (name) => {
  const theme = themes[name];

  it.each(["--cb-bg", "--cb-surface", "--cb-elevated"] as const)("keeps body and muted text at 4.5:1 on %s", (surface) => {
    expect(contrast(theme["--cb-text"], theme[surface])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(theme["--cb-text-muted"], theme[surface])).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps text on primary fills (buttons, active tab, tags) at 4.5:1", () => {
    expect(contrast(theme["--cb-on-primary"], theme["--cb-primary"])).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps text on danger fills at 4.5:1", () => {
    expect(contrast(theme["--cb-on-danger"], theme["--cb-danger"])).toBeGreaterThanOrEqual(4.5);
  });

  it("draws the focus ring in a color that stands out from the background at 3:1", () => {
    expect(contrast(theme["--cb-primary"], theme["--cb-bg"])).toBeGreaterThanOrEqual(3);
  });
});

describe("motionDurationMs", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the duration from the matching --cb-motion token", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));

    expect(motionDurationMs("fast")).toBe(Number.parseFloat(THEME_SCALE["--cb-motion-fast"]));
    expect(motionDurationMs("base")).toBe(Number.parseFloat(THEME_SCALE["--cb-motion-base"]));
    expect(motionDurationMs("slow")).toBe(Number.parseFloat(THEME_SCALE["--cb-motion-slow"]));
  });

  it("is zero under reduced motion, like the zeroed CSS tokens", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("prefers-reduced-motion") }));

    expect(motionDurationMs("slow")).toBe(0);
  });
});
