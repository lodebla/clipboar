import {
  createDefaultUserSettings,
  hasValidClipFeatureFields,
  isClipboardType,
  isOcrText,
  normalizeSnippetTag,
} from "./data-contracts";
import {
  mergeSharedSettings,
  normalizeSharedSettingsSyncPatch,
  splitUserSettings,
} from "./desktop-settings";
import { isQuickSlotItemId, isQuickSlotNumber } from "./quick-slots";
import { compareHybridLogicalClock, parseHybridLogicalClock } from "./sync-contracts";
import { isRecord } from "./type-guards";

import type { SharedSettings } from "./desktop-settings";
import type { QuickSlot } from "./quick-slots";
import type { HybridLogicalClock, RevisionVector, SyncOperation, SyncOperationKind } from "./sync-contracts";
import type { ClipboardItem } from "./types";

export interface SyncRegisters {
  clocks: Record<string, HybridLogicalClock>;
  values: Record<string, unknown>;
}
export interface SyncReplicaState {
  items: Record<string, ClipboardItem>;
  registers: SyncRegisters;
  sharedSettings: Partial<SharedSettings>;
  vector: RevisionVector;
}

/**
 * Identity shared by a clip and every edit of it. A clip captured as itself
 * starts the lineage `{ rootId: id, generation }`, where `generation` is the
 * newest replacement of that id before the capture (`null` when never
 * replaced), so concurrent edits of the same capture share one lineage and
 * a capture after an edit starts a fresh one. Edits of an edit keep the
 * lineage they were created in.
 */
export interface ReplacementLineage {
  rootId: string;
  generation: HybridLogicalClock | null;
}

/**
 * `clip-replace` body: `item` (id = operation target) replaces `fromId` within
 * `lineage`. `fromId === item.id` is an in-place edit (same content id) that
 * keeps the clip in its lineage; a capture or recapture is a `clip-upsert`.
 */
export interface ClipReplaceBody {
  fromId: string;
  lineage: ReplacementLineage;
  item: ClipboardItem;
}

type ClipMetadataField = "pin" | "language" | "ocr" | "snippet";

function own<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function put<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, { value, enumerable: true, configurable: true, writable: true });
}

function remove<T>(record: Record<string, T>, key: string): void {
  if (Object.prototype.hasOwnProperty.call(record, key)) delete record[key];
}

function equal(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => equal(value, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) =>
    Object.prototype.hasOwnProperty.call(right, key) && equal(own(left, key), own(right, key)));
}

function newer(incoming: HybridLogicalClock, current: HybridLogicalClock | undefined): boolean {
  return !current || compareHybridLogicalClock(incoming, current) > 0;
}

function writeRegister(registers: SyncRegisters, key: string, clock: HybridLogicalClock, value: unknown): boolean {
  if (!newer(clock, own(registers.clocks, key))) return false;
  put(registers.clocks, key, { ...clock });
  put(registers.values, key, structuredClone(value));
  return true;
}

/** Snippet tags expand into text, so only text-like clips can hold one. */
const SNIPPET_CAPABLE: Readonly<Record<ClipboardItem["type"], boolean>> = {
  text: true,
  code: true,
  link: true,
  image: false,
  file: false,
};

/**
 * Per-clip metadata with its own HLC register (`clip:<id>:<field>`), so a
 * dedicated write never touches content, timestamp or order. An upsert or
 * replacement seeds every register it is newer than and adopts the newer ones.
 */
const CLIP_METADATA: Readonly<Record<ClipMetadataField, {
  read(item: ClipboardItem): unknown;
  apply(item: ClipboardItem, value: unknown): void;
}>> = {
  pin: {
    read: (item) => item.isPinned,
    apply: (item, value) => { item.isPinned = value === true; },
  },
  language: {
    read: (item) => item.language ?? null,
    apply: (item, value) => { item.language = typeof value === "string" ? value : undefined; },
  },
  ocr: {
    read: (item) => item.ocrText ?? null,
    apply: (item, value) => {
      if (item.type === "image" && typeof value === "string") item.ocrText = value;
      else delete item.ocrText;
    },
  },
  snippet: {
    read: (item) => item.snippetTag ?? null,
    apply: (item, value) => {
      if (SNIPPET_CAPABLE[item.type] && typeof value === "string") item.snippetTag = value;
      else delete item.snippetTag;
    },
  },
};
const CLIP_METADATA_ENTRIES = Object.entries(CLIP_METADATA);

