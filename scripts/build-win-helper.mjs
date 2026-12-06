#!/usr/bin/env node
/**
 * Build the Windows helper and copy it to dist/win-helper.
 *
 * Usage: node scripts/build-win-helper.mjs [--outdir <dir>] [--target <Rust target>]
 * Windows defaults to x86_64-pc-windows-msvc (Rust target + MSVC Build Tools/SDK).
 * Linux defaults to x86_64-pc-windows-gnu (Rust target + x86_64-w64-mingw32-gcc).
 * --target or WIN_HELPER_TARGET overrides the default. MSVC cross-builds use
 * cargo-xwin with its LLVM clang/lld backend; GNU builds use plain Cargo.
 * Install the Rust target with `rustup target add <target>` before building.
 * CARGO overrides the Cargo executable, CARGO_HOME its PATH location, and
 * CARGO_TARGET_DIR the shared output directory (default: native/target).
 */
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const filename = "clipboard-win-helper.exe";
const supportedTargets = new Set(["x86_64-pc-windows-msvc", "x86_64-pc-windows-gnu"]);

export async function buildWinHelper({
  outdir = join(root, "dist", "win-helper"),
  env = process.env,
  platform = process.platform,
  target = env.WIN_HELPER_TARGET || (platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-pc-windows-gnu"),
} = {}) {
  if (!supportedTargets.has(target)) throw new Error(`Unsupported Windows helper Rust target: ${target}`);
  const targetDir = resolve(root, env.CARGO_TARGET_DIR || join("native", "target"));
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const crossMsvc = platform !== "win32" && target.endsWith("-msvc");
  const cargoHome = env.CARGO_HOME ? resolve(env.CARGO_HOME) : join(env.HOME || homedir(), ".cargo");
  const buildEnv = {
    ...env,
    ...(crossMsvc ? { XWIN_CROSS_COMPILER: env.XWIN_CROSS_COMPILER || "clang" } : {}),
    [pathKey]: [join(cargoHome, "bin"), env[pathKey]].filter(Boolean).join(delimiter),
  };
  const args = [
    ...(crossMsvc ? ["xwin"] : []),
    "build", "--release", "--locked",
    "--manifest-path", join(root, "native", "Cargo.toml"),
    "--target-dir", targetDir,
    "--target", target,
    "--package", "clipboard-win-helper",
    "--bin", "clipboard-win-helper",
  ];
  await new Promise((resolveBuild, reject) => {
    const child = spawn(env.CARGO || "cargo", args, { cwd: root, env: buildEnv, stdio: "inherit", windowsHide: true });
    child.once("error", () => reject(new Error("Could not start Cargo; install Rust or set CARGO to its executable path")));
    child.once("close", (code, signal) => {
      if (code === 0) resolveBuild();
      else reject(new Error(`Cargo Windows helper build failed (${signal ?? `exit ${code}`}); install the ${target} Rust target and ${crossMsvc ? "cargo-xwin" : target.endsWith("-msvc") ? "MSVC Build Tools/Windows SDK" : "the MinGW-w64 cross toolchain"}`));
    });
  });
  const source = join(targetDir, target, "release", filename);
  const directory = resolve(outdir);
  const executable = join(directory, filename);
  await mkdir(directory, { recursive: true });
  if (source !== executable) await copyFile(source, executable);
  await chmod(executable, 0o755);
  return { executable, target, size: (await stat(executable)).size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = {};
  for (let index = 2; index < process.argv.length; index += 1) {
    const option = process.argv[index];
    if (option === "--help") {
      console.log("Usage: node scripts/build-win-helper.mjs [--outdir <dir>] [--target x86_64-pc-windows-msvc|x86_64-pc-windows-gnu]\nWindows: MSVC Build Tools/SDK. Linux: MinGW-w64 (default GNU), or cargo-xwin for an explicit MSVC target. Install the matching rustup target. Overrides: WIN_HELPER_TARGET, CARGO, CARGO_HOME, CARGO_TARGET_DIR.");
      process.exit(0);
    }
    if (option !== "--outdir" && option !== "--target") throw new Error(`Unknown argument: ${option}`);
    const value = process.argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${option} needs a value`);
    index += 1;
    options[option.slice(2)] = value;
  }
  const result = await buildWinHelper(options);
  console.log(`Windows helper built: ${result.executable} (${result.size} bytes; ${result.target})`);
}
