import { describe, it, expect } from "vitest";
import { identifyCategory } from "../../../src/shared/category-engine";

describe("identifyCategory", () => {
  describe("text detection", () => {
    it("returns text for empty string", () => {
      expect(identifyCategory("")).toEqual({ type: "text" });
    });

    it("returns text for plain prose", () => {
      expect(identifyCategory("Hello world, this is a test")).toEqual({
        type: "text",
      });
    });

    it("returns text for short strings", () => {
      expect(identifyCategory("foo")).toEqual({ type: "text" });
    });
  });

  describe("link detection", () => {
    it("detects https URLs", () => {
      expect(identifyCategory("https://example.com")).toEqual({ type: "link" });
    });

    it("detects http URLs", () => {
      expect(identifyCategory("http://example.com/path?q=1")).toEqual({
        type: "link",
      });
    });

    it("detects www URLs", () => {
      expect(identifyCategory("www.example.com")).toEqual({ type: "link" });
    });

    it("does not detect partial URLs in text", () => {
      const result = identifyCategory("go to https://example.com now");
      // The regex requires the entire string to be a URL
      expect(result.type).not.toBe("link");
    });
  });

  describe("image detection", () => {
    it("detects base64 PNG images", () => {
      expect(identifyCategory("data:image/png;base64,iVBOR")).toEqual({
        type: "image",
      });
    });

    it("detects base64 JPEG images", () => {
      expect(identifyCategory("data:image/jpeg;base64,/9j/")).toEqual({
        type: "image",
      });
    });

    it("detects base64 WebP images", () => {
      expect(identifyCategory("data:image/webp;base64,UklG")).toEqual({
        type: "image",
      });
    });
  });

  describe("code detection", () => {
    it("detects JavaScript", () => {
      const result = identifyCategory("const foo = bar;\nconsole.log(foo);");
      expect(result.type).toBe("code");
      expect(result.language).toBe("javascript");
    });

    it("detects Python", () => {
      const result = identifyCategory('def hello():\n    print("world")');
      expect(result.type).toBe("code");
      expect(result.language).toBe("python");
    });

    it("detects SQL", () => {
      const result = identifyCategory("SELECT * FROM users WHERE id = 1");
      expect(result.type).toBe("code");
      expect(result.language).toBe("sql");
    });

    it("detects TypeScript", () => {
      const result = identifyCategory(
        "interface User {\n  name: string;\n  age: number;\n}",
      );
      expect(result.type).toBe("code");
      expect(result.language).toBe("typescript");
    });
  });
});

describe("identifyCategory with custom rules", () => {
  it("matches custom rule and returns correct type and categories", () => {
    const rules = [
      {
        id: "1",
        name: "Error Log",
        regex: "^ERROR:.*",
        flags: "i",
        targetCategory: "text" as const,
        exclusive: true,
      },
    ];
    const result = identifyCategory("ERROR: Something went wrong", rules);
    expect(result.type).toBe("text");
    expect(result.exclusiveCategory).toBe("Error Log");
    expect(result.customCategory).toBe("Error Log");
  });

  it("supports custom category names", () => {
    const rules = [
      {
        id: "2",
        name: "Ticket ID",
        regex: "\\b[A-Z]{2,4}-\\d{4,6}\\b",
        flags: "i",
        targetCategory: "custom" as const,
        customCategoryName: "Tickets",
        exclusive: false,
      },
    ];
    const result = identifyCategory("Please check ticket ABC-12345 for details", rules);
    expect(result.type).toBe("text");
    expect(result.customCategory).toBe("Tickets");
    expect(result.exclusiveCategory).toBeUndefined();
  });

  it("evaluates rules in order (first match wins)", () => {
    const rules = [
      {
        id: "1",
        name: "First Rule",
        regex: ".*",
        flags: "",
        targetCategory: "text" as const,
        customCategoryName: "First",
        exclusive: false,
      },
      {
        id: "2",
        name: "Second Rule",
        regex: ".*",
        flags: "",
        targetCategory: "code" as const,
        exclusive: false,
      },
    ];
    const result = identifyCategory("any text", rules);
    expect(result.customCategory).toBe("First Rule");
    expect(result.type).toBe("text");
  });

  it("ignores invalid regex patterns and falls back to defaults", () => {
    const rules = [
      {
        id: "1",
        name: "Invalid Rule",
        regex: "[", // Invalid regex
        flags: "",
        targetCategory: "text" as const,
        exclusive: false,
      },
    ];
    const result = identifyCategory("some text", rules);
    expect(result.type).toBe("text");
    expect(result.customCategory).toBeUndefined();
    expect(result.exclusiveCategory).toBeUndefined();
  });

  it("respects case-insensitive flag", () => {
    const rules = [
      {
        id: "1",
        name: "Case Insensitive",
        regex: "hello",
        flags: "i",
        targetCategory: "text" as const,
        customCategoryName: "Greetings",
        exclusive: true,
      },
    ];
    const result = identifyCategory("HELLO WORLD", rules);
    expect(result.customCategory).toBe("Case Insensitive");
    expect(result.exclusiveCategory).toBe("Case Insensitive");
  });

  it("trims custom category names and ignores rules without a usable name", () => {
    const trimmed = identifyCategory("TKT-123", [
      {
        id: "trimmed",
        name: " Ticket rule ",
        regex: "TKT-",
        flags: "i",
        targetCategory: "custom",
        customCategoryName: " Tickets ",
        exclusive: true,
      },
    ]);
    expect(trimmed).toMatchObject({
      type: "text",
      customCategory: "Tickets",
      exclusiveCategory: "Tickets",
    });

    const malformed = identifyCategory("anything", [
      {
        id: "missing-name",
        name: undefined,
        regex: ".*",
        flags: "",
        targetCategory: "text",
        exclusive: false,
      } as any,
    ]);
    expect(malformed).toEqual({ type: "text" });
  });
});
