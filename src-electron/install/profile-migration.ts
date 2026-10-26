import { readFile, rename } from "node:fs/promises";
import path from "node:path";
import { normalizeClipboardItems } from "../../src/shared/data-contracts";
import type { ClipboardItem } from "../../src/shared/types";

/**
 * Upgrade from the pre-desktop Electron app (plan Task 17): its history lived
 * in `~/.clipboard-manager/history.json` (a ClipboardItem array rewritten on
 * every change). At startup the items are imported through the regular import
 * path (content ids, one transaction per clip, so deduplication and retention
 * apply), every clip must have been committed (retention may then drop old
 * ones, as it would have in the old app), and only then the legacy file is
 * renamed to a timestamped backup. Any failure leaves
 * the legacy file in place so the next start retries.
 */

export function legacyHistoryPath(homeDir: string): string {
  return path.join(homeDir, ".clipboard-manager", "history.json");
}

export type MigrationOutcome =
  | { status: "none" }
  | { status: "migrated"; imported: number; backup: string }
  | {
      status: "failed";
      code:
        | "LEGACY_READ_FAILED"
        | "LEGACY_UNREADABLE"
        | "LEGACY_INVALID"
        | "IMPORT_FAILED"
        | "VERIFY_FAILED"
        | "BACKUP_FAILED";
    };

export async function migrateLegacyHistory(options: {
  homeDir: string;
  /** Imports the clips; resolves with how many were committed. */
  importItems(items: ClipboardItem[]): Promise<number>;
  now?: () => Date;
}): Promise<MigrationOutcome> {
  const file = legacyHistoryPath(options.homeDir);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    return Reflect.get(Object(error), "code") === "ENOENT"
      ? { status: "none" }
      : { status: "failed", code: "LEGACY_READ_FAILED" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "failed", code: "LEGACY_UNREADABLE" };
  }
  // Lossless or nothing: the file is retired only if every record is a clip.
  if (!Array.isArray(parsed))
    return { status: "failed", code: "LEGACY_INVALID" };
  const items = normalizeClipboardItems(parsed);
  const valid = (item: ClipboardItem) =>
    ["text", "link", "code", "image"].includes(item.type) &&
    typeof item.content === "string" &&
    item.content.length > 0 &&
    Number.isFinite(item.timestamp);
  if (items.length !== parsed.length || !items.every(valid))
    return { status: "failed", code: "LEGACY_INVALID" };
  let committed: number;
  try {
    committed = await options.importItems(items);
  } catch {
    return { status: "failed", code: "IMPORT_FAILED" };
  }
  if (committed !== items.length)
    return { status: "failed", code: "VERIFY_FAILED" };
  const stamp = (options.now?.() ?? new Date())
    .toISOString()
    .replace(/[:.]/g, "-");
  const backup = `${file}.migrated-${stamp}`;
  try {
    await rename(file, backup);
  } catch {
    // Imported but not retired: a retry imports the same content again, which
    // content ids make idempotent (the same clips, merged).
    return { status: "failed", code: "BACKUP_FAILED" };
  }
  return { status: "migrated", imported: items.length, backup };
}
