#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;
const TAURI_CLI = join(ROOT, "node_modules", "@tauri-apps", "cli", "tauri.js");

export function linuxBuildPlan() {
  return [
    [NODE, ["scripts/build-native-host.mjs", "--target", "linux-x64"]],
    [NODE, [
      TAURI_CLI,
      "build",
      "--config", "src-tauri/tauri.linux.conf.json",
      "--bundles", "deb",
    ]],
  ];
}

export function buildLinuxDesktop({ env = process.env, run = spawnSync, cwd = ROOT } = {}) {
  const buildEnv = { ...env, CARGO_TARGET_DIR: resolve(ROOT, env.CARGO_TARGET_DIR || join("native", "target")) };
  for (const [command, args] of linuxBuildPlan()) {
    const result = run(command, args, { cwd, env: buildEnv, stdio: "inherit", windowsHide: true });
    if (result.error || result.status !== 0) {
      throw new Error(`Linux desktop build step failed${result.status === null ? `: ${result.error?.message ?? "process failed"}` : ` (exit ${result.status})`}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 2) {
    throw new Error("build:desktop accepts no extra arguments; production builds do not enable e2e.");
  }
  try {
    buildLinuxDesktop();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
