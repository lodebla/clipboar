import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  OCR_BACKOFF_MS,
  OCR_COMPLETE_COMMAND,
  OCR_HEARTBEAT_MS,
  OCR_LANGUAGES,
  OCR_RUNTIME_GLOBAL,
  OCR_TEXT_LIMIT,
} from "../../../src/ocr-runtime/protocol";

const rust = (file: string) => readFileSync(join(process.cwd(), "src-tauri/src", file), "utf8");

/** The right-hand side of `pub const NAME: <type> = <value>;` in a Rust source. */
function rustConstant(source: string, name: string): string {
  const match = new RegExp(`pub const ${name}: [^=]+= ([^;]+);`, "u").exec(source);
  if (!match) throw new Error(`pub const ${name} not found`);
  return match[1].trim();
}

const rustSeconds = (source: string, name: string) => {
  const match = /Duration::from_secs\((\d+)\)/u.exec(rustConstant(source, name));
  if (!match) throw new Error(`${name} is not a whole number of seconds`);
  return Number(match[1]);
};

/**
 * `src/ocr-runtime/protocol.ts` and `src-tauri/src/ocr*` are two halves of one protocol. Each
 * constant that exists on both sides is compared here, so changing one half alone fails.
 */
describe("ocr page <-> broker contract", () => {
  const ocr = rust("ocr.rs");

  it("agrees on the global and the function Rust evaluates", () => {
    const image = rust("ocr/image.rs");
    expect(JSON.parse(rustConstant(image, "RUNTIME_GLOBAL"))).toBe(OCR_RUNTIME_GLOBAL);
    // The page exposes exactly one function on that global (`entry.test.ts`): `submit`.
    expect(image).toContain('".submit("');
  });

  it("agrees on the language set, the result limit and the backoff", () => {
    expect(JSON.parse(rustConstant(ocr, "OCR_LANGUAGES"))).toBe(OCR_LANGUAGES);
    expect(Number(rustConstant(ocr, "OCR_RESULT_LIMIT").replaceAll("_", ""))).toBe(OCR_TEXT_LIMIT);
    expect(rustSeconds(ocr, "OCR_BACKOFF") * 1000).toBe(OCR_BACKOFF_MS);
  });

  it("keeps the page's heartbeat well inside the broker's silence limit", () => {
    const watchdogMs = rustSeconds(ocr, "OCR_JOB_TIMEOUT") * 1000;
    // Oracle `OCR_JOB_TIMEOUT_MS` (src/shared/ocr-queue.ts) is 120 s; a throttled hidden page may miss beats.
    expect(watchdogMs).toBe(120_000);
    expect(OCR_HEARTBEAT_MS * 3).toBeLessThanOrEqual(watchdogMs);
    expect(rustSeconds(ocr, "OCR_JOB_CEILING") * 1000).toBeGreaterThan(watchdogMs);
    // Oracle `OCR_IDLE_MS` is 30 s.
    expect(rustSeconds(ocr, "OCR_IDLE")).toBe(30);
  });

  it("loads the document the desktop build emits, and the path the navigation policy pins", () => {
    const route = JSON.parse(rustConstant(rust("ocr/webview.rs"), "OCR_ROUTE")) as string;
    expect(route).toBe("ocr.html");
    expect(existsSync(join(process.cwd(), route))).toBe(true);
    expect(rust("ocr/webview.rs")).toContain(`const RUNTIME_PATH: &str = "/${route}";`);
  });

  it("maps every page reply kind onto a sink variant, and back", () => {
    const contract = rust("ocr_contract.rs");
    expect(contract).toMatch(/\bHeartbeat\b/u);
    expect(contract).toMatch(/\bResult\s*\{\s*text:\s*String\s*\}/u);
    expect(contract).toMatch(/\bFailure\b/u);
    expect(contract).toMatch(/fn complete\(&self, generation: u64, job_id: &str, reply: OcrReply\)/u);
    // The page's three kinds (src/ocr-runtime/protocol.ts `OcrReply`).
    expect(OCR_COMPLETE_COMMAND).toBe("ocr_complete");
    expect(readFileSync(join(process.cwd(), "src/ocr-runtime/protocol.ts"), "utf8")).toMatch(
      /kind: "heartbeat"[\s\S]*kind: "result"; text: string[\s\S]*kind: "failure"/u,
    );
  });
});
