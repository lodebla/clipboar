// Run only inside the pinned checkout created by benchmark.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm, cp } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { deflateSync, inflateSync } from "node:zlib";
import { FileDesktopHistoryRepository } from "../../src-electron/repository/desktop-history-repository";
import { ProfileCryptoService } from "../../src-electron/crypto/profile-crypto";
import type { ClipboardItem } from "../../src/shared/types";
import { normalizeHistoryQuery } from "../../src/shared/history-query";
import { readImageDimensions } from "../../src/shared/image-dimensions";
const PROFILE = "core-benchmark";
const NOW = 1_800_000_000_000;
function chunk(name: string, data: Buffer): Buffer {
  const type = Buffer.from(name);
  let crc = 0xffffffff;
  for (const byte of Buffer.concat([type, data])) {
    crc ^= byte;
    for (let n = 0; n < 8; n++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length);
  type.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE((crc ^ 0xffffffff) >>> 0, data.length + 8);
  return output;
}
function png(seed: number): string {
  const width = 96,
    height = 96;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  let state = seed + 1;
  for (let y = 0; y < height; y++)
    for (let x = 1; x <= width * 3; x++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      raw[y * (width * 3 + 1) + x] = state >>> 24;
    }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return `data:image/png;base64,${Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]).toString("base64")}`;
}
function store(root: string): FileDesktopHistoryRepository {
  return new FileDesktopHistoryRepository({
    root,
    profileId: PROFILE,
    actorId: "benchmark-ts",
    cryptoProfile: ProfileCryptoService.createPlain(PROFILE),
    now: () => NOW,
    createId: randomUUID,
    thumbnailGenerator: {
      maxWidth: 192,
      maxHeight: 192,
      maxBytes: 64 * 1024,
      async generate(payload, mediaRevision) {
        const bytes = Buffer.from(payload.content.split(",")[1]!, "base64");
        const dimensions = readImageDimensions(bytes);
        if (
          !dimensions ||
          dimensions.format !== "png" ||
          dimensions.width > 192 ||
          dimensions.height > 192 ||
          bytes.length > 64 * 1024
        )
          throw new Error(
            "Benchmark image must fit its lossless thumbnail bounds",
          );
        // The generated sources fit the thumbnail bounds. A lossless re-encode with
        // a provenance chunk stays distinct even when zlib chooses identical stored blocks.
        const raw = inflateSync(
          bytes.subarray(41, 41 + bytes.readUInt32BE(33)),
        );
        const thumbnail = Buffer.concat([
          bytes.subarray(0, 33),
          chunk("IDAT", deflateSync(raw, { level: 0 })),
          chunk("tEXt", Buffer.from("Software\0Clipboard benchmark thumbnail")),
          chunk("IEND", Buffer.alloc(0)),
        ]);
        const dataUrl = `data:image/png;base64,${thumbnail.toString("base64")}`;
        return {
          id: payload.id,
          dataUrl,
          width: dimensions.width,
          height: dimensions.height,
          format: "image/png",
          byteLength: Buffer.byteLength(dataUrl, "utf8"),
          mediaRevision,
        };
      },
    },
  });
}
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
async function prepare(root: string) {
  await rm(path.join(root, "profile"), { recursive: true, force: true });
  await mkdir(root, { recursive: true });
  const repository = store(path.join(root, "profile"));
  await repository.open();
  const items: ClipboardItem[] = [];
  for (let i = 0; i < 10_000; i++)
    items.push({
      id: `text-${i}`,
      timestamp: NOW - i,
      type: "text",
      content: `Text ${i} ${i % 3 === 0 ? "benchmark needle" : "repository sample"} ${"ordinary text content ".repeat(8)}`,
      isPinned: i % 101 === 0,
      source: "desktop",
    });
  for (let i = 0; i < 500; i++)
    items.push({
      id: `image-${i}`,
      timestamp: NOW - i,
      type: "image",
      content: png(i),
      isPinned: false,
      source: "desktop",
    });
  await repository.transact(items.map((item) => ({ type: "add", item })));
  const catalog = await repository.getCatalogSnapshot();
  assert.equal(
    catalog.entries.filter((entry) => entry.type === "text").length,
    10_000,
  );
  assert.equal(
    catalog.entries.filter((entry) => entry.type === "image").length,
    500,
  );
  await repository.close();
  console.log(
    JSON.stringify({
      prepared: path.join(root, "profile"),
      textCount: 10_000,
      imageCount: 500,
      imageDimensions: "96x96 RGB deterministic noise PNG",
    }),
  );
}
async function run(root: string) {
  const runRoot = path.join(root, "ts-run");
  await rm(runRoot, { recursive: true, force: true });
  await cp(path.join(root, "profile"), runRoot, { recursive: true });
  const open: number[] = [];
  for (let i = 0; i < 5; i++) {
    const repository = store(runRoot);
    const t = performance.now();
    await repository.open();
    open.push(performance.now() - t);
    await repository.close();
  }
  const repository = store(runRoot);
  await repository.open();
  const catalog = await repository.getCatalogSnapshot();
  assert.equal(
    catalog.entries.filter((entry) => entry.type === "text").length,
    10_000,
  );
  assert.equal(
    catalog.entries.filter((entry) => entry.type === "image").length,
    500,
  );
  const request = normalizeHistoryQuery({
    query: "benchmark needle",
    limit: 30,
  });
  await repository.query(request);
  const query: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t = performance.now();
    await repository.query({ ...request, token: i });
    query.push(performance.now() - t);
  }
  const capture: number[] = [];
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    await repository.transact([
      {
        type: "add",
        item: {
          id: `benchmark-new-${i}`,
          timestamp: NOW + i + 1,
          type: "text",
          content: `benchmark capture ${i}`,
          isPinned: false,
          source: "desktop",
        },
      },
    ]);
    capture.push(performance.now() - t);
  }
  await repository.close();
  console.log(
    JSON.stringify({
      implementation: "TypeScript",
      textCount: 10_000,
      imageCount: 500,
      query: request.query,
      queryLimit: request.limit,
      openMs: median(open),
      queryMs: median(query),
      captureMs: median(capture),
      openSamples: open,
      querySamples: query,
      captureSamples: capture,
    }),
  );
  await rm(runRoot, { recursive: true, force: true });
}
const [mode, root] = process.argv.slice(2);
if (!root || !["--prepare", "--run"].includes(mode!))
  throw new Error("Usage: benchmark.ts --prepare|--run <root>");
(mode === "--prepare"
  ? prepare(path.resolve(root))
  : run(path.resolve(root))
).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
