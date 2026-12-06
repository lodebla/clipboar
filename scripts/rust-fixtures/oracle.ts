import { execFile, spawn } from "node:child_process";
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const fixtureRoot = path.join(repo, "src-tauri/fixtures");

async function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: "inherit",
    windowsHide: true,
  });
  child.once("error", reject);
  child.once("close", (code, signal) => {
    if (code === 0) resolve();
    else reject(new Error(`${command} failed (${signal ?? `exit ${code}`})`));
  });
  await promise;
}

/** Executes current fixture tooling against source files archived from the fixture's pinned revision. */
export async function runHistoricalOracle(
  entry: string,
  args: string[] = [],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<void> {
  const manifest = JSON.parse(
    await readFile(path.join(fixtureRoot, "manifest.json"), "utf8"),
  ) as { sourceRevision?: unknown };
  if (
    typeof manifest.sourceRevision !== "string" ||
    !/^[a-f0-9]{40}$/.test(manifest.sourceRevision)
  ) {
    throw new Error("Fixture manifest does not contain a pinned sourceRevision");
  }
  const revision = manifest.sourceRevision;
  const oracleGitRoot = path.resolve(
    process.env.CLIPBOARD_TS_ORACLE_ROOT ?? repo,
  );
  await execFileAsync(
    "git",
    ["-C", oracleGitRoot, "cat-file", "-e", `${revision}^{commit}`],
    { encoding: "utf8" },
  ).catch(() => {
    throw new Error(
      `TypeScript oracle revision ${revision} is unavailable in ${oracleGitRoot}; set CLIPBOARD_TS_ORACLE_ROOT to a checkout containing that exact commit`,
    );
  });

  const nodeModules = path.join(repo, "node_modules");
  await access(nodeModules).catch(() => {
    throw new Error("TypeScript oracle requires the current checkout's node_modules");
  });
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), "clipboard-ts-oracle-"),
  );
  try {
    const archive = path.join(temporary, "oracle.tar");
    await execFileAsync(
      "git",
      [
        "-C",
        oracleGitRoot,
        "archive",
        "--format=tar",
        `--output=${archive}`,
        revision,
      ],
      { encoding: "utf8" },
    );
    await execFileAsync("tar", ["-xf", archive, "-C", temporary], {
      encoding: "utf8",
    });
    await rm(archive, { force: true });

    const historicalScripts = path.join(temporary, "scripts/rust-fixtures");
    await rm(historicalScripts, { recursive: true, force: true });
    await mkdir(path.dirname(historicalScripts), { recursive: true });
    await cp(path.join(repo, "scripts/rust-fixtures"), historicalScripts, {
      recursive: true,
    });

    const historicalFixtures = path.join(temporary, "src-tauri/fixtures");
    await rm(historicalFixtures, { recursive: true, force: true });
    await mkdir(path.dirname(historicalFixtures), { recursive: true });
    await cp(fixtureRoot, historicalFixtures, { recursive: true });
    await symlink(
      nodeModules,
      path.join(temporary, "node_modules"),
      process.platform === "win32" ? "junction" : "dir",
    );

    await runProcess(
      process.execPath,
      ["--import", "tsx", entry, ...args],
      {
        cwd: temporary,
        env: {
          ...process.env,
          CLIPBOARD_FIXTURE_OUTPUT_ROOT: fixtureRoot,
          CLIPBOARD_FIXTURE_SOURCE_REVISION: revision,
          ...extraEnv,
        },
      },
    );
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
