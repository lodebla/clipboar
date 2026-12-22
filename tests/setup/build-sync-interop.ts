import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    syncInteropBinary: string;
  }
}

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Builds the Rust sync interop executable once per run. Clients spawn the binary directly, so a
 * cold Cargo target never spends a test's deadline compiling.
 */
export default async function setup(project: TestProject): Promise<void> {
  const child = spawn(
    process.env.CARGO || "cargo",
    [
      "build",
      "--quiet",
      "--message-format=json",
      "--manifest-path",
      join(repositoryRoot, "src-tauri", "Cargo.toml"),
      "-p",
      "desktop-e2e-tools",
      "--bin",
      "sync-interop",
    ],
    { cwd: repositoryRoot, stdio: ["ignore", "pipe", "inherit"] },
  );
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
  const [code] = (await once(child, "close")) as [number | null];
  if (code !== 0) throw new Error(`cargo build of sync-interop failed (${code})`);

  let executable: string | undefined;
  for (const line of output.split("\n")) {
    if (!line.startsWith("{")) continue;
    const message = JSON.parse(line) as { reason?: string; target?: { name?: string }; executable?: string | null };
    if (message.reason === "compiler-artifact" && message.target?.name === "sync-interop" && message.executable) {
      executable = message.executable;
    }
  }
  if (!executable) throw new Error("cargo did not report the sync-interop executable");
  project.provide("syncInteropBinary", executable);
}
