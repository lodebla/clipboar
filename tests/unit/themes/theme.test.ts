import { describe, it, expect, beforeEach } from "vitest";
import { themes, applyTheme, THEME_NAMES, type ThemeName } from "../../../src/themes";

describe("Theme Engine", () => {
  describe("themes record", () => {
    it("keeps every persisted theme id valid and defines each listed theme", () => {
      expect(THEME_NAMES).toEqual(
        expect.arrayContaining(["midnight", "cyberpunk", "nord", "light"]),
      );
      expect(Object.keys(themes).sort()).toEqual([...THEME_NAMES].sort());
    });

    it("midnight is the default theme and has all required CSS properties", () => {
      const theme = themes.midnight;
      expect(theme["--cb-bg"]).toBe("#050508");
      expect(theme["--cb-primary"]).toBe("#a5b4fc");
      expect(theme["--cb-secondary"]).toBe("#67e8f9");
      expect(theme["--cb-accent"]).toBe("#f9a8d4");
      expect(theme["--cb-text"]).toBe("#f8fafc");
    });

    it("each theme has all required CSS variable keys", () => {
      const requiredKeys = [
        "--cb-bg",
        "--cb-surface",
        "--cb-elevated",
        "--cb-primary",
        "--cb-primary-rgb",
        "--cb-secondary",
        "--cb-secondary-rgb",
        "--cb-accent",
        "--cb-accent-rgb",
        "--cb-text",
        "--cb-text-rgb",
        "--cb-text-muted",
        "--cb-border",
        "--cb-glow-primary",
        "--cb-danger",
        "--cb-danger-rgb",
        "--cb-shadow-rgb",
        "--cb-toggle-thumb",
      ];
      for (const theme of Object.values(themes)) {
        for (const key of requiredKeys) {
          expect(theme).toHaveProperty(key);
          expect(typeof (theme as any)[key]).toBe("string");
        }
      }
    });
  });

  describe("applyTheme", () => {
    beforeEach(() => {
      document.head.innerHTML = "";
      document.documentElement.className = "";
    });

    it("is a no-op when document is undefined", () => {
      const origDoc = (global as any).document;
      (global as any).document = undefined;
      expect(() => applyTheme("midnight")).not.toThrow();
      (global as any).document = origDoc;
    });

    it("injects a style tag with theme variables", () => {
      applyTheme("midnight");
      const style = document.getElementById("clipboard-theme-variables");
      expect(style).not.toBeNull();
      expect(style?.tagName).toBe("STYLE");
      expect(style?.textContent).toContain("--cb-bg: #050508");
      expect(style?.textContent).toContain("--cb-primary: #a5b4fc");
    });

    it("sets the theme class on documentElement", () => {
      applyTheme("cyberpunk");
      expect(
        document.documentElement.classList.contains("theme-cyberpunk"),
      ).toBe(true);
    });

    it("replaces existing theme style tag on re-apply", () => {
      applyTheme("midnight");
      const firstStyle = document.getElementById("clipboard-theme-variables");
      applyTheme("nord");
      const secondStyle = document.getElementById("clipboard-theme-variables");
      expect(secondStyle).not.toBeNull();
      expect(secondStyle?.textContent).toContain("--cb-primary: #8fbcbb");
      expect(
        document.documentElement.classList.contains("theme-midnight"),
      ).toBe(false);
      expect(document.documentElement.classList.contains("theme-nord")).toBe(
        true,
      );
    });

    it("falls back to midnight CSS values for unknown theme names", () => {
      applyTheme("unknown" as ThemeName);
      const style = document.getElementById("clipboard-theme-variables");
      expect(style?.textContent).toContain("--cb-primary: #a5b4fc");
      expect(style?.textContent).toContain("--cb-bg: #050508");
    });
  });
});