const METADATA_OPERATIONS: Readonly<Partial<Record<SyncOperationKind, {
  field: ClipMetadataField;
  parse(body: Record<string, unknown> | null): { value: unknown } | null;
}>>> = {
  "pin-set": {
    field: "pin",
    parse: (body) => {
      const isPinned = body && own(body, "isPinned");
      return typeof isPinned === "boolean" ? { value: isPinned } : null;
    },
  },
  "language-set": {
    field: "language",
    parse: (body) => {
      const language = body && own(body, "language");
      return typeof language === "string" ? { value: language } : null;
    },
  },
  "ocr-set": {
    field: "ocr",
    parse: (body) => {
      const parsed = parseOcrSetBody(body);
      return parsed && { value: parsed.ocrText };
    },
  },
  "snippet-set": {
    field: "snippet",
    parse: (body) => {
      const parsed = parseSnippetSetBody(body);
      return parsed && { value: parsed.snippetTag };
    },
  },
};

/** Strict sync clip: base fields plus the shared OCR/files/source-app/snippet guards. */
export function parseSyncClipItem(value: unknown): ClipboardItem | null {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id.trim() ||
    typeof value.timestamp !== "number" || !Number.isFinite(value.timestamp) || value.timestamp < 0 ||
    !isClipboardType(value.type) ||
    typeof value.content !== "string" || typeof value.isPinned !== "boolean" ||
    (value.source !== "desktop" && value.source !== "extension") ||
    (value.language !== undefined && typeof value.language !== "string") ||
    !hasValidClipFeatureFields(value)) return null;
  return structuredClone(value) as unknown as ClipboardItem;
}

/** `ocr-set` body; `""` records that OCR ran and found no text. */
export function parseOcrSetBody(body: unknown): { ocrText: string } | null {
  const ocrText = isRecord(body) ? own(body, "ocrText") : undefined;
  return isOcrText(ocrText) ? { ocrText } : null;
}

/** `snippet-set` body: `null` clears, a tag must already be in its stored lowercase form. */
export function parseSnippetSetBody(body: unknown): { snippetTag: string | null } | null {
  const snippetTag = isRecord(body) ? own(body, "snippetTag") : undefined;
  if (snippetTag === null) return { snippetTag: null };
  return typeof snippetTag === "string" && normalizeSnippetTag(snippetTag) === snippetTag ? { snippetTag } : null;
}

export function parseReplacementLineage(value: unknown): ReplacementLineage | null {
  if (!isRecord(value)) return null;
  const rootId = own(value, "rootId");
  const generation = own(value, "generation");
  if (typeof rootId !== "string" || !rootId.trim()) return null;
  if (generation === null) return { rootId, generation: null };
  const clock = parseHybridLogicalClock(generation);
  return clock ? { rootId, generation: clock } : null;
}

export function parseClipReplaceBody(body: unknown, targetId: string): ClipReplaceBody | null {
  if (!isRecord(body)) return null;
  const fromId = own(body, "fromId");
  const lineage = parseReplacementLineage(own(body, "lineage"));
  const item = parseSyncClipItem(own(body, "item"));
  if (typeof fromId !== "string" || !fromId.trim() || !lineage || !item || item.id !== targetId) return null;
  return { fromId, lineage, item };
}

/** Register holding the lineage head (the id of its newest replacement). */
export function replacementLineageKey(lineage: ReplacementLineage): string {
  const { rootId, generation } = lineage;
  return `lineage:${JSON.stringify([rootId, generation && [generation.wallTime, generation.counter, generation.actorId]])}`;
}

function isLineageKey(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("lineage:") && value.length > "lineage:".length;
}

/**
 * Validates a persisted replacement register value: `true`/`false` for a
 * replacement register key, `null` for any other key.
 */
export function isReplacementRegister(key: string, value: unknown): boolean | null {
  if (key.startsWith("lineage:")) return typeof value === "string" && value.trim().length > 0;
  if (!key.startsWith("clip:")) return null;
  if (key.endsWith(":origin")) return value === null || parseReplacementLineage(value) !== null;
  if (key.endsWith(":replaced")) return isLineageKey(value);
  if (key.endsWith(":lineages")) {
    return Array.isArray(value) && value.length > 0 && value.every((entry, index) =>
      isLineageKey(entry) && (index === 0 || (value[index - 1] as string) < entry));
  }
  return null;
}

/**
 * Lineage a new `clip-replace` from `id` must carry, or `null` when `id` has
 * no synced content (the caller then emits a plain `clip-upsert`).
 */
