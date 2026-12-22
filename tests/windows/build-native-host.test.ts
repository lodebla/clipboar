import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn, default: { spawn } }));
import { buildNativeHost } from "../../scripts/build-native-host.mjs";

const roots: string[] = [];
afterEach(() => {
  spawn.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("native host build target directory", () => {
  it("uses CARGO_TARGET_DIR for the Windows GNU output and stages extension IDs", async () => {
    const root = mkdtempSync(join(tmpdir(), "clipboard-native-host-build-"));
    roots.push(root);
    const targetDir = join(root, "shared-cargo-target");
    const releaseDir = join(targetDir, "x86_64-pc-windows-gnu", "release");
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, "clipboard-manager-host.exe"), "native host fixture");

    const child = new EventEmitter();
    spawn.mockImplementation(() => {
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    });

    const outputDir = join(root, "resources", "native-host");
    const result = await buildNativeHost(outputDir, "win-x64", {
      CARGO_TARGET_DIR: targetDir,
      CLIPBOARD_CHROME_EXTENSION_ID: "a".repeat(32),
      CLIPBOARD_EDGE_EXTENSION_ID: "b".repeat(32),
      HOME: root,
      PATH: "",
    });

    expect(spawn).toHaveBeenCalledWith(
      "cargo",
      expect.arrayContaining(["--target-dir", targetDir, "--target", "x86_64-pc-windows-gnu"]),
      expect.objectContaining({ cwd: expect.any(String) }),
    );
    expect(readFileSync(result.executable, "utf8")).toBe("native host fixture");
    expect(JSON.parse(readFileSync(join(outputDir, "extension-ids.json"), "utf8"))).toEqual({
      chrome: "a".repeat(32),
      edge: "b".repeat(32),
      firefox: expect.any(String),
    });
  });
});
