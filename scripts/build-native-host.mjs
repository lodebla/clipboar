#!/usr/bin/env node
/**
 * Builds the Rust native messaging host in release mode and copies the actual
 * executable plus its extension registration ids to dist/native-host.
 *
 * Usage: node scripts/build-native-host.mjs [--outdir <dir>] [--target win-x64|linux-x64]
 * Windows x64 uses the GNU target on both Windows and Linux; other builds are native.
 */
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const native = join(root, "native");
const targetDir = join(native, "target");
const nativeTarget = `${process.platform === "win32" ? "win" : process.platform}-${process.arch}`;
const builds = new Map();

function compileHost(target) {
  if (target !== "win-x64" && target !== nativeTarget) {
    throw new Error(`Unsupported native host target ${target} on ${nativeTarget}`);
  }
  const rustTarget = target === "win-x64" ? "x86_64-pc-windows-gnu" : undefined;
  const filename = `clipboard-manager-host${target.startsWith("win-") ? ".exe" : ""}`;
  const executable = join(targetDir, ...(rustTarget ? [rustTarget] : []), "release", filename);
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const env = {
    ...process.env,
    [pathKey]: [join(process.env.HOME || homedir(), ".cargo", "bin"), process.env[pathKey]].filter(Boolean).join(delimiter),
  };
  const args = [
    "build",
    "--release",
    "--manifest-path", join(native, "Cargo.toml"),
    "--target-dir", targetDir,
    "--bin", "clipboard-manager-host",
    ...(rustTarget ? ["--target", rustTarget] : []),
  ];
  return new Promise((resolveBuild, reject) => {
    const child = spawn("cargo", args, { cwd: root, env, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolveBuild(executable);
      else reject(new Error(`Cargo native host build failed (${signal ?? `exit ${code}`})`));
    });
  });
}

export async function buildNativeHost(outdir = join(root, "dist", "native-host"), target = nativeTarget) {
  let build = builds.get(target);
  if (!build) {
    build = compileHost(target);
    builds.set(target, build);
  }
  const source = await build;
  const directory = resolve(outdir);
  await mkdir(directory, { recursive: true });
  const executable = join(directory, `clipboard-manager-host${target.startsWith("win-") ? ".exe" : ""}`);
  if (source !== executable) await copyFile(source, executable);
  await chmod(executable, 0o755);

  // Chrome/Edge release ids come from the environment; Firefox comes from the manifest.
  const manifest = JSON.parse(await readFile(join(root, "src-bex", "manifest.json"), "utf8"));
  const ids = {
    ...(process.env.CLIPBOARD_CHROME_EXTENSION_ID ? { chrome: process.env.CLIPBOARD_CHROME_EXTENSION_ID } : {}),
    ...(process.env.CLIPBOARD_EDGE_EXTENSION_ID ? { edge: process.env.CLIPBOARD_EDGE_EXTENSION_ID } : {}),
    firefox: manifest.firefox.browser_specific_settings.gecko.id,
  };
  await writeFile(join(directory, "extension-ids.json"), `${JSON.stringify(ids, null, 2)}\n`);
  return { host: executable, executable, size: (await stat(executable)).size };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let outdir;
  let target;
  for (let index = 2; index < process.argv.length; index += 1) {
    const option = process.argv[index];
    if (option !== "--outdir" && option !== "--target") throw new Error(`Unknown argument: ${option}`);
    const value = process.argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${option} needs a value`);
    index += 1;
    if (option === "--outdir") outdir = resolve(value);
    else {
      if (value !== "win-x64" && value !== "linux-x64") throw new Error(`Unsupported native host target: ${value}`);
      target = value;
    }
  }
  const result = await buildNativeHost(outdir, target);
  console.log(`Native host built: ${result.executable} (${result.size} bytes)`);
}
