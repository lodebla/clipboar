#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TIMESTAMP_URL = "https://timestamp.digicert.com";

export function signingConfiguration(env = process.env) {
  const certificateFile = env.WIN_CSC_FILE?.trim() ?? "";
  const password = env.WIN_CSC_KEY_PASSWORD ?? "";
  if (!certificateFile && !password) return null;
  if (!certificateFile || !password.trim()) {
    throw new Error("Set both WIN_CSC_FILE and WIN_CSC_KEY_PASSWORD to sign Windows binaries.");
  }
  if (!existsSync(certificateFile) || !statSync(certificateFile).isFile()) {
    throw new Error(`WIN_CSC_FILE does not name a readable certificate file: ${certificateFile}`);
  }
  return { certificateFile: resolve(certificateFile), password };
}

export function signWindowsExecutable(filePath, {
  env = process.env,
  platform = process.platform,
  spawn = spawnSync,
} = {}) {
  const executable = resolve(filePath);
  if (!existsSync(executable) || !statSync(executable).isFile()) {
    throw new Error(`Windows signing target does not exist: ${executable}`);
  }
  const signing = signingConfiguration(env);
  if (!signing) return { path: executable, signed: false };
  if (platform !== "win32") {
    throw new Error("WIN_CSC_FILE signing requires Windows SignTool; run the signed release build on Windows.");
  }

  const tool = env.TAURI_WINDOWS_SIGNTOOL_PATH || "signtool.exe";
  const result = spawn(tool, [
    "sign",
    "/fd", "SHA256",
    "/f", signing.certificateFile,
    "/p", signing.password,
    "/tr", TIMESTAMP_URL,
    "/td", "SHA256",
    executable,
  ], { stdio: "inherit", windowsHide: true, env });
  if (result.error || result.status !== 0) {
    throw new Error(`SignTool could not sign ${executable}${result.status === null ? `: ${result.error?.message ?? "process failed"}` : ` (exit ${result.status})`}`);
  }
  return { path: executable, signed: true };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const executable = process.argv[2];
  if (!executable || process.argv.length !== 3) {
    throw new Error("Usage: node scripts/sign-windows.mjs <executable>");
  }
  const result = signWindowsExecutable(executable);
  if (!result.signed) console.log("Signing is not configured; producing an unsigned local build.");
}
