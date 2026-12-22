#!/usr/bin/env tsx
/**
 * Seeds the production-scale desktop profile used by every performance measurement:
 * 10,000 text clips (every 100th one long) + 500 image clips, written through the
 * real `FileDesktopHistoryRepository` of the checkout under measurement.
 *
 * The seeding logic is a COPY of `seedProfile()` and its constants in
 * `tests/e2e-electron/desktop-performance.spec.ts` (lines 18-100 at commit 299478e):
 * the spec does not export it and importing a spec file would register its test.
 * Keep it identical to the spec. A later agent replaces this with a Rust seeder that
 * must produce the same logical content (ids `text-N`/`image-N`, timestamps
 * `now - N` / `now - 10_000 - N`, `desktop-app` actor, 1x1 PNG thumbnails).
 *
 *   npx tsx scripts/perf/seed-profile.ts --root <checkout> [--text 10000] [--images 500]
 *
 * Prints one `PERF_SEED {json}` line. The repository code is imported from `--root`
 * (not from the tooling worktree) so the seed always matches the measured commit.
 */
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { measureTree } from "./metrics";

export const TEXT_CLIPS = 10_000;
export const IMAGE_CLIPS = 500;
const FULL_TEXT_MARKER = "full-body-tail-";
const FULL_IMAGE_MARKER = "full-image-original";
const IMAGE_BODY_PADDING = "A".repeat(32 * 1024);
const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** Thumbnail generator of the spec: a fixed 1x1 PNG per clip. */
const thumbnails = {
  maxWidth: 320,
  maxHeight: 240,
  async generate(payload: { id: string }, mediaRevision: unknown) {
    const dataUrl = `${PIXEL}#t${payload.id}`;
    return {
      id: payload.id,
      dataUrl,
      width: 1,
      height: 1,
      format: "image/png",
      byteLength: Buffer.byteLength(dataUrl, "utf8"),
      mediaRevision,
    };
  },
};

/** Constructor surface of `FileDesktopHistoryRepository` that seeding uses. */
interface SeedRepository {
  open(): Promise<unknown>;
  transact(operations: unknown[]): Promise<unknown>;
  close(): Promise<unknown>;
}
type RepositoryModule = {
  FileDesktopHistoryRepository: new (options: {
    root: string;
    actorId: string;
    thumbnailGenerator: typeof thumbnails;
  }) => SeedRepository;
};

export interface SeededProfile {
  /** The user-data directory to pass to the app (`CLIPBOARD_DESKTOP_USER_DATA`). */
  userData: string;
  textClips: number;
  imageClips: number;
  seedSeconds: number;
  apparentBytes: number;
  files: number;
}

/** Where profiles go: RAM-backed `/dev/shm` like the spec (no disk I/O in the measurement). */
export const profileBase = (): string => (existsSync("/dev/shm") ? "/dev/shm" : tmpdir());

export async function seedProfile(
  root: string,
  counts: { textClips?: number; imageClips?: number } = {},
): Promise<SeededProfile> {
  const textClips = counts.textClips ?? TEXT_CLIPS;
  const imageClips = counts.imageClips ?? IMAGE_CLIPS;
  const started = performance.now();
  const modulePath = path.join(root, "src-electron", "repository", "desktop-history-repository.ts");
  // Module of the measured checkout, resolved at runtime: not part of this tree's graph.
  const { FileDesktopHistoryRepository }: RepositoryModule = await import(pathToFileURL(modulePath).href);
  const userData = mkdtempSync(path.join(profileBase(), "kb-perf-electron-"));
  const repository = new FileDesktopHistoryRepository({
    root: path.join(userData, "profile"),
    actorId: "desktop-app",
    thumbnailGenerator: thumbnails,
  });
  await repository.open();
  try {
    const now = Date.now();
    for (let start = 0; start < textClips; start += 500) {
      await repository.transact(
        Array.from({ length: Math.min(500, textClips - start) }, (_, offset) => {
          const index = start + offset;
          return {
            type: "add" as const,
            item: {
              id: `text-${index}`,
              type: "text" as const,
              // Every 100th clip is far longer than the preview, with a marker
              // only its full body contains.
              content:
                index % 100 === 0
                  ? `scale text clip number ${index} ${"lorem ipsum ".repeat(400)}${FULL_TEXT_MARKER}${index}`
                  : `scale text clip number ${index}`,
              timestamp: now - index,
              isPinned: false,
              source: "desktop" as const,
            },
          };
        }),
      );
    }
    for (let start = 0; start < imageClips; start += 100) {
      await repository.transact(
        Array.from({ length: Math.min(100, imageClips - start) }, (_, offset) => {
          const index = start + offset;
          return {
            type: "add" as const,
            item: {
              id: `image-${index}`,
              type: "image" as const,
              // Image bodies are large; only the originals carry the marker.
              content: `${PIXEL}#${index}-${IMAGE_BODY_PADDING}${FULL_IMAGE_MARKER}`,
              timestamp: now - textClips - index,
              isPinned: false,
              source: "desktop" as const,
            },
          };
        }),
      );
    }
  } finally {
    await repository.close();
  }
  const size = measureTree(userData);
  return {
    userData,
    textClips,
    imageClips,
    seedSeconds: (performance.now() - started) / 1000,
    apparentBytes: size.apparentBytes,
    files: size.files,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      text: { type: "string" },
      images: { type: "string" },
    },
  });
  if (!values.root) throw new Error("--root <checkout> is required");
  const seeded = await seedProfile(path.resolve(values.root), {
    textClips: values.text === undefined ? undefined : Number(values.text),
    imageClips: values.images === undefined ? undefined : Number(values.images),
  });
  console.log(`PERF_SEED ${JSON.stringify(seeded)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    process.exitCode = 1;
  });
}
