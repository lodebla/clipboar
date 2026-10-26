import type { ClipboardType, FileEntry, SourceApp } from "./types";
import type {
  HistoryCatalogEntry,
  HistoryCatalogSnapshot,
} from "./history-repository";
import {
  isQuickSlotItemId,
  isQuickSlotNumber,
  type QuickSlot,
  type QuickSlotNumber,
} from "./quick-slots";
import { detectColor } from "./color-detector";

export type ArmoryMode = "chronological" | "assigned" | "mixed";

export interface QuickArmoryEntry {
  id: string;
  timestamp: number;
  type: ClipboardType;
  preview: string;
  isPinned: boolean;
  customCategory?: string;
  /** Code clips: detected or user-chosen language. */
  language?: string;
  /** Domain of the page the clip was copied from, when known. */
  sourceDomain?: string;
  files?: FileEntry[];
  sourceApp?: SourceApp;
  /** Image clips and image-file previews: changes when the thumbnail is replaced. */
  mediaRevision?: number;
  slot?: QuickSlotNumber;
}

export interface QuickSlotView {
  slot: QuickSlotNumber;
  item: QuickArmoryEntry;
}

/**
 * A secondary ring of the Armory, reached vertically: the newest clips of one
 * category (built-in type or custom rule category).
 */
export interface QuickArmoryLane {
  /** `link`, `image`, `code`, `text`, or `custom:<category name>`. */
  key: string;
  label: string;
  entries: QuickArmoryEntry[];
}

export interface QuickArmorySession {
  mode: ArmoryMode;
  /** The primary ring, shaped by the Armory mode. */
  entries: QuickArmoryEntry[];
  /** Non-empty category rings below the primary one, in display order. */
  lanes: QuickArmoryLane[];
  slots: QuickSlotView[];
  selectedId: string | null;
}

/** Built-in category lanes, top to bottom. */
export const QUICK_ARMORY_TYPE_LANES: ReadonlyArray<{
  type: ClipboardType;
  label: string;
}> = [
  { type: "link", label: "Link" },
  { type: "image", label: "Immagini" },
  { type: "code", label: "Codice" },
  { type: "text", label: "Testo" },
  { type: "file", label: "File" },
];

/** Label of the primary ring for each Armory mode. */
export const QUICK_ARMORY_MODE_LABELS: Readonly<Record<ArmoryMode, string>> = {
  chronological: "Recenti",
  assigned: "Slot",
  mixed: "Slot e recenti",
};

export interface BuildQuickArmorySessionInput {
  snapshot: HistoryCatalogSnapshot;
  slots: readonly QuickSlot[];
  mode: ArmoryMode;
  historyLimit: number;
  colorCategory?: boolean;
}

const ARMORY_MODES: readonly ArmoryMode[] = [
  "chronological",
  "assigned",
  "mixed",
];

export function isArmoryMode(value: unknown): value is ArmoryMode {
  return (
    typeof value === "string" &&
    ARMORY_MODES.includes(value as ArmoryMode)
  );
}

