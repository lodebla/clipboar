import { readdir, mkdir, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, basename } from "node:path";
import { writeAtomicJson } from "./atomic-file";
import type { FileLayout } from "./file-layout";
import { safeSegment } from "./file-layout";

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

export interface RecoveryDiagnostic {
  schemaVersion: 1;
  timestamp: number;
  reason: string;
  context?: Record<string, unknown>;
}

type RecoveryDiagnosticInput = Pick<RecoveryDiagnostic, "reason" | "context">;

/** Persist a recovery reason and non-payload context as one atomic JSON record. */
export async function recordRecovery(
  layout: FileLayout,
  diagnostic: RecoveryDiagnosticInput | RecoveryDiagnostic,
  timestamp = Date.now(),
): Promise<string> {
  const record: RecoveryDiagnostic = {
    schemaVersion: 1,
    timestamp,
    reason: diagnostic.reason,
    ...(diagnostic.context === undefined
      ? {}
      : { context: diagnostic.context }),
  };
  const id = `${timestamp}-${diagnostic.reason}-${randomUUID()}`;
  const destination = layout.recoveryRecord(id);
  await writeAtomicJson(destination, record);
  return destination;
}

/** Moves the pre-repair root manifest into recovery without touching records. */
export async function quarantineManifest(
  layout: FileLayout,
  recoveryId: string,
): Promise<string | null> {
  await mkdir(layout.recovery, { recursive: true, mode: 0o700 });
  const destination = join(
    layout.recovery,
    `${safeSegment(recoveryId)}-manifest.json`,
  );
  try {
    await rename(layout.manifest, destination);
    return destination;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  }
}

/**
 * Move transaction journals out of the live transaction directory. Only journal
 * directory entries are inspected; object and generation payloads are never
 * read, deleted, or moved by this routine.
 */
export async function quarantineTransactionJournals(
  layout: FileLayout,
  recoveryId: string,
): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(layout.transactions, { withFileTypes: true });
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return [];
    throw error;
  }

  const journals = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".journal"))
    .sort((left, right) => left.name.localeCompare(right.name));
  if (journals.length === 0) return [];

  await mkdir(layout.recovery, { recursive: true, mode: 0o700 });
  const destinations: string[] = [];
  const recoveryPrefix = safeSegment(recoveryId);

  for (const journal of journals) {
    const source = join(layout.transactions, journal.name);
    const journalName = basename(journal.name);
    let destination = join(
      layout.recovery,
      `${recoveryPrefix}-${safeSegment(journalName)}`,
    );

    try {
      await rename(source, destination);
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) {
        if (hasErrorCode(error, "ENOENT")) continue;
        throw error;
      }

      let suffix = 1;
      while (true) {
        destination = join(
          layout.recovery,
          `${recoveryPrefix}-${safeSegment(journalName)}-${suffix}`,
        );
        try {
          await rename(source, destination);
          break;
        } catch (retryError) {
          if (hasErrorCode(retryError, "ENOENT")) {
            destination = "";
            break;
          }
          if (hasErrorCode(retryError, "EEXIST")) {
            suffix += 1;
            continue;
          }
          throw retryError;
        }
      }
      if (destination === "") continue;
    }

    destinations.push(destination);
  }

  return destinations;
}
