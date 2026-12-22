import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createSyncReplicaState,
  mergeOperations,
  nextLocalClock,
  compactTombstones,
  materializeQuickSlots,
  effectiveReplacementLineage,
} from "../../src/shared/sync-merge";
import {
  compareHybridLogicalClock as compareClock,
  decodeBase64Url,
  parseSyncEnvelope,
  parseSyncOperation,
  parseHybridLogicalClock,
} from "../../src/shared/sync-contracts";
import type {
  SyncOperation,
  SyncOperationKind,
  HybridLogicalClock,
} from "../../src/shared/sync-contracts";
import type { ClipboardItem } from "../../src/shared/types";

const item = (
  id: string,
  fields: Partial<ClipboardItem> = {},
): ClipboardItem => ({
  id,
  timestamp: 1000,
  type: "text",
  content: `fixture ${id}`,
  isPinned: false,
  source: "desktop",
  ...fields,
});
const operation = (
  kind: SyncOperationKind,
  targetId: string,
  body: unknown,
  wallTime: number,
  actorId = "actor-a",
  counter = 0,
): SyncOperation => ({
  schemaVersion: 1,
  operationId: `${actorId}-${wallTime}-${counter}-${kind}-${targetId}`,
  actorId,
  clock: { wallTime, counter, actorId },
  kind,
  targetId,
  encryptedBody: { mode: "none", body },
});
export async function generateMerge(outputRoot: string): Promise<void> {
  const a = item("clip-a");
  const line = { rootId: "clip-a", generation: null };
  const collections: Array<[string, SyncOperation[]]> = [
    [
      "independent-metadata",
      [
        operation("clip-upsert", "clip-a", { item: a }, 10),
        operation("pin-set", "clip-a", { isPinned: true }, 12),
        operation("language-set", "clip-a", { language: "rust" }, 13),
        operation(
          "clip-upsert",
          "clip-a",
          { item: { ...a, content: "new", timestamp: 2000 } },
          11,
        ),
      ],
    ],
    [
      "delete-upsert-equal-actor",
      [
        operation("clip-upsert", "clip-a", { item: a }, 20, "a"),
        operation("clip-delete", "clip-a", {}, 20, "z"),
        operation(
          "clip-upsert",
          "clip-a",
          { item: { ...a, content: "old" } },
          19,
          "z",
        ),
      ],
    ],
    [
      "equal-register-does-not-overwrite",
      [
        operation("pin-set", "clip-a", { isPinned: true }, 20),
        operation("pin-set", "clip-a", { isPinned: false }, 20),
      ],
    ],
    [
      "replacement-chain-late-capture",
      [
        operation("clip-upsert", "clip-a", { item: a }, 10),
        operation(
          "clip-replace",
          "clip-b",
          { fromId: "clip-a", lineage: line, item: item("clip-b") },
          12,
        ),
        operation(
          "clip-replace",
          "clip-c",
          { fromId: "clip-b", lineage: line, item: item("clip-c") },
          14,
        ),
        operation(
          "clip-upsert",
          "clip-b",
          { item: item("clip-b", { content: "late" }) },
          11,
        ),
        operation("slot-assign", "1", { slot: 1, itemId: "clip-a" }, 9),
      ],
    ],
    [
      "concurrent-replacement-head",
      [
        operation("clip-upsert", "clip-a", { item: a }, 10),
        operation(
          "clip-replace",
          "clip-b",
          { fromId: "clip-a", lineage: line, item: item("clip-b") },
          12,
          "a",
        ),
        operation(
          "clip-replace",
          "clip-c",
          { fromId: "clip-a", lineage: line, item: item("clip-c") },
          12,
          "b",
        ),
        operation("clip-upsert", "clip-b", { item: item("clip-b") }, 11),
      ],
    ],
    [
      "snippet-collision-delete",
      [
        operation("clip-upsert", "clip-a", { item: a }, 10),
        operation("clip-upsert", "clip-b", { item: item("clip-b") }, 10),
        operation("snippet-set", "clip-a", { snippetTag: "hello" }, 11),
        operation("snippet-set", "clip-b", { snippetTag: "hello" }, 12),
        operation("clip-delete", "clip-b", {}, 13),
      ],
    ],
    [
      "slots-collide-and-pin",
      [
        operation("clip-upsert", "clip-a", { item: a }, 10),
        operation("clip-upsert", "clip-b", { item: item("clip-b") }, 10),
        operation("slot-assign", "1", { slot: 1, itemId: "clip-a" }, 11),
        operation("slot-assign", "2", { slot: 2, itemId: "clip-a" }, 12),
        operation("slot-assign", "3", { slot: 3, itemId: "clip-b" }, 13),
        operation("slot-remove", "3", { slot: 3 }, 14),
      ],
    ],
    [
      "shared-settings-validation",
      [
        operation(
          "shared-setting-set",
          "shared",
          { historyViewDensity: "cards" },
          10,
        ),
        operation("shared-setting-set", "shared", { historyLimit: 3.5 }, 11),
        operation(
          "shared-setting-set",
          "shared",
          { retentionDays: 7, linkPreviews: true },
          12,
        ),
        operation(
          "shared-setting-set",
          "shared",
          { watcherPaused: true, themeName: "nord" },
          13,
        ),
        operation(
          "shared-setting-set",
          "shared",
          { themeName: "phosphor" },
          14,
        ),
      ],
    ],
    [
      "image-ocr-and-snippet",
      [
        operation(
          "clip-upsert",
          "image",
          {
            item: item("image", {
              type: "image",
              content: "data:image/png;base64,AA==",
              ocrText: "old",
            }),
          },
          10,
        ),
        operation("ocr-set", "image", { ocrText: "" }, 12),
        operation("snippet-set", "image", { snippetTag: "never" }, 13),
      ],
    ],
    [
      "utf16-actor-order",
      [
        operation("clip-upsert", "clip-a", { item: a }, 10, "\ue000"),
        operation("pin-set", "clip-a", { isPinned: true }, 10, "😀"),
        operation("language-set", "clip-a", { language: "text" }, 10, "\ud800"),
      ],
    ],
  ];
  const cases = collections.flatMap(([name, operations]) => {
    const permutation = [
      ...operations.filter((_, i) => i % 2),
      ...operations.filter((_, i) => !(i % 2)),
    ];
    return [
      ["forward", operations],
      ["reverse", [...operations].reverse()],
      ["permuted", permutation],
      ["duplicates", operations.flatMap((o) => [o, o])],
    ].map(([order, ops]) => {
      const result = mergeOperations(
        createSyncReplicaState(),
        ops as SyncOperation[],
      );
      return {
        name: `${name}/${order}`,
        operations: ops,
        result,
        slots: materializeQuickSlots(result.state),
        compacted: compactTombstones(result.state, [result.state.vector]),
        lineages: Object.fromEntries(
          Object.keys(result.state.items).map((id) => [
            id,
            effectiveReplacementLineage(result.state.registers, id),
          ]),
        ),
      };
    });
  });
  const clocks: HybridLogicalClock[] = [
    { wallTime: 0, counter: 0, actorId: "a" },
    { wallTime: 0.5, counter: 0, actorId: "a" },
    { wallTime: 10, counter: 1, actorId: "z" },
    { wallTime: 10, counter: 1, actorId: "😀" },
    { wallTime: 10, counter: 1, actorId: "\ue000" },
    { wallTime: 10, counter: 1, actorId: "\ud800" },
  ];
  const hlc = clocks.flatMap((a) =>
    clocks.map((b) => ({ a, b, order: Math.sign(compareClock(a, b)) })),
  );
  const localClocks = [0, 1, 10, 10.5].map((now) => {
    const vector = {
      a: { wallTime: 10, counter: 3 },
      b: { wallTime: 10, counter: 8 },
      c: { wallTime: 9, counter: 100 },
    };
    return {
      vector,
      actorId: "local",
      now,
      clock: nextLocalClock(vector, "local", now),
    };
  });
  const decodes = [
    "AA",
    "AB",
    "AA=",
    "AA==",
    "AA===",
    "A",
    "_w",
    "_x",
    "_w==",
    "a+b",
    "",
    "A=AA",
  ].map((input) => ({
    input,
    output: decodeBase64Url(input) ? [...decodeBase64Url(input)!] : null,
  }));
  const validEnvelope = {
    mode: "aes-256-gcm",
    keyVersion: 1,
    nonce: "AAAAAAAAAAAAAAAA",
    ciphertext: "AAAAAAAAAAAAAAAAAAAAAA",
    aad: {
      profileId: "profile",
      recordType: "clip",
      recordId: "clip-a",
      schemaVersion: 1,
    },
  };
  const envelopes = [
    validEnvelope,
    { mode: "none", body: null },
    { mode: "none" },
    ...[2 ** 32, 2 ** 53, 1e100, 0, -1, 1.5].map((keyVersion) => ({
      ...validEnvelope,
      keyVersion,
    })),
    ...[2 ** 32, 2 ** 53, 0, 1.5].map((schemaVersion) => ({
      ...validEnvelope,
      aad: { ...validEnvelope.aad, schemaVersion },
    })),
    { ...validEnvelope, nonce: "A" },
    { ...validEnvelope, ciphertext: "AA" },
  ].map((input) => ({ input, result: parseSyncEnvelope(input) }));
  const operations = envelopes.map(({ input }) => {
    const value = {
      ...operation("clip-delete", "clip-a", {}, 1),
      encryptedBody: input,
    };
    return { input: value, result: parseSyncOperation(value) };
  });
  const clockParsers = [
    { wallTime: 1.5, counter: 2 ** 53, actorId: "a", extra: "stripped" },
    { wallTime: -1, counter: 0, actorId: "a" },
    { wallTime: 1, counter: 0.5, actorId: "a" },
    { wallTime: 1, counter: 0, actorId: " " },
    null,
  ].map((input) => ({ input, result: parseHybridLogicalClock(input) }));
  await mkdir(path.join(outputRoot, "sync-merge"), { recursive: true });
  await writeFile(
    path.join(outputRoot, "sync-merge/vectors.json"),
    JSON.stringify(
      { cases, hlc, localClocks, decodes, envelopes, operations, clockParsers },
      null,
      2,
    ) + "\n",
  );
}
