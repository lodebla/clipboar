import { readdir, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { syncParentDirectory, writeAtomicFile } from "./atomic-file";

export const ENCRYPTION_MIGRATION_FILE = "encryption-migration.json";
export const ENCRYPTION_STAGE = ".encryption-stage";

export interface EncryptionMigrationJournal {
  targetGeneration: string;
  originalFiles: string[];
  encryptedFiles: string[];
}

export async function migrationFiles(root: string, directory = root): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (directory === root && (entry.name === ENCRYPTION_STAGE || entry.name === ENCRYPTION_MIGRATION_FILE)) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await migrationFiles(root, path));
    else if (entry.isFile()) files.push(relative(root, path));
    else throw new Error("Unsupported repository migration entry");
  }
  return files;
}

async function removeEmptyDirectories(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const child = join(directory, entry.name);
      await removeEmptyDirectories(child);
      await rmdir(child).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
      });
      await syncParentDirectory(directory);
    }
  }
}

/** Manifest publication is the sole migration commit boundary. Safe before crypto unlock. */
export async function recoverEncryptionMigration(root: string): Promise<void> {
  let journal: EncryptionMigrationJournal;
  try {
    journal = JSON.parse(await readFile(join(root, ENCRYPTION_MIGRATION_FILE), "utf8")) as EncryptionMigrationJournal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      await rm(join(root, ENCRYPTION_STAGE), { recursive: true, force: true });
      return;
    }
    throw error;
  }
  if (!/^generation-[1-9]\d*$/.test(journal.targetGeneration) || !Array.isArray(journal.originalFiles) || !Array.isArray(journal.encryptedFiles)) {
    throw new Error("Invalid encryption migration journal");
  }
  const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as { cipherSuite: string; committedGeneration: string };
  const committed = manifest.cipherSuite !== "none" && manifest.committedGeneration === journal.targetGeneration;
  const paths = committed ? journal.originalFiles : journal.encryptedFiles;
  for (const path of paths) {
    if (typeof path !== "string" || isAbsolute(path) || path.split(/[\\/]/).includes("..") || ["CURRENT", "manifest.json", ENCRYPTION_MIGRATION_FILE].includes(path)) {
      throw new Error("Invalid encryption migration path");
    }
    await rm(join(root, path), { force: true });
    await syncParentDirectory(dirname(join(root, path))).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  if (committed) await writeAtomicFile(join(root, "CURRENT"), Buffer.from(`${journal.targetGeneration}\n`));
  await rm(join(root, ENCRYPTION_STAGE), { recursive: true, force: true });
  await removeEmptyDirectories(root);
  await rm(join(root, ENCRYPTION_MIGRATION_FILE), { force: true });
  await syncParentDirectory(root);
}
