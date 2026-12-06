#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;
const TAURI_CLI = join(ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js");

export function windowsBuildPlan(platform = process.platform) {
  return [
    [NODE, ["scripts/build-native-host.mjs", "--target", "win-x64"]],
    [NODE, ["scripts/build-win-helper.mjs", "--target", "x86_64-pc-windows-gnu"]],
    [NODE, ["scripts/sign-windows.mjs", "dist/native-host/clipboard-manager-host.exe"]],
    [NODE, ["scripts/sign-windows.mjs", "dist/win-helper/clipboard-win-helper.exe"]],
    [NODE, [
      TAURI_CLI,
      "build",
      ...(platform === "win32" ? [] : ["--runner", "cargo-xwin"]),
      "--target", "x86_64-pc-windows-msvc",
      "--config", "src-tauri/tauri.windows.conf.json",
      "--bundles", "nsis",
    ]],
  ];
}

export function buildWindowsDesktop({
  platform = process.platform,
  env = process.env,
  run = spawnSync,
  cwd = ROOT,
} = {}) {
  // Keep cargo-xwin's clang-cl default: QuickJS emits MSVC-specific C11 flags.
  const buildEnv = {
    ...env,
    CARGO_TARGET_DIR: resolve(ROOT, env.CARGO_TARGET_DIR || join("native", "target")),
    ...(env.WIN_CSC_FILE?.trim() ? { WIN_CSC_FILE: resolve(ROOT, env.WIN_CSC_FILE.trim()) } : {}),
  };
  for (const [command, args] of windowsBuildPlan(platform)) {
    const result = run(command, args, { cwd, env: buildEnv, stdio: "inherit", windowsHide: true });
    if (result.error || result.status !== 0) {
      throw new Error(`Windows desktop build step failed${result.status === null ? `: ${result.error?.message ?? "process failed"}` : ` (exit ${result.status})`}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    throw new Error("build:desktop:windows accepts no extra arguments; production builds do not enable e2e.");
  }
  try {
    buildWindowsDesktop();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
