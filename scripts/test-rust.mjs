#!/usr/bin/env node
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildNativeHost } from "./build-native-host.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--security") || args.length > 1) {
  throw new Error("Usage: node scripts/test-rust.mjs [--security]");
}
const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
const env = {
  ...process.env,
  [pathKey]: [join(homedir(), ".cargo", "bin"), process.env[pathKey]].filter(Boolean).join(delimiter),
  CARGO_TARGET_DIR: resolve(root, process.env.CARGO_TARGET_DIR || "native/target"),
  CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS || "2",
  CARGO_INCREMENTAL: "0",
  TZ: process.env.TZ || "UTC",
};
const host = await buildNativeHost(undefined, undefined, env);
env.CLIPBOARD_NATIVE_HOST_BINARY = host.executable;

async function cargo(manifest, arguments_) {
  const { promise, resolve: done, reject } = Promise.withResolvers();
  const child = spawn(env.CARGO || "cargo", ["test", "--manifest-path", join(root, manifest), ...arguments_], {
    cwd: root, env, stdio: "inherit", windowsHide: true,
  });
  child.once("error", reject);
  child.once("close", (code, signal) => {
    if (code === 0) done();
    else reject(new Error(`Rust verification failed (${signal ?? `exit ${code}`})`));
  });
  await promise;
}

if (args.includes("--security")) {
  await cargo("src-tauri/Cargo.toml", ["-p", "desktop-store", "--test", "security_plaintext"]);
  await cargo("src-tauri/Cargo.toml", ["-p", "desktop-services", "--test", "security_logging", "--test", "invoke_hostile", "--test", "invoke_authorization"]);
  await cargo("src-tauri/Cargo.toml", ["-p", "desktop-sync", "--test", "native_host"]);
  await cargo("src-tauri/Cargo.toml", ["-p", "clipboard-desktop", "--lib", "ipc::"]);
} else {
  await cargo("native/Cargo.toml", ["--workspace"]);
  await cargo("src-tauri/Cargo.toml", ["--workspace"]);
}
