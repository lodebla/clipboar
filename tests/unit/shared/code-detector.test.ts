import { describe, it, expect } from "vitest";
import { detectLanguage } from "../../../src/shared/code-detector";

describe("detectLanguage", () => {
  it("returns text for empty or very short strings", () => {
    expect(detectLanguage("")).toBe("text");
    expect(detectLanguage("hi")).toBe("text");
  });

  it("returns text for plain prose", () => {
    expect(detectLanguage("Hello world, nice day today")).toBe("text");
  });

  it("detects JavaScript", () => {
    expect(detectLanguage("const x = 5;\nconsole.log(x);")).toBe("javascript");
  });

  it("detects TypeScript", () => {
    expect(
      detectLanguage(
        "interface User {\n  name: string;\n  readonly id: number;\n}",
      ),
    ).toBe("typescript");
  });

  it("detects Python", () => {
    expect(
      detectLanguage(
        'def greet(name):\n    print(f"Hello {name}")\n\nif __name__ == "__main__":\n    greet("world")',
      ),
    ).toBe("python");
  });

  it("detects Go", () => {
    expect(
      detectLanguage(
        'package main\n\nfunc main() {\n    fmt.Println("Hello")\n}',
      ),
    ).toBe("go");
  });

  it("detects Rust", () => {
    expect(
      detectLanguage(
        'fn main() {\n    let mut x = 5;\n    println!("{}", x);\n}',
      ),
    ).toBe("rust");
  });

  it("detects Java", () => {
    expect(
      detectLanguage(
        'public class Main {\n    public static void main(String[] args) {\n        System.out.println("Hello");\n    }\n}',
      ),
    ).toBe("java");
  });

  it("detects C/C++", () => {
    expect(
      detectLanguage(
        '#include <stdio.h>\nint main() {\n    printf("Hello");\n}',
      ),
    ).toBe("c/c++");
  });

  it("detects SQL", () => {
    expect(detectLanguage("SELECT name FROM users WHERE id = 1")).toBe("sql");
  });

  it("detects JSON", () => {
    expect(detectLanguage('{ "name": "test", "value": 42 }')).toBe("json");
  });

  it("only analyzes first 2000 chars", () => {
    const longCode = "const x = 1;\n".repeat(200); // well over 2000 chars
    expect(detectLanguage(longCode)).toBe("javascript");
  });
});