export function effectiveReplacementLineage(registers: SyncRegisters, id: string): ReplacementLineage | null {
  if (!own(registers.clocks, `clip:${id}:content`)) return null;
  const origin = parseReplacementLineage(own(registers.values, `clip:${id}:origin`));
  if (origin) return origin;
  const replaced = own(registers.clocks, `clip:${id}:replaced`);
  return { rootId: id, generation: replaced ? { ...replaced } : null };
}

/** Records how the content just applied for `id` was produced: `null` for a capture. */
export function writeContentOrigin(
  registers: SyncRegisters,
  id: string,
  clock: HybridLogicalClock,
  lineage: ReplacementLineage | null,
): void {
  writeRegister(registers, `clip:${id}:origin`, clock, lineage);
}

/**
 * The order-independent registers of a `clip-replace`: last-writer-wins
 * lineage head and `fromId` replacement (none for an in-place edit), plus the
 * grow-only set of lineages the new item was ever produced in. Content is
 * applied separately, exactly like `clip-upsert`, with `writeContentOrigin`.
 */
export function writeClipReplaceRegisters(registers: SyncRegisters, body: ClipReplaceBody, clock: HybridLogicalClock): void {
  const lineageKey = replacementLineageKey(body.lineage);
  writeRegister(registers, lineageKey, clock, body.item.id);
  if (body.fromId !== body.item.id) writeRegister(registers, `clip:${body.fromId}:replaced`, clock, lineageKey);
  const setKey = `clip:${body.item.id}:lineages`;
  const known = own(registers.values, setKey);
  const lineages = Array.isArray(known) ? known.filter(isLineageKey) : [];
  if (!lineages.includes(lineageKey)) put(registers.values, setKey, [...lineages, lineageKey].sort());
  if (newer(clock, own(registers.clocks, setKey))) put(registers.clocks, setKey, { ...clock });
}

/**
 * Whether the current content of `id` lost to a replacement. A clip replaced
 * after its content, or an edit that is not its lineage head, is gone; a
 * captured clip is also gone when a lineage it was produced in has another
 * head newer than the capture (a late upsert cannot revive a losing edit).
 * Every input only moves toward "superseded" unless an operation carrying the
 * item itself arrives, so the result never needs content that was dropped.
 */
export function isSupersededByReplacement(registers: SyncRegisters, id: string): boolean {
  const content = own(registers.clocks, `clip:${id}:content`);
  if (!content) return false;
  const replaced = own(registers.clocks, `clip:${id}:replaced`);
  if (replaced && compareHybridLogicalClock(replaced, content) > 0) return true;
  const origin = parseReplacementLineage(own(registers.values, `clip:${id}:origin`));
  if (origin) {
    const head = own(registers.values, replacementLineageKey(origin));
    return head !== undefined && head !== id;
  }
  const lineages = own(registers.values, `clip:${id}:lineages`);
  return Array.isArray(lineages) && lineages.some((key) => {
    if (!isLineageKey(key)) return false;
    const clock = own(registers.clocks, key);
    return own(registers.values, key) !== id && clock !== undefined && compareHybridLogicalClock(clock, content) > 0;
  });
}

/**
 * First live clip that replaced `id`, following edits of edits; `null` when
 * the chain ends without a live clip. Quick Slots of a replaced clip follow it.
 */
export function replacementSuccessor(
  registers: SyncRegisters,
  id: string,
  isLive: (id: string) => boolean,
): string | null {
  const visited = new Set<string>([id]);
  let current = id;
  for (;;) {
    const replaced = own(registers.values, `clip:${current}:replaced`);
    const origin = parseReplacementLineage(own(registers.values, `clip:${current}:origin`));
    const key = isLineageKey(replaced) ? replaced : origin ? replacementLineageKey(origin) : null;
    const head = key === null ? undefined : own(registers.values, key);
    if (typeof head !== "string" || visited.has(head)) return null;
    if (isLive(head)) return head;
    visited.add(head);
    current = head;
  }
}

/**
 * Unique snippet tags among live text-like clips: the newest snippet register
 * keeps a tag (HLC, then smaller id), other holders show none. Registers stay,
 * so a holder regains its tag when the winner is deleted or replaced away.
 */
export function materializeSnippetTags(
  registers: SyncRegisters,
  liveItems: Iterable<Pick<ClipboardItem, "id" | "type">>,
): Map<string, string> {
  const holders = new Map<string, { id: string; clock: HybridLogicalClock }>();
  for (const { id, type } of liveItems) {
    const key = `clip:${id}:snippet`;
    const tag = own(registers.values, key);
    const clock = own(registers.clocks, key);
    if (!SNIPPET_CAPABLE[type] || typeof tag !== "string" || !clock) continue;
    const holder = holders.get(tag);
    const order = holder ? compareHybridLogicalClock(clock, holder.clock) : 1;
    if (order > 0 || (order === 0 && holder && id < holder.id)) holders.set(tag, { id, clock });
  }
  return new Map([...holders].map(([tag, { id }]) => [id, tag]));
}

