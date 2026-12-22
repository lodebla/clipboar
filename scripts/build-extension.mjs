#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build as bundle } from "esbuild";
import { build as buildUi } from "vite";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targets = ["chrome", "firefox"];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Target sections extend base objects and arrays rather than replacing permissions. */
function mergeManifest(base, override) {
  if (Array.isArray(base) && Array.isArray(override)) {
    return [...new Set([...base, ...override])];
  }
  if (isObject(base) && isObject(override)) {
    const merged = structuredClone(base);
    for (const [key, value] of Object.entries(override)) {
      merged[key] = key in merged ? mergeManifest(merged[key], value) : structuredClone(value);
    }
    return merged;
  }
  return structuredClone(override);
}

const scriptOutput = (file) => file.replace(/\.(?:tsx?|mts)$/, ".js");

export function createManifest(source, target, version) {
  if (!targets.includes(target)) throw new Error(`Unsupported extension target: ${target}`);
  const manifest = mergeManifest(source.all, source[target]);
  manifest.version = version;
  if (manifest.background?.service_worker) {
    manifest.background.service_worker = scriptOutput(manifest.background.service_worker);
  }
  if (manifest.background?.scripts) {
    manifest.background.scripts = manifest.background.scripts.map(scriptOutput);
  }
  for (const content of manifest.content_scripts ?? []) {
    content.js = content.js?.map(scriptOutput);
  }
  return manifest;
}

export async function buildExtension(target = "chrome") {
  if (!targets.includes(target)) throw new Error(`Unsupported extension target: ${target}`);
  execFileSync(process.execPath, [join(root, "scripts", "sync-version.js")], { cwd: root, stdio: "inherit" });
  const output = join(root, "dist", `bex-${target}`);
  const source = JSON.parse(await readFile(join(root, "src-bex", "manifest.json"), "utf8"));
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const manifest = createManifest(source, target, pkg.version);
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  await buildUi({ configFile: join(root, "vite.extension.config.ts"), mode: target });
  await cp(join(root, "src-bex", "assets"), join(output, "assets"), { recursive: true });
  await cp(join(root, "src-bex", "icons"), join(output, "icons"), { recursive: true });

  const browserBundle = {
    absWorkingDir: root,
    bundle: true,
    platform: "browser",
    target: target === "firefox" ? "firefox109" : "chrome100",
    jsx: "automatic",
    jsxImportSource: "preact",
    tsconfigRaw: { compilerOptions: { jsx: "react-jsx", jsxImportSource: "preact" } },
    alias: {
      src: join(root, "src"),
      "src-bex": join(root, "src-bex"),
      "react/jsx-runtime": "preact/jsx-runtime",
      "react/jsx-dev-runtime": "preact/jsx-dev-runtime",
    },
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
    },
    minify: true,
    legalComments: "inline",
    logLevel: "info",
  };

  // A content script cannot import chunks. Keep its full dependency graph in one IIFE.
  const content = await bundle({
    ...browserBundle,
    entryPoints: [join(root, "src-bex", "my-content-script.ts")],
    outfile: join(output, "my-content-script.js"),
    format: "iife",
    write: false,
  });
  let contentCss = await readFile(join(root, "src-bex", "assets", "content.css"), "utf8");
  for (const file of content.outputFiles) {
    if (file.path.endsWith(".css")) contentCss += `\n${file.text}`;
    else await writeFile(file.path, file.contents);
  }
  await writeFile(join(output, "assets", "content.css"), contentCss);

  await bundle({
    ...browserBundle,
    entryPoints: [join(root, "src-bex", "background.ts")],
    outfile: join(output, "background.js"),
    // Chromium MV3 uses a module service worker; Firefox uses classic background scripts.
    format: target === "chrome" ? "esm" : "iife",
  });
  await bundle({
    ...browserBundle,
    entryPoints: [join(root, "src-bex", "ocr-offscreen.ts")],
    outfile: join(output, "ocr-offscreen.js"),
    format: "iife",
  });
  await writeFile(join(output, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return output;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    options: { target: { type: "string", short: "T" } },
    allowPositionals: true,
  });
  if (positionals.length > 1 || (values.target && positionals.length)) {
    throw new Error("Usage: node scripts/build-extension.mjs [chrome|firefox|all] [--target <target>]");
  }
  const target = values.target ?? positionals[0] ?? "chrome";
  if (target !== "all" && !targets.includes(target)) {
    throw new Error(`Unsupported extension target: ${target}`);
  }
  for (const current of target === "all" ? targets : [target]) {
    console.log(`Extension built: ${await buildExtension(current)}`);
  }
}
