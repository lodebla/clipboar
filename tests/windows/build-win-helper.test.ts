import { EventEmitter } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn, default: { spawn } }));
import { buildWinHelper } from "../../scripts/build-win-helper.mjs";

const roots: string[] = [];
afterEach(() => {
  spawn.mockReset();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(target: string) {
  const root = mkdtempSync(join(tmpdir(), "clipboard-win-helper-build-"));
  roots.push(root);
  const targetDir = join(root, "shared-target");
  const release = join(targetDir, target, "release");
  mkdirSync(release, { recursive: true });
  writeFileSync(join(release, "clipboard-win-helper.exe"), "native helper fixture");
  const child = new EventEmitter();
  spawn.mockImplementation(() => {
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  });
  return { root, targetDir, child };
}

describe("Windows helper build", () => {
  it.each([
    ["win32", "x86_64-pc-windows-msvc"],
    ["linux", "x86_64-pc-windows-gnu"],
  ] as const)("uses the %s toolchain default and stages the exact packaged executable", async (platform, target) => {
    const { root, targetDir } = fixture(target);
    const outdir = join(root, "dist", "win-helper");
    const cargoHome = join(root, "rust home");
    const cargo = join(cargoHome, "bin", "cargo");
    const result = await buildWinHelper({
      outdir, platform,
      env: { CARGO: cargo, CARGO_HOME: cargoHome, CARGO_TARGET_DIR: targetDir, Path: "original-path" },
    });
    expect(result).toEqual({ executable: join(outdir, "clipboard-win-helper.exe"), target, size: 21 });
    expect(readFileSync(result.executable, "utf8")).toBe("native helper fixture");
    const [command, args, options] = spawn.mock.calls[0]!;
    expect(command).toBe(cargo);
    expect(args).toEqual([
      "build", "--release", "--locked",
      "--manifest-path", resolve("native", "Cargo.toml"),
      "--target-dir", targetDir,
      "--target", target,
      "--package", "clipboard-win-helper",
      "--bin", "clipboard-win-helper",
    ]);
    expect(options).toMatchObject({ windowsHide: true, stdio: "inherit" });
    expect(options.env.Path).toBe(`${join(cargoHome, "bin")}${delimiter}original-path`);
  });

  it("uses cargo-xwin with the LLVM clang backend for an explicit MSVC cross-build", async () => {
    const target = "x86_64-pc-windows-msvc";
    const { root, targetDir } = fixture(target);
    await buildWinHelper({ outdir: join(root, "out"), platform: "linux", env: { CARGO_TARGET_DIR: targetDir, WIN_HELPER_TARGET: target } });
    expect(spawn.mock.calls[0]![1].slice(0, 2)).toEqual(["xwin", "build"]);
    expect(spawn.mock.calls[0]![2].env.XWIN_CROSS_COMPILER).toBe("clang");
  });


  it("lets a CLI target override the environment without requiring cargo-xwin for GNU", async () => {
    const target = "x86_64-pc-windows-gnu";
    const { root, targetDir } = fixture(target);
    await buildWinHelper({ outdir: join(root, "out"), platform: "win32", target, env: { CARGO_TARGET_DIR: targetDir, WIN_HELPER_TARGET: "x86_64-pc-windows-msvc" } });
    expect(spawn.mock.calls[0]![1][0]).toBe("build");
    expect(spawn.mock.calls[0]![1]).toContain(target);
  });

  it("rejects unsupported targets before starting Cargo", async () => {
    await expect(buildWinHelper({ target: "aarch64-unknown-linux-gnu" })).rejects.toThrow(/Unsupported Windows helper Rust target/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports missing Cargo without copying a stale executable", async () => {
    const { root } = fixture("x86_64-pc-windows-gnu");
    spawn.mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("error", new Error("spawn ENOENT")));
      return child;
    });
    await expect(buildWinHelper({ outdir: join(root, "out"), env: {}, platform: "linux" })).rejects.toThrow(/Could not start Cargo/);
  });

  it("reports a failed build rather than staging its previous output", async () => {
    const { root, targetDir } = fixture("x86_64-pc-windows-gnu");
    spawn.mockImplementation(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 1, null));
      return child;
    });
    await expect(buildWinHelper({ outdir: join(root, "out"), env: { CARGO_TARGET_DIR: targetDir }, platform: "linux" })).rejects.toThrow(/exit 1.*MinGW/);
  });
});