function applyContent(
  state: SyncReplicaState,
  item: ClipboardItem,
  clock: HybridLogicalClock,
  origin: ReplacementLineage | null,
): void {
  const { registers } = state;
  const { id } = item;
  if (!newer(clock, own(registers.clocks, `clip:${id}:content`)) ||
      !newer(clock, own(registers.clocks, `clip:${id}:delete`))) return;
  for (const [field, metadata] of CLIP_METADATA_ENTRIES) {
    const key = `clip:${id}:${field}`;
    if (!writeRegister(registers, key, clock, metadata.read(item))) metadata.apply(item, own(registers.values, key));
  }
  put(registers.clocks, `clip:${id}:content`, { ...clock });
  writeContentOrigin(registers, id, clock, origin);
  if (isSupersededByReplacement(registers, id)) remove(state.items, id);
  else put(state.items, id, item);
}

export function createSyncReplicaState(): SyncReplicaState {
  return { items: {}, registers: { clocks: {}, values: {} }, sharedSettings: {}, vector: {} };
}

export function isOperationAfter(vector: RevisionVector, clock: HybridLogicalClock): boolean {
  const known = own(vector, clock.actorId);
  return !known || clock.wallTime > known.wallTime ||
    (clock.wallTime === known.wallTime && clock.counter > known.counter);
}

export function nextLocalClock(vector: RevisionVector, actorId: string, now: number): HybridLogicalClock {
  if (!Number.isFinite(now) || now < 0) throw new Error("Repository clock must be finite and non-negative");
  const observed = Object.values(vector);
  const maxWall = observed.reduce((max, clock) => Math.max(max, clock.wallTime), -1);
  const wallTime = Math.max(now, maxWall);
  const counter = wallTime > maxWall ? 0 : observed.reduce((max, clock) =>
    clock.wallTime === wallTime ? Math.max(max, clock.counter) : max, -1) + 1;
  if (!Number.isSafeInteger(counter)) throw new Error("Repository clock counter is exhausted");
  return { wallTime, counter, actorId };
}

export function materializeQuickSlots(state: SyncReplicaState): QuickSlot[] {
  const isLive = (id: string) => own(state.items, id) !== undefined;
  const candidates: Array<QuickSlot & { clock: HybridLogicalClock }> = [];
  for (let slot = 1; slot <= 9; slot++) {
    const key = `slot:${slot}`;
    const assigned = own(state.registers.values, key);
    const clock = own(state.registers.clocks, key);
    if (typeof assigned !== "string" || !clock) continue;
    const itemId = isLive(assigned) ? assigned : replacementSuccessor(state.registers, assigned, isLive);
    if (itemId !== null) candidates.push({ slot: slot as QuickSlot["slot"], itemId, clock });
  }
  candidates.sort((a, b) => compareHybridLogicalClock(b.clock, a.clock) || a.slot - b.slot);
  const used = new Set<string>();
  const slots: QuickSlot[] = [];
  for (const { slot, itemId } of candidates) {
    if (used.has(itemId)) continue;
    used.add(itemId);
    slots.push({ slot, itemId });
  }
  return slots.sort((a, b) => a.slot - b.slot);
}

/** Plain bodies only: decryption belongs to the caller. A newer upsert or
 * replacement resets embedded pin/language/OCR/snippet registers unless a
 * dedicated write has a newer HLC. Replacements resolve per lineage (see
 * `isSupersededByReplacement`), never as an independent delete + upsert, and
 * snippet tags stay unique among live clips (`materializeSnippetTags`).
 * Desktop rejects an entire invalid shared-setting operation (and its commit);
 * this pure reducer skips that entire operation, retaining deterministic state.
 */