export function buildQuickArmorySession({
  snapshot,
  slots,
  mode,
  historyLimit,
  colorCategory = false,
}: BuildQuickArmorySessionInput): QuickArmorySession {
  const normalizedMode = isArmoryMode(mode) ? mode : "chronological";
  const catalogEntries = sortNewestFirst(snapshot.entries);
  const slotViews = resolveQuickSlots(catalogEntries, slots);
  const slotByItemId = new Map(
    slotViews.map(({ slot, item }) => [item.id, slot]),
  );
  const chronologicalEntries = catalogEntries.map((entry) =>
    toQuickArmoryEntry(entry, slotByItemId.get(entry.id)),
  );
  const limit = normalizeHistoryLimit(historyLimit);
  const limitedNonSlotIds = new Set(
    chronologicalEntries
      .filter(({ id }) => !slotByItemId.has(id))
      .slice(0, limit)
      .map(({ id }) => id),
  );
  const chronologicalEntriesWithSlots = chronologicalEntries.filter(
    ({ id }) => slotByItemId.has(id) || limitedNonSlotIds.has(id),
  );

  const entries =
    normalizedMode === "assigned"
      ? slotViews.map(({ item }) => item)
      : normalizedMode === "mixed"
        ? [
            ...[...slotViews]
              .sort((left, right) => right.slot - left.slot)
              .map(({ item }) => item),
            ...chronologicalEntries
              .filter(({ id }) => !slotByItemId.has(id))
              .slice(0, limit),
          ]
        : chronologicalEntriesWithSlots;

  const latestId = catalogEntries[0]?.id;
  const selectedId =
    entries.find(({ id }) => id === latestId)?.id ?? slotViews[0]?.item.id ?? null;

  return {
    mode: normalizedMode,
    entries,
    lanes: buildCategoryLanes(catalogEntries, chronologicalEntries, limit, colorCategory),
    slots: slotViews,
    selectedId,
  };
}

/**
 * Category rings follow the Tooltip tabs: an exclusive rule category takes
 * its clips out of the type lanes, and a custom category also lists the
 * clips a non-exclusive rule tagged. Each lane holds its newest `limit` clips.
 */
function buildCategoryLanes(
  catalogEntries: readonly HistoryCatalogEntry[],
  armoryEntries: readonly QuickArmoryEntry[],
  limit: number,
  colorCategory: boolean,
): QuickArmoryLane[] {
  const typeLanes = QUICK_ARMORY_TYPE_LANES.map(({ type, label }) => ({
    key: type as string,
    label,
    entries: [] as QuickArmoryEntry[],
  }));
  const colorLane: QuickArmoryLane | null = colorCategory ? { key: "color", label: "Colori", entries: [] } : null;
  if (colorLane) typeLanes.push(colorLane);
  const customLanes = new Map<string, QuickArmoryLane>();
  catalogEntries.forEach((catalogEntry, index) => {
    const entry = armoryEntries[index];
    const exclusive = catalogEntry.exclusiveCategory;
    if (!exclusive) {
      const lane = typeLanes.find(({ key }) => key === catalogEntry.type);
      if (lane && lane.entries.length < limit) lane.entries.push(entry);
      if (colorLane && catalogEntry.type === "text" && detectColor(catalogEntry.preview) && colorLane.entries.length < limit) colorLane.entries.push(entry);
    }
    const custom = exclusive || catalogEntry.customCategory;
    if (!custom) return;
    let lane = customLanes.get(custom);
    if (!lane) {
      lane = { key: `custom:${custom}`, label: custom, entries: [] };
      customLanes.set(custom, lane);
    }
    if (lane.entries.length < limit) lane.entries.push(entry);
  });
  return [...typeLanes, ...customLanes.values()].filter(
    ({ entries }) => entries.length > 0,
  );
}

export function getCircularTriplet(
  entries: readonly QuickArmoryEntry[],
  selectedIndex: number,
): QuickArmoryEntry[] {
  if (entries.length === 0) return [];

  const currentIndex = getCircularIndex(selectedIndex, entries.length);
  return [
    entries[getCircularIndex(currentIndex - 1, entries.length)],
    entries[currentIndex],
    entries[getCircularIndex(currentIndex + 1, entries.length)],
  ];
}

export function getSlotIndex(
  entries: readonly QuickArmoryEntry[],
  slot: QuickSlotNumber,
): number {
  return entries.findIndex((entry) => entry.slot === slot);
}

