import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OCR_COMPLETE_COMMAND } from "../../../src/ocr-runtime/protocol";

const directory = join(process.cwd(), "src/ocr-runtime");
const sources = readdirSync(directory)
  .filter((name) => name.endsWith(".ts"))
  .sort()
  .map((name) => ({ name, text: readFileSync(join(directory, name), "utf8") }));

const ALLOWED_IMPORTS = ["@tauri-apps/api/core", "tesseract.js", "./protocol", "./runtime"];

/**
 * The hidden page holds the image and the recognized text, so its reach is deliberately tiny: one
 * Tauri command, the engine, and its own modules. Anything beyond that must be a conscious change
 * to this list (and to the capability granted to the `ocr-runtime` window).
 */
describe("ocr-runtime page reach", () => {
  it("consists of exactly the reviewed modules", () => {
    expect(sources.map((source) => source.name)).toEqual(["ocr-worker.ts", "protocol.ts", "runtime.ts"]);
  });

  it("imports only the engine, the core Tauri API and its own modules", () => {
    for (const { name, text } of sources) {
      const specifiers = [...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gmu)].map(
        (match) => match[1],
      );
      for (const specifier of specifiers) expect(ALLOWED_IMPORTS, `${name} imports ${specifier}`).toContain(specifier);
    }
  });

  it("opens no other channel and evaluates no code", () => {
    const forbidden =
      /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|\beval\s*\(|new\s+Function|innerHTML|document\.write|window\.open|\blisten\s*\(|\bemit\s*\(|plugin:|convertFileSrc|\bimportScripts\b|https?:\/\//u;
    for (const { name, text } of sources) expect(text, name).not.toMatch(forbidden);
  });

  it("calls exactly one command, the private ocr_complete", () => {
    expect(OCR_COMPLETE_COMMAND).toBe("ocr_complete");
    const runtime = sources.find((source) => source.name === "runtime.ts")?.text ?? "";
    expect(runtime.match(/deps\.invoke\(/gu)).toHaveLength(1);
    expect(runtime).toMatch(/deps\.invoke\(OCR_COMPLETE_COMMAND,/u);
    const entry = sources.find((source) => source.name === "ocr-worker.ts")?.text ?? "";
    expect(entry.match(/\binvoke\b/gu)?.length).toBe(2); // the import and the injection into the runtime
  });
});