export function mergeOperations(state: SyncReplicaState, operations: readonly SyncOperation[]): {
  state: SyncReplicaState;
  changedItemIds: string[];
  slotsChanged: boolean;
  settingsChanged: string[];
} {
  const next: SyncReplicaState = structuredClone(state);
  const beforeSlots = materializeQuickSlots(state);
  for (const operation of operations) {
    if (operation.encryptedBody.mode !== "none") throw new Error("Decrypt encrypted sync operation before merging");
    const body = isRecord(operation.encryptedBody.body) ? operation.encryptedBody.body : null;
    const { clock, targetId } = operation;
    const registers = next.registers;
    const metadataOperation = METADATA_OPERATIONS[operation.kind];
    if (metadataOperation) {
      const parsed = metadataOperation.parse(body);
      if (!parsed) throw new Error(`Invalid ${operation.kind} body`);
      if (writeRegister(registers, `clip:${targetId}:${metadataOperation.field}`, clock, parsed.value)) {
        const item = own(next.items, targetId);
        if (item) CLIP_METADATA[metadataOperation.field].apply(item, parsed.value);
      }
    } else if (operation.kind === "shared-setting-set") {
      const settingsBody = normalizeSharedSettingsSyncPatch(body);
      const fields = settingsBody && Object.entries(settingsBody);
      const base = { ...splitUserSettings(createDefaultUserSettings()).shared, ...next.sharedSettings };
      const valid = fields && fields.length > 0 && fields.every(([field, value]) => {
        if (!Object.prototype.hasOwnProperty.call(base, field)) return false;
        const merged = mergeSharedSettings(base, { [field]: value });
        return equal(own(merged as unknown as Record<string, unknown>, field), value);
      });
      if (!fields || !valid) continue;
      for (const [field, value] of fields) {
        if (writeRegister(registers, `setting:${field}`, clock, value)) {
          Object.assign(next.sharedSettings, { [field]: structuredClone(value) });
        }
      }
    } else if (operation.kind === "clip-upsert") {
      const item = parseSyncClipItem(body && own(body, "item"));
      if (!item || item.id !== targetId) throw new Error("Invalid clip-upsert body");
      applyContent(next, item, clock, null);
    } else if (operation.kind === "clip-replace") {
      const replacement = parseClipReplaceBody(body, targetId);
      if (!replacement) throw new Error("Invalid clip-replace body");
      writeClipReplaceRegisters(registers, replacement, clock);
      applyContent(next, replacement.item, clock, replacement.lineage);
      for (const id of Object.keys(next.items)) {
        if (isSupersededByReplacement(registers, id)) remove(next.items, id);
      }
    } else if (operation.kind === "clip-delete") {
      if (newer(clock, own(registers.clocks, `clip:${targetId}:content`)) &&
          newer(clock, own(registers.clocks, `clip:${targetId}:delete`))) {
        remove(next.items, targetId);
        put(registers.clocks, `clip:${targetId}:delete`, { ...clock });
      }
    } else if (operation.kind === "slot-assign" || operation.kind === "slot-remove") {
      const slot = body && own(body, "slot");
      const itemId = body && own(body, "itemId");
      if (!isQuickSlotNumber(slot) || String(slot) !== targetId ||
          (operation.kind === "slot-assign" && !isQuickSlotItemId(itemId))) {
        throw new Error(`Invalid ${operation.kind} body`);
      }
      writeRegister(registers, `slot:${slot}`, clock, operation.kind === "slot-assign" ? itemId : null);
      if (operation.kind === "slot-assign" && typeof itemId === "string" &&
          writeRegister(registers, `clip:${itemId}:pin`, clock, true)) {
        const item = own(next.items, itemId);
        if (item) CLIP_METADATA.pin.apply(item, true);
      }
    }
    if (isOperationAfter(next.vector, clock)) put(next.vector, clock.actorId, { wallTime: clock.wallTime, counter: clock.counter });
  }
  const snippetTags = materializeSnippetTags(next.registers, Object.values(next.items));
  for (const [id, item] of Object.entries(next.items)) CLIP_METADATA.snippet.apply(item, snippetTags.get(id));
  const changedItemIds = [...new Set([...Object.keys(state.items), ...Object.keys(next.items)])]
    .filter((id) => !equal(own(state.items, id), own(next.items, id))).sort();
  const settingsChanged = [...new Set([...Object.keys(state.sharedSettings), ...Object.keys(next.sharedSettings)])]
    .filter((field) => !equal(own(state.sharedSettings as Record<string, unknown>, field), own(next.sharedSettings as Record<string, unknown>, field))).sort();
  return { state: next, changedItemIds, settingsChanged, slotsChanged: !equal(beforeSlots, materializeQuickSlots(next)) };
}

export function compactTombstones(state: SyncReplicaState, acks: RevisionVector[]): SyncReplicaState {
  const next: SyncReplicaState = structuredClone(state);
  if (!acks.length) return next;
  for (const [key, clock] of Object.entries(next.registers.clocks)) {
    if (!key.startsWith("clip:") || !key.endsWith(":delete")) continue;
    if (acks.every((ack) => !isOperationAfter(ack, clock))) {
      remove(next.registers.clocks, key);
      remove(next.registers.values, key);
    }
  }
  return next;
}
