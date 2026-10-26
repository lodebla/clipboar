import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep, toNamespacedPath } from "node:path";
import { mkdir, open, rename, unlink } from "node:fs/promises";

const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const code = "code" in error ? error.code : undefined;
  return (
    code === "EINVAL" ||
    code === "ENOTSUP" ||
    code === "EOPNOTSUPP" ||
    code === "EPERM"
  );
}

export async function syncParentDirectory(directory: string): Promise<void> {
  let handle;
  try {
    handle = await open(directory, "r");
    await handle.sync();
  } catch (error) {
    if (!isUnsupportedDirectorySyncError(error)) {
      throw error;
    }
  } finally {
    await handle?.close();
  }
}

/** Creates a directory tree and durably publishes every newly created link. */
export async function ensureDurableDirectory(directory: string): Promise<void> {
  const target = resolve(directory);
  const firstCreated = await mkdir(target, {
    recursive: true,
    mode: DIRECTORY_MODE,
  });
  if (!firstCreated) return;

  const first = resolve(firstCreated);
  // On Windows, recursive mkdir returns the first created path with the
  // extended-length `\\?\` prefix, while `target` may not have it. Normalize
  // both to the same namespace before calculating the remaining segments.
  const remainder = relative(toNamespacedPath(first), toNamespacedPath(target));
  let created = first;
  await syncParentDirectory(dirname(created));
  if (!remainder) return;

  for (const segment of remainder.split(sep)) {
    if (!segment) continue;
    created = join(created, segment);
    await syncParentDirectory(dirname(created));
  }
}

/**
 * Writes bytes through a sibling temporary file and publishes them with rename.
 * The temporary file is exclusive, private, and removed whenever publication
 * does not complete.
 */
export async function writeAtomicFile(
  destination: string,
  bytes: Uint8Array,
): Promise<void> {
  const parent = dirname(destination);
  await ensureDurableDirectory(parent);

  const temporary = `${destination}.${randomUUID()}.tmp`;
  let handle;
  let published = false;

  try {
    handle = await open(temporary, "wx", FILE_MODE);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = undefined;

    await rename(temporary, destination);
    published = true;
    await syncParentDirectory(parent);
  } finally {
    await handle?.close().catch(() => undefined);
    if (!published) {
      await unlink(temporary).catch(() => undefined);
    }
  }
}

/** Writes a JSON value as UTF-8 with one trailing newline. */
export async function writeAtomicJson(
  destination: string,
  value: unknown,
): Promise<void> {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Cannot atomically write an undefined JSON value");
  }

  await writeAtomicFile(destination, Buffer.from(`${serialized}\n`, "utf8"));
}