function resolveQuickSlots(
  catalogEntries: readonly HistoryCatalogEntry[],
  slots: readonly QuickSlot[],
): QuickSlotView[] {
  const catalogById = new Map(
    catalogEntries.map((entry) => [entry.id, entry] as const),
  );
  const usedSlots = new Set<QuickSlotNumber>();
  const usedItemIds = new Set<string>();
  const normalizedSlots: QuickSlot[] = [];

  for (const slot of [...slots].sort((left, right) => left.slot - right.slot)) {
    if (
      !isQuickSlotNumber(slot.slot) ||
      !isQuickSlotItemId(slot.itemId) ||
      usedSlots.has(slot.slot) ||
      usedItemIds.has(slot.itemId) ||
      !catalogById.has(slot.itemId)
    ) {
      continue;
    }

    usedSlots.add(slot.slot);
    usedItemIds.add(slot.itemId);
    normalizedSlots.push(slot);
  }

  return normalizedSlots.map(({ slot, itemId }) => ({
    slot,
    item: toQuickArmoryEntry(catalogById.get(itemId)!, slot),
  }));
}

function sortNewestFirst(
  entries: readonly HistoryCatalogEntry[],
): HistoryCatalogEntry[] {
  const seenIds = new Set<string>();

  return [...entries]
    .sort((left, right) => right.timestamp - left.timestamp)
    .filter(({ id }) => {
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });
}

function toQuickArmoryEntry(
  entry: HistoryCatalogEntry,
  slot?: QuickSlotNumber,
): QuickArmoryEntry {
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    type: entry.type,
    preview: entry.preview,
    isPinned: entry.isPinned,
    ...(entry.customCategory ? { customCategory: entry.customCategory } : {}),
    ...(entry.type === "code" && entry.language ? { language: entry.language } : {}),
    ...(entry.sourceContext?.domain ? { sourceDomain: entry.sourceContext.domain } : {}),
    ...(entry.type === "file" && entry.files ? { files: entry.files } : {}),
    ...(entry.sourceApp ? { sourceApp: { ...entry.sourceApp } } : {}),
    ...((entry.type === "image" || entry.type === "file") && Number.isFinite(entry.mediaRevision) ? { mediaRevision: entry.mediaRevision } : {}),
    ...(slot === undefined ? {} : { slot }),
  };
}

function normalizeHistoryLimit(value: number): number {
  if (!Number.isFinite(value)) return 20;
  return Math.min(20, Math.max(1, Math.trunc(value)));
}

export function getCircularIndex(index: number, length: number): number {
  if (!Number.isFinite(length) || length <= 0) return -1;
  const normalizedIndex = Number.isFinite(index) ? Math.trunc(index) : 0;
  return ((normalizedIndex % length) + length) % length;
}

/**
 * Signed shortest distance from the selected item. Positive offsets follow
 * increasing ring order; an even-ring tie follows the side opposite the last
 * movement so the previously selected card exits in the direction pushed.
 */
export function getCircularOffset(
  index: number,
  selectedIndex: number,
  length: number,
  lastMovement: "advance" | "retreat" | null,
): number {
  if (!Number.isFinite(length) || length <= 0) return 0;
  const distance = getCircularIndex(index - selectedIndex, length);
  const oppositeDistance = distance - length;
  if (distance * 2 < length) return distance;
  if (distance * 2 > length) return oppositeDistance;
  if (lastMovement === "retreat") return distance;
  return oppositeDistance;
}

/** Index of the session-selected entry, else the first entry, else -1. */
export function getSessionDefaultIndex(session: QuickArmorySession): number {
  const sessionDefault = session.entries.findIndex(
    ({ id }) => id === session.selectedId,
  );
  return sessionDefault >= 0
    ? sessionDefault
    : session.entries.length > 0
      ? 0
      : -1;
}

/**
 * Selection after a live refresh: keep the same clip if it survived, else the
 * same position, else the session default.
 */
export function resolveRefreshedSelection(
  session: QuickArmorySession,
  previousId: string | undefined,
  previousIndex: number,
): number {
  if (previousId) {
    const retainedIndex = session.entries.findIndex(
      ({ id }) => id === previousId,
    );
    if (retainedIndex >= 0) return retainedIndex;
  }

  if (previousIndex >= 0 && previousIndex < session.entries.length)
    return previousIndex;

  return getSessionDefaultIndex(session);
}
