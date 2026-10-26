// @vitest-environment node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileDesktopHistoryRepository } from "../../../src-electron/repository/desktop-history-repository";
import { createFileLayout } from "../../../src-electron/repository/file-layout";
import { CLIP_FIELD_LIMITS } from "../../../src/shared/data-contracts";
import {
  compactTombstones,
  createSyncReplicaState,
  effectiveReplacementLineage,
  isOperationAfter,
  materializeQuickSlots,
  mergeOperations,
  nextLocalClock,
  type ReplacementLineage,
} from "../../../src/shared/sync-merge";
import type { SyncOperation } from "../../../src/shared/sync-contracts";
import type { ClipboardItem } from "../../../src/shared/types";
import { thumbnailGenerator } from "../../fixtures/thumbnail-generator";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function item(id: string, overrides: Partial<ClipboardItem> = {}): ClipboardItem {
  return { id, timestamp: 1, type: "text", content: `content-${id}`, isPinned: false, source: "desktop", ...overrides };
}

function op(id: string, wallTime: number, kind: SyncOperation["kind"], targetId: string, body: unknown, actorId = "actor-a"): SyncOperation {
  return { schemaVersion: 1, operationId: id, actorId, clock: { wallTime, counter: 0, actorId }, kind, targetId, encryptedBody: { mode: "none", body } };
}

function* testPermutations<T>(values: readonly T[]): Generator<T[]> {
  if (values.length > 6) {
    yield [...values];
    yield [...values].reverse();
    for (let start = 1; start <= Math.min(8, values.length); start++) {
      yield [...values.slice(start), ...values.slice(0, start)];
    }
    return;
  }
  if (values.length === 0) { yield []; return; }
  for (let i = 0; i < values.length; i++) {
    const rest = [...values.slice(0, i), ...values.slice(i + 1)];
    for (const permutation of testPermutations(rest)) yield [values[i]!, ...permutation];
  }
}

async function desktop(operations: readonly SyncOperation[][]) {
  const root = await mkdtemp(join(tmpdir(), "sync-merge-"));
  roots.push(root);
  const repository = new FileDesktopHistoryRepository({ root, profileId: "sync-merge-profile", actorId: "desktop", now: () => 1000, thumbnailGenerator });
  await repository.open();
  for (const batch of operations) await repository.applyOperations(batch);
  const snapshot = await repository.getCatalogSnapshot();
  const entries = await Promise.all(snapshot.entries.map(async (entry) => ({
    id: entry.id, content: (await repository.getPayload(entry.id))?.content, isPinned: entry.isPinned, language: entry.language,
    ocrText: entry.ocrText, snippetTag: entry.snippetTag, positionId: entry.positionId,
  })));
  const opened = await repository.open();
  const layout = createFileLayout(root).generation(opened.generation);
  const slots = JSON.parse(await readFile(layout.quickSlots, "utf8")).body;
  const settings = JSON.parse(await readFile(layout.sharedSettings, "utf8")).body;
  return { entries: entries.sort((a, b) => a.id.localeCompare(b.id)), slots, settings, vector: opened.revisionVector };
}

