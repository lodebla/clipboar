#!/usr/bin/env node
/**
 * Bundles the native messaging host (plan Task 11) into one CommonJS file,
 * `dist/native-host/host.cjs`, plus launchers the browser manifest can point
 * at: the executable script itself on Linux/macOS and `host.cmd` on Windows
 * (development, needs `node` on PATH).
 *
 * `--sea <target>` (plan Task 17) also produces a self-contained Node single
 * executable application, `clipboard-manager-host(.exe)`, for the packaged app:
 * the bundle becomes a SEA blob (no code cache or snapshot, so the blob is
 * portable across platforms) injected with postject into the official Node
 * binary of the same version as this build's Node, downloaded once, checked
 * against the release SHASUMS256, and cached in node_modules/.cache.
 *
 * Usage: node scripts/build-native-host.mjs [--outdir <dir>] [--sea win-x64|linux-x64]
 */
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
export const SEA_TARGETS = ["win-x64", "linux-x64"];
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

export async function buildNativeHost(outdir = join(root, "dist", "native-host")) {
  await mkdir(outdir, { recursive: true });
  const outfile = join(outdir, "host.cjs");
  await build({
    entryPoints: [join(root, "native-host", "host.ts")],
    outfile,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    banner: { js: "#!/usr/bin/env node" },
    legalComments: "none",
    logLevel: "silent",
  });
  await chmod(outfile, 0o755);
  const launcher = join(outdir, "host.cmd");
  await writeFile(launcher, '@echo off\r\nnode "%~dp0host.cjs" %*\r\n', "utf8");
  return { host: outfile, windowsLauncher: launcher };
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Official Node binary for `target`, same version as this Node, verified and cached. */
async function nodeBinary(target) {
  const version = process.version;
  const cache = join(root, "node_modules", ".cache", "clipboard-manager-sea");
  const file = join(cache, `node-${version}-${target}${target.startsWith("win") ? ".exe" : ""}`);
  if (await exists(file)) return file;
  await mkdir(cache, { recursive: true });
  const base = `https://nodejs.org/dist/${version}`;
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
  let bytes;
  let expected;
  if (target.startsWith("win")) {
    const name = `${target}/node.exe`;
    expected = sums.split("\n").find((line) => line.endsWith(`  ${name}`))?.split(/\s+/)[0];
    bytes = Buffer.from(await (await fetch(`${base}/${name}`)).arrayBuffer());
  } else {
    // Linux: the release ships archives only; the running binary is the same build.
    if (process.platform !== "linux" || `${process.platform}-${process.arch}` !== target) {
      throw new Error(`SEA target ${target} must be built on ${target}`);
    }
    await copyFile(process.execPath, file);
    return file;
  }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (!expected || actual !== expected) throw new Error(`Checksum mismatch for Node ${version} ${target}`);
  await writeFile(file, bytes);
  return file;
}

export async function buildSeaHost(target, outdir = join(root, "dist", "native-host")) {
  if (!SEA_TARGETS.includes(target)) throw new Error(`Unsupported SEA target: ${target}`);
  const { host } = await buildNativeHost(outdir);
  const work = join(outdir, `sea-${target}`);
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  const blob = join(work, "host.blob");
  const config = join(work, "sea-config.json");
  await writeFile(
    config,
    JSON.stringify({
      main: host,
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    }),
  );
  await run(process.execPath, ["--experimental-sea-config", config]);
  const executable = join(outdir, `clipboard-manager-host${target.startsWith("win") ? ".exe" : ""}`);
  await copyFile(await nodeBinary(target), executable);
  await run(process.execPath, [
    join(root, "node_modules", "postject", "dist", "cli.js"),
    executable,
    "NODE_SEA_BLOB",
    blob,
    "--sentinel-fuse",
    SEA_FUSE,
    "--overwrite",
  ]);
  await chmod(executable, 0o755);
  await rm(work, { recursive: true, force: true });
  // Store ids of the published extensions the packaged app registers the host
  // for (Chrome/Edge from the release environment; Firefox from the manifest).
  const manifest = JSON.parse(await readFile(join(root, "src-bex", "manifest.json"), "utf8"));
  const ids = {
    ...(process.env.CLIPBOARD_CHROME_EXTENSION_ID ? { chrome: process.env.CLIPBOARD_CHROME_EXTENSION_ID } : {}),
    ...(process.env.CLIPBOARD_EDGE_EXTENSION_ID ? { edge: process.env.CLIPBOARD_EDGE_EXTENSION_ID } : {}),
    firefox: manifest.firefox.browser_specific_settings.gecko.id,
  };
  await writeFile(join(outdir, "extension-ids.json"), `${JSON.stringify(ids, null, 2)}\n`);
  return { executable, size: (await stat(executable)).size, blobSha256: createHash("sha256").update(await readFile(host)).digest("hex") };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const option = (name) => {
    const index = process.argv.indexOf(name);
    return index > 0 ? process.argv[index + 1] : undefined;
  };
  const outdir = option("--outdir") ? resolve(option("--outdir")) : undefined;
  const target = option("--sea");
  if (target) {
    const result = await buildSeaHost(target, outdir);
    console.log(`Native host SEA built: ${result.executable} (${result.size} bytes)`);
  } else {
    const result = await buildNativeHost(outdir);
    console.log(`Native host built: ${result.host}`);
  }
}
