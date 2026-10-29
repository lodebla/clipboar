#!/usr/bin/env node
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { build as bundle } from "esbuild";
import { build as buildUi } from "vite";
import { build as packageApp, Platform, Arch } from "electron-builder";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);

/** Builds the runnable app directory; packaging is optional for local Electron E2E. */
export async function buildElectron({ skipPackage = false } = {}) {
  const output = join(root, "dist", "electron", "UnPackaged");
  await run(process.execPath, [join(root, "scripts", "sync-version.js")], { cwd: root });
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await buildUi({ configFile: join(root, "vite.desktop.config.ts") });
  await cp(join(root, "dist", "desktop-ui"), output, { recursive: true });

  const electronBundle = {
    absWorkingDir: root,
    bundle: true,
    platform: "node",
    target: "node22",
    external: ["electron"],
    tsconfigRaw: { compilerOptions: { target: "ES2022" } },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env.DESKTOP_PRELOAD_FOLDER": JSON.stringify("preload"),
      "process.env.DESKTOP_PRELOAD_EXTENSION": JSON.stringify(".cjs"),
    },
    logLevel: "info",
  };
  await bundle({
    ...electronBundle,
    entryPoints: [join(root, "src-electron", "electron-main.ts")],
    outfile: join(output, "electron-main.js"),
    format: "esm",
    // Bundled CommonJS dependencies can still require Node builtins from the ESM main.
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  });
  await bundle({
    ...electronBundle,
    entryPoints: [join(root, "src-electron", "electron-preload.ts")],
    outfile: join(output, "preload", "electron-preload.cjs"),
    format: "cjs",
  });
  await cp(join(root, "src-electron", "icons"), join(output, "icons"), { recursive: true });
  await cp(join(root, "vendor", "ocr-desktop"), join(output, "ocr"), { recursive: true });
  await cp(join(root, "LICENSE"), join(output, "LICENSE"));

  // All runtime dependencies are bundled, including the self-contained OCR workers.
  const appPackage = Object.fromEntries(
    ["name", "version", "description", "productName", "author", "license", "homepage", "repository", "bugs"]
      .filter((key) => pkg[key] !== undefined)
      .map((key) => [key, pkg[key]]),
  );
  appPackage.type = "module";
  appPackage.main = "electron-main.js";
  await writeFile(join(output, "package.json"), `${JSON.stringify(appPackage, null, 2)}\n`);

  if (!skipPackage) {
    // This script is also a standalone entry point: do not depend on npm lifecycle hooks.
    for (const args of [
      ["build-native-host.mjs", "--target", "win-x64"],
      ["build-win-helper.mjs"],
    ]) {
      const nativeBuild = await run(process.execPath, [join(root, "scripts", args[0]), ...args.slice(1)], {
        cwd: root, env: process.env, maxBuffer: 10 * 1024 * 1024,
      });
      if (nativeBuild.stdout) process.stdout.write(nativeBuild.stdout);
      if (nativeBuild.stderr) process.stderr.write(nativeBuild.stderr);
    }
    const config = {
      extends: join(root, "electron-builder.yml"),
      ...(process.env.WIN_CSC_FILE ? { win: { signtoolOptions: { certificateFile: process.env.WIN_CSC_FILE, certificatePassword: process.env.WIN_CSC_KEY_PASSWORD } } } : {}),
    };
    await packageApp({
      projectDir: root,
      config,
      targets: Platform.WINDOWS.createTarget(["nsis"], Arch.x64),
      publish: "never",
    });
  }
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { "skip-pkg": { type: "boolean", default: false } } });
  console.log(`Electron built: ${await buildElectron({ skipPackage: values["skip-pkg"] })}`);
}