function logical(operations: readonly SyncOperation[]) {
  const state = merged(operations);
  return {
    entries: Object.values(state.items)
      .map(({ id, content, isPinned, language, ocrText, snippetTag, positionId }) => ({ id, content, isPinned, language, ocrText, snippetTag, positionId }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    slots: materializeQuickSlots(state),
    settings: state.sharedSettings,
    vector: state.vector,
  };
}

function merged(operations: readonly SyncOperation[]) {
  return mergeOperations(createSyncReplicaState(), operations).state;
}

const LINEAGE_X: ReplacementLineage = { rootId: "x", generation: null };

function replace(
  id: string,
  wallTime: number,
  fromId: string,
  replacement: ClipboardItem,
  actorId = "actor-a",
  lineage: ReplacementLineage = LINEAGE_X,
): SyncOperation {
  return op(id, wallTime, "clip-replace", replacement.id, { fromId, lineage, item: replacement }, actorId);
}

const metadata = [
  op("initial", 1, "clip-upsert", "clip", { item: item("clip", { content: "first" }) }),
  op("pin", 10, "pin-set", "clip", { isPinned: true }),
  op("language", 11, "language-set", "clip", { language: "javascript" }),
  op("recapture", 20, "clip-upsert", "clip", { item: item("clip", { content: "recaptured", isPinned: false, language: "typescript" }) }),
  op("delete", 30, "clip-delete", "clip", { deleted: true }),
  op("restore", 40, "clip-upsert", "clip", { item: item("clip", { content: "restored", isPinned: false, language: "rust" }) }),
];

const mixed = [
  op("old", 1, "clip-upsert", "a", { item: item("a", { content: "old" }) }),
  op("pin-a", 2, "pin-set", "a", { isPinned: true }),
  op("lang-b", 3, "language-set", "a", { language: "go" }, "actor-b"),
  op("delete-a", 4, "clip-delete", "a", { deleted: true }),
  op("new", 5, "clip-upsert", "a", { item: item("a", { content: "new" }) }),
  op("slot-1", 6, "slot-assign", "1", { slot: 1, itemId: "a" }),
  op("slot-2", 7, "slot-assign", "2", { slot: 2, itemId: "a" }, "actor-b"),
  op("other", 8, "clip-upsert", "b", { item: item("b") }),
  op("contest", 9, "slot-assign", "2", { slot: 2, itemId: "b" }),
  op("settings", 10, "shared-setting-set", "shared-settings", { historyLimit: 100, themeName: "nord" }),
  op("slot-null", 11, "slot-remove", "1", { slot: 1 }),
];

describe("sync merge", () => {
  it("lets the latest per-field HLC win for stale embedded metadata, recapture, delete and restore", async () => {
    for (const order of [metadata, [...metadata].reverse(), [metadata[1]!, metadata[2]!, metadata[4]!, metadata[0]!, metadata[5]!, metadata[3]!]]) {
      const result = logical(order);
      expect(result.entries).toEqual([{ id: "clip", content: "restored", isPinned: false, language: "rust" }]);
      expect(await desktop([order])).toMatchObject(result);
    }
    const stale = metadata.slice(0, 4);
    for (const order of [stale, [...stale].reverse(), [stale[1]!, stale[2]!, stale[0]!, stale[3]!]]) {
      expect(logical(order).entries).toEqual([{ id: "clip", content: "recaptured", isPinned: false, language: "typescript" }]);
      expect(await desktop([order])).toMatchObject(logical(order));
    }
  });

  it("converges for every delivery order", () => {
    const groups = [mixed.slice(0, 6), mixed.slice(5, 11), [...mixed, mixed[0]!, mixed[5]!]];
    for (const group of groups) {
      const expected = logical(group);
      for (const permutation of testPermutations(group)) expect(logical(permutation)).toEqual(expected);
    }
  });

  it("keeps distinct duplicate captures and a survivor's slot through same-ID recapture", async () => {
    const operations = [
      op("capture-a", 1, "clip-upsert", "a", { item: item("a", { content: "same" }) }),
      op("capture-b", 2, "clip-upsert", "b", { item: item("b", { content: "same" }) }),
      op("assign-a", 3, "slot-assign", "1", { slot: 1, itemId: "a" }),
      op("assign-b", 4, "slot-assign", "2", { slot: 2, itemId: "b" }),
      op("recapture-a", 5, "clip-upsert", "a", { item: item("a", { content: "same", isPinned: false }) }),
      op("delete-b", 6, "clip-delete", "b", { deleted: true }),
    ];
    for (const order of [operations, [...operations].reverse()]) {
      const result = logical(order);
      expect(result.slots).toEqual([{ slot: 1, itemId: "a" }]);
      expect(result.entries).toEqual([{ id: "a", content: "same", isPinned: false, language: undefined }]);
      expect(await desktop([order])).toMatchObject(result);
    }
  });

  it("preserves a dedicated metadata write newer than an upsert", async () => {
    const operations = [
      op("upsert", 10, "clip-upsert", "clip", { item: item("clip", { language: "stale" }) }),
      op("new-pin", 20, "pin-set", "clip", { isPinned: true }),
      op("new-language", 21, "language-set", "clip", { language: "current" }),
    ];
    for (const order of [operations, [...operations].reverse()]) {
      expect(logical(order).entries).toEqual([{ id: "clip", content: "content-clip", isPinned: true, language: "current" }]);
      expect(await desktop([order])).toMatchObject(logical(order));
    }
  });

  it("matches fresh desktop replicas across mixed delivery orders", async () => {
    const expected = logical(mixed);
    for (const order of [mixed, [...mixed].reverse(), [...mixed.slice(6), ...mixed.slice(0, 6)]]) {
      expect(await desktop([order.slice(0, 5), order.slice(5)])).toMatchObject(expected);
    }
    expect(expected.slots).toEqual([{ slot: 2, itemId: "b" }]);
  });

  it("keeps pending registers, including pinning from a losing slot assignment", async () => {
    const operations = [
      op("winner", 30, "slot-assign", "1", { slot: 1, itemId: "a" }),
      op("loser", 20, "slot-assign", "1", { slot: 1, itemId: "b" }, "actor-b"),
      op("later-b", 10, "clip-upsert", "b", { item: item("b") }),
    ];
    expect(logical(operations).entries).toEqual([{ id: "b", content: "content-b", isPinned: true, language: undefined }]);
    expect(logical(operations).slots).toEqual([]);
    expect(await desktop([operations])).toMatchObject(logical(operations));
  });

  it("skips an invalid shared-setting operation atomically without blocking valid updates", () => {
    const good = op("good", 1, "shared-setting-set", "shared-settings", { themeName: "nord" });
    const invalid = op("bad", 2, "shared-setting-set", "shared-settings", { themeName: "light", unknownField: 1 });
    const result = mergeOperations(createSyncReplicaState(), [good, invalid]);
    expect(result.state.sharedSettings).toEqual({ themeName: "nord" });
    expect(result.settingsChanged).toEqual(["themeName"]);
  });

  it.each([
    ["armorySize", "large"],
    ["dateFormat", "absolute"],
    ["showAbsoluteDateInDetail", false],
    ["linkPreviews", true],
  ] as const)("syncs the valid %s setting", (field, value) => {
    const operation = op(
      `setting-${field}`,
      10,
      "shared-setting-set",
      "shared-settings",
      { [field]: value },
    );

    expect(mergeOperations(createSyncReplicaState(), [operation]).state.sharedSettings).toEqual({
      [field]: value,
    });
  });

  it.each([
    ["armorySize", "huge"],
    ["dateFormat", "yesterday"],
    ["showAbsoluteDateInDetail", "yes"],
    ["linkPreviews", 1],
  ] as const)("rejects an invalid %s sync value", (field, value) => {
    const operation = op(
      `invalid-setting-${field}`,
      10,
      "shared-setting-set",
      "shared-settings",
      { [field]: value },
    );
    const result = mergeOperations(createSyncReplicaState(), [operation]);

    expect(result.state.sharedSettings).toEqual({});
    expect(result.settingsChanged).toEqual([]);
  });

  it("maps the legacy synchronized density field to Tooltip density", async () => {
    const legacy = op(
      "legacy-density",
      1,
      "shared-setting-set",
      "shared-settings",
      { historyViewDensity: "detailed" },
    );
    const result = mergeOperations(createSyncReplicaState(), [legacy]);

    expect(result.state.sharedSettings).toEqual({ tooltipDensity: "detailed" });
    expect(result.settingsChanged).toEqual(["tooltipDensity"]);
    expect((await desktop([[legacy]])).settings.tooltipDensity).toBe("detailed");
  });

  it("compacts a delete only after every ack passes its actor clock", () => {
    const state = mergeOperations(createSyncReplicaState(), [op("deleted", 10, "clip-delete", "x", { deleted: true })]).state;
    const key = "clip:x:delete";
    expect(compactTombstones(state, []).registers.clocks[key]).toEqual(state.registers.clocks[key]);
    expect(compactTombstones(state, [{ "actor-a": { wallTime: 10, counter: 0 } }, {}]).registers.clocks[key]).toBeDefined();
    expect(compactTombstones(state, [{ "actor-a": { wallTime: 10, counter: 0 } }, { "actor-a": { wallTime: 11, counter: 0 } }]).registers.clocks[key]).toBeUndefined();
    expect(state.registers.clocks[key]).toBeDefined();
  });

  it("does not change state or report changes when replaying the same operations", () => {
    const once = mergeOperations(createSyncReplicaState(), mixed);
    const twice = mergeOperations(once.state, mixed);
    expect(twice).toEqual({ state: once.state, changedItemIds: [], slotsChanged: false, settingsChanged: [] });
    expect(() => mergeOperations(createSyncReplicaState(), [{ ...mixed[0]!, encryptedBody: { mode: "aes-256-gcm", keyVersion: 1, nonce: "", ciphertext: "", aad: { profileId: "p", recordType: "clip", recordId: "a", schemaVersion: 1 } } }])).toThrow(/decrypt|encrypted/i);
  });

  it("advances local clocks and compares vectors by actor wall time and counter", () => {
    const vector = { a: { wallTime: 20, counter: 2 }, b: { wallTime: 20, counter: 5 } };
    expect(nextLocalClock(vector, "a", 19)).toEqual({ wallTime: 20, counter: 6, actorId: "a" });
    expect(nextLocalClock(vector, "a", 21)).toEqual({ wallTime: 21, counter: 0, actorId: "a" });
    expect(isOperationAfter(vector, { wallTime: 20, counter: 3, actorId: "a" })).toBe(true);
    expect(isOperationAfter(vector, { wallTime: 20, counter: 2, actorId: "a" })).toBe(false);
    expect(isOperationAfter(vector, { wallTime: 1, counter: 0, actorId: "missing" })).toBe(true);
    expect(() => nextLocalClock(vector, "a", -1)).toThrow();
  });

  describe("clip replacement", () => {
    const original = item("x", { content: "bozza", timestamp: 100, isPinned: true, snippetTag: "firma" });
    // An edit keeps the original's timestamp and, for equal timestamps, its position.
    const edit = (id: string, content: string): ClipboardItem => ({ ...original, id, content, positionId: "x" });

    it("keeps exactly one winner of concurrent edits for every delivery order, even with late upserts", async () => {
      const operations = [
        op("capture", 1, "clip-upsert", "x", { item: original }, "actor-c"),
        op("slot", 2, "slot-assign", "1", { slot: 1, itemId: "x" }, "actor-c"),
        replace("edit-a", 10, "x", edit("y", "versione a"), "actor-a"),
        replace("edit-b", 10, "x", edit("z", "versione b"), "actor-b"),
        op("late-original", 5, "clip-upsert", "x", { item: original }, "actor-d"),
        op("late-replacement", 3, "clip-upsert", "y", { item: item("y", { content: "versione a" }) }, "actor-d"),
      ];
      for (const permutation of testPermutations(operations)) {
        const state = merged(permutation);
        // Same HLC wall time and counter: the actor id breaks the tie.
        expect(state.items).toEqual({ z: edit("z", "versione b") });
        expect(materializeQuickSlots(state)).toEqual([{ slot: 1, itemId: "z" }]);
      }
      for (const order of [operations, [...operations].reverse()]) {
        expect(await desktop([order])).toMatchObject(logical(order));
      }
    });

    it("follows edits of edits, undo and a later capture for every delivery order", () => {
      const capture = op("capture", 1, "clip-upsert", "x", { item: original });
      const toY = replace("a-1", 10, "x", edit("y", "due"), "actor-a");
      const toZ = replace("b-1", 11, "x", edit("z", "tre"), "actor-b");
      const toW = replace("a-2", 12, "y", edit("w", "quattro"), "actor-a");
      const undo = replace("a-undo", 13, "w", edit("y", "due"), "actor-a");
      const recapture = op("recapture", 20, "clip-upsert", "x", { item: { ...original, timestamp: 200 } }, "actor-c");
      for (const permutation of testPermutations([capture, toY, toZ, toW])) {
        expect(Object.keys(merged(permutation).items)).toEqual(["w"]);
      }
      for (const permutation of testPermutations([capture, toY, toZ, toW, undo])) {
        const state = merged(permutation);
        expect(Object.keys(state.items)).toEqual(["y"]);
        expect(effectiveReplacementLineage(state.registers, "y")).toEqual(LINEAGE_X);
      }
      // A capture newer than every edit of the clip is a new history entry with
      // its own lineage; it takes the snippet tag as the newest holder.
      for (const permutation of testPermutations([capture, toY, toZ, toW, undo, recapture])) {
        const state = merged(permutation);
        expect(Object.keys(state.items).sort()).toEqual(["x", "y"]);
        expect(state.items.x?.snippetTag).toBe("firma");
        expect(state.items.y).not.toHaveProperty("snippetTag");
        expect(effectiveReplacementLineage(state.registers, "x")).toEqual({ rootId: "x", generation: toZ.clock });
      }
    });

    it("restores the original with its metadata and Quick Slot on undo for every delivery order", () => {
      const capture = op("capture", 1, "clip-upsert", "x", { item: original });
      const slot = op("slot", 2, "slot-assign", "3", { slot: 3, itemId: "x" });
      const replaced = replace("edit", 5, "x", edit("y", "bozza finale"));
      const undo = replace("undo", 6, "y", original);
      for (const permutation of testPermutations([capture, slot, replaced])) {
        const state = merged(permutation);
        expect(state.items).toEqual({ y: edit("y", "bozza finale") });
        expect(materializeQuickSlots(state)).toEqual([{ slot: 3, itemId: "y" }]);
      }
      for (const permutation of testPermutations([capture, slot, replaced, undo])) {
        const state = merged(permutation);
        expect(state.items).toEqual({ x: original });
        expect(materializeQuickSlots(state)).toEqual([{ slot: 3, itemId: "x" }]);
      }
    });

    it("keeps an in-place edit in its lineage against a concurrent edit for every delivery order", () => {
      const operations = [
        op("capture", 1, "clip-upsert", "x", { item: original }),
        replace("a-1", 10, "x", edit("y", "due"), "actor-a"),
        replace("b-1", 11, "x", edit("z", "tre"), "actor-b"),
        replace("a-2", 12, "y", edit("y", "due "), "actor-a"),
      ];
      for (const permutation of testPermutations(operations)) {
        const state = merged(permutation);
        expect(state.items).toEqual({ y: edit("y", "due ") });
        expect(effectiveReplacementLineage(state.registers, "y")).toEqual(LINEAGE_X);
      }
    });
  });

  it("keeps OCR text in its own register for every delivery order", async () => {
    const image = (timestamp: number) => item("img", { type: "image", content: "data:image/png;base64,AAAA", timestamp });
    const operations = [
      op("capture", 1, "clip-upsert", "img", { item: image(1) }),
      op("stale-ocr", 2, "ocr-set", "img", { ocrText: "vecchio" }, "actor-b"),
      op("recapture", 3, "clip-upsert", "img", { item: image(3) }, "actor-c"),
      op("pin", 4, "pin-set", "img", { isPinned: true }),
      op("ocr", 5, "ocr-set", "img", { ocrText: "Fattura 42" }, "actor-b"),
    ];
    for (const permutation of testPermutations(operations)) {
      expect(merged(permutation).items).toEqual({ img: { ...image(3), isPinned: true, ocrText: "Fattura 42" } });
    }
    const newerCapture = op("newer-capture", 6, "clip-upsert", "img", { item: image(6) }, "actor-c");
    for (const permutation of testPermutations([...operations, newerCapture])) {
      expect(merged(permutation).items).toEqual({ img: image(6) });
    }
    for (const order of [operations, [...operations].reverse()]) {
      expect(await desktop([order])).toMatchObject(logical(order));
    }
  });

  it("records empty OCR results and shows OCR text only on image clips", () => {
    const state = merged([
      op("image", 1, "clip-upsert", "img", { item: item("img", { type: "image", content: "data:image/png;base64,AAAA" }) }),
      op("text", 2, "clip-upsert", "txt", { item: item("txt") }),
      op("empty", 3, "ocr-set", "img", { ocrText: "" }),
      op("misdirected", 4, "ocr-set", "txt", { ocrText: "testo" }),
    ]);
    expect(state.items.img?.ocrText).toBe("");
    expect(state.items.txt).not.toHaveProperty("ocrText");
  });

  it("keeps snippet tags unique across replicas for every delivery order", () => {
    const tagged = [
      op("a", 1, "clip-upsert", "a", { item: item("a") }),
      op("b", 2, "clip-upsert", "b", { item: item("b") }),
      op("tag-a", 5, "snippet-set", "a", { snippetTag: "firma" }, "actor-a"),
      op("tag-b", 5, "snippet-set", "b", { snippetTag: "firma" }, "actor-b"),
    ];
    const deleteB = op("delete-b", 7, "clip-delete", "b", { deleted: true });
    const captureC = op("c", 8, "clip-upsert", "c", { item: item("c", { snippetTag: "firma" }) }, "actor-c");
    const clearC = op("clear-c", 9, "snippet-set", "c", { snippetTag: null }, "actor-c");
    const holders = (operations: readonly SyncOperation[]) =>
      Object.values(merged(operations).items).filter((entry) => entry.snippetTag === "firma").map((entry) => entry.id);
    for (const permutation of testPermutations(tagged)) expect(holders(permutation)).toEqual(["b"]);
    // The loser keeps its register and regains the tag once the holder is gone.
    for (const permutation of testPermutations([...tagged, deleteB])) expect(holders(permutation)).toEqual(["a"]);
    for (const permutation of testPermutations([...tagged, deleteB, captureC])) expect(holders(permutation)).toEqual(["c"]);
    for (const permutation of testPermutations([...tagged, deleteB, captureC, clearC])) expect(holders(permutation)).toEqual(["a"]);
    // Image and file clips never hold a tag, so a newer tag on an image does not take it.
    const image = op("img", 3, "clip-upsert", "img", { item: item("img", { type: "image", content: "data:image/png;base64,AAAA" }) });
    const tagImage = op("tag-img", 6, "snippet-set", "img", { snippetTag: "firma" }, "actor-c");
    for (const permutation of testPermutations([...tagged, image, tagImage])) expect(holders(permutation)).toEqual(["b"]);
  });

  it("syncs capture-only file and source app fields intact", () => {
    const file = item("f", {
      type: "file",
      content: "C:\\docs\\a.txt",
      files: [{ path: "C:\\docs\\a.txt", name: "a.txt", size: 3, extension: "txt", preview: { kind: "text", text: "abc" } }],
      sourceApp: { name: "Esplora file", executable: "explorer.exe", windowTitle: "Documenti" },
    });
    expect(merged([op("file", 1, "clip-upsert", "f", { item: file })]).items).toEqual({ f: file });
  });

  it.each([
    ["ocr-set", "img", { ocrText: "a".repeat(CLIP_FIELD_LIMITS.ocrText + 1) }],
    ["ocr-set", "img", { ocrText: null }],
    ["snippet-set", "a", { snippetTag: "Firma" }],
    ["snippet-set", "a", { snippetTag: "doppio--trattino" }],
    ["snippet-set", "a", { snippetTag: " firma" }],
    ["snippet-set", "a", {}],
    ["clip-upsert", "a", { item: item("a", { ocrText: "solo immagini" }) }],
    ["clip-replace", "y", { fromId: "x", lineage: LINEAGE_X, item: item("other") }],
    ["clip-replace", "y", { fromId: " ", lineage: LINEAGE_X, item: item("y") }],
    ["clip-replace", "y", { fromId: "x", lineage: { rootId: "x" }, item: item("y") }],
    ["clip-replace", "y", { fromId: "x", lineage: LINEAGE_X, item: item("y", { positionId: "" }) }],
    ["clip-replace", "y", {
      fromId: "x",
      lineage: LINEAGE_X,
      item: item("y", { type: "file", content: "C:\\b.txt", files: [{ path: "C:\\a.txt", name: "a.txt", size: 1, extension: "txt" }] }),
    }],
  ] as const)("rejects an invalid %s body", (kind, targetId, body) => {
    expect(() => mergeOperations(createSyncReplicaState(), [op("invalid", 1, kind, targetId, body)])).toThrow(/Invalid/);
  });
});
