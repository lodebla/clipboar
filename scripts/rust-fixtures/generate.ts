import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  mkdir,
  cp,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateMerge } from "./merge";
import { generateIpc } from "./ipc";
import { generateSettings } from "./settings";
import { generateCategory } from "./category";
import { generateEnvelope } from "./envelope";
import { generateHandoff } from "./handoff";
import { generateProfile } from "./profile";
import { generateSearch } from "./search";
import { generateSync } from "./sync";

const repo = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const committed = path.join(repo, "src-tauri/fixtures");
async function files(root: string, prefix = ""): Promise<string[]> {
  const list: string[] = [];
  for (const entry of await readdir(path.join(root, prefix), {
    withFileTypes: true,
  })) {
    const name = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) list.push(...(await files(root, name)));
    else if (entry.isFile()) list.push(name);
    else throw new Error(`Fixture is not a regular file: ${name}`);
  }
  return list.sort();
}
async function digestFiles(root: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of await files(root))
    if (file !== "manifest.json")
      hashes[file] = createHash("sha256")
        .update(await readFile(path.join(root, file)))
        .digest("hex");
  return hashes;
}
async function main() {
  const write = process.argv.includes("--write");
  const check = process.argv.includes("--check");
  if (write === check)
    throw new Error("Choose exactly one of --write or --check");
  const stage = await mkdtemp(
    path.join(os.tmpdir(), "clipboard-rust-fixtures-"),
  );
  try {
    await generateMerge(stage);
    await generateIpc(stage);
    await generateSettings(stage);
    await generateCategory(stage);
    // Real TS implementations own all values/bytes. The fixture scripts only control inputs.
    await generateEnvelope(stage, { check });
    await generateHandoff(stage, { check });
    await generateProfile(stage, { check });
    await generateSearch(stage, { check });
    await generateSync(stage, { check });
    const hashes = await digestFiles(stage);
    const sourceRevision = execFileSync(
      "git",
      [
        "log",
        "-1",
        "--format=%H",
        "--",
        "src-electron",
        "src/shared",
        "src-bex/history-query-service.ts",
        "src-bex/history-search-engine.ts",
        "src-bex/history-search-trigram.ts",
      ],
      { cwd: repo, encoding: "utf8" },
    ).trim();
    const manifest = {
      fixtureSchema: 1,
      sourceRevision,
      node: process.versions.node,
      unicode: process.versions.unicode,
      locale: Intl.DateTimeFormat().resolvedOptions().locale,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      files: hashes,
    };
    if (write) {
      await mkdir(committed, { recursive: true });
      // Replace only generated fixture groups; unrelated fixture owners retain their directories.
      const groups = new Set(
        (await files(stage)).map((file) => file.split("/")[0]!),
      );
      for (const group of groups) {
        await rm(path.join(committed, group), { recursive: true, force: true });
        await cp(path.join(stage, group), path.join(committed, group), {
          recursive: true,
        });
      }
      await writeFile(
        path.join(committed, "manifest.json"),
        JSON.stringify(manifest, null, 2) + "\n",
      );
      console.log(
        `Wrote ${Object.keys(hashes).length} TS-produced fixture files`,
      );
    } else {
      const saved = JSON.parse(
        await readFile(path.join(committed, "manifest.json"), "utf8"),
      ) as typeof manifest;
      if (
        saved.fixtureSchema !== manifest.fixtureSchema ||
        saved.sourceRevision !== manifest.sourceRevision ||
        saved.unicode !== manifest.unicode ||
        saved.locale !== manifest.locale ||
        saved.timeZone !== manifest.timeZone
      )
        throw new Error(
          "Fixture provenance changed; deliberately regenerate fixtures",
        );
      for (const [name, hash] of Object.entries(hashes)) {
        if (saved.files[name] !== hash)
          throw new Error(`Regenerated fixture differs: ${name}`);
        const actual = createHash("sha256")
          .update(await readFile(path.join(committed, name)))
          .digest("hex");
        if (actual !== hash)
          throw new Error(`Committed fixture digest differs: ${name}`);
      }
      if (Object.keys(saved.files).some((name) => !(name in hashes)))
        throw new Error("Provenance contains stale generated files");
      console.log(
        `Checked ${Object.keys(hashes).length} TS-produced fixture files`,
      );
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
