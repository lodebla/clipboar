import { describe, expect, it } from 'vitest';
import {
  buildQuickArmorySession,
  getCircularOffset,
  getCircularTriplet,
  getSlotIndex,
} from '../../../src/shared/quick-armory';
import { isQuickSlotNumber, type QuickSlot } from '../../../src/shared/quick-slots';
import type {
  HistoryCatalogEntry,
  HistoryCatalogSnapshot,
} from '../../../src/shared/history-repository';

function entry(
  id: string,
  timestamp: number,
  overrides: Partial<HistoryCatalogEntry> = {},
): HistoryCatalogEntry {
  return {
    id,
    timestamp,
    type: 'text',
    preview: `${id} preview`,
    isPinned: false,
    source: 'extension',
    hasPayload: true,
    thumbnailState: 'missing',
    ...overrides,
  };
}

function catalog(entries: HistoryCatalogEntry[]): HistoryCatalogSnapshot {
  return {
    schemaVersion: 2,
    revision: 1,
    mediaRevision: 0,
    entries,
  };
}

describe('Quick Armory contracts', () => {
  it("adds a non-exclusive Color lane only when enabled", () => {
    const input = { snapshot: catalog([entry("color", 1, { preview: "#abcd" })]), slots: [], mode: "chronological" as const, historyLimit: 20 };
    expect(buildQuickArmorySession(input).lanes.map(({ key }) => key)).toEqual(["text"]);
    const lanes = buildQuickArmorySession({ ...input, colorCategory: true }).lanes;
    expect(lanes.map(({ key }) => key)).toEqual(["text", "color"]);
    expect(lanes[1].label).toBe("Colori");
    expect(lanes[0].entries).toEqual(lanes[1].entries);
  });
  const latest = entry('latest', 50);
  const penultimate = entry('penultimate', 40);
  const oldest = entry('oldest', 30);
  const slotOne = entry('slot-one', 20, { isPinned: true });
  const slotNine = entry('slot-nine', 10);

  it('uses only quick-slot numbers from 1 through 9', () => {
    expect(isQuickSlotNumber(1)).toBe(true);
    expect(isQuickSlotNumber(9)).toBe(true);
    expect(isQuickSlotNumber(0)).toBe(false);
    expect(isQuickSlotNumber(10)).toBe(false);
    expect(isQuickSlotNumber(1.5)).toBe(false);
  });

  it('orders chronological entries newest first and selects the latest item', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([oldest, latest, penultimate]),
      slots: [],
      mode: 'chronological',
      historyLimit: 2,
    });

    expect(session.mode).toBe('chronological');
    expect(session.entries.map(({ id }) => id)).toEqual(['latest', 'penultimate']);
    expect(session.selectedId).toBe('latest');
    expect(session.slots).toEqual([]);
  });

  it('keeps an old populated slot reachable outside the chronological non-slot limit', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([slotOne, latest, penultimate]),
      slots: [{ slot: 1, itemId: 'slot-one' }],
      mode: 'chronological',
      historyLimit: 1,
    });

    expect(session.entries.map(({ id, slot }) => ({ id, slot }))).toEqual([
      { id: 'latest', slot: undefined },
      { id: 'slot-one', slot: 1 },
    ]);
    expect(getSlotIndex(session.entries, 1)).toBe(1);
  });

  it('orders assigned entries by slot number and resolves direct slot indexes', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([slotNine, oldest, slotOne]),
      slots: [
        { slot: 9, itemId: 'slot-nine' },
        { slot: 1, itemId: 'slot-one' },
      ],
      mode: 'assigned',
      historyLimit: 20,
    });

    expect(session.entries.map(({ id, slot }) => ({ id, slot }))).toEqual([
      { id: 'slot-one', slot: 1 },
      { id: 'slot-nine', slot: 9 },
    ]);
    expect(session.selectedId).toBe('slot-one');
    expect(getSlotIndex(session.entries, 1)).toBe(0);
    expect(getSlotIndex(session.entries, 9)).toBe(1);
    expect(getSlotIndex(session.entries, 2)).toBe(-1);
  });

  it('builds the mixed rightward ring with the lowest slot left of latest', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([latest, penultimate, oldest, slotOne, slotNine]),
      slots: [
        { slot: 1, itemId: 'slot-one' },
        { slot: 9, itemId: 'slot-nine' },
      ],
      mode: 'mixed',
      historyLimit: 20,
    });

    expect(session.entries.map(({ id }) => id)).toEqual([
      'slot-nine',
      'slot-one',
      'latest',
      'penultimate',
      'oldest',
    ]);
    expect(session.selectedId).toBe('latest');
    expect(getCircularTriplet(session.entries, 2).map(({ id }) => id)).toEqual([
      'slot-one',
      'latest',
      'penultimate',
    ]);
  });

  it('keeps an assigned latest item once while preserving it as the selection', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([latest, penultimate, slotOne]),
      slots: [
        { slot: 1, itemId: 'slot-one' },
        { slot: 9, itemId: 'latest' },
      ],
      mode: 'mixed',
      historyLimit: 1,
    });

    expect(session.entries.map(({ id }) => id)).toEqual([
      'latest',
      'slot-one',
      'penultimate',
    ]);
    expect(session.entries.filter(({ id }) => id === 'latest')).toHaveLength(1);
    expect(session.selectedId).toBe('latest');
  });

  it('keeps all populated slots reachable while limiting only the mixed chronological segment', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([latest, penultimate, oldest, slotOne, slotNine]),
      slots: [
        { slot: 1, itemId: 'slot-one' },
        { slot: 9, itemId: 'slot-nine' },
      ],
      mode: 'mixed',
      historyLimit: 1,
    });

    expect(session.entries.map(({ id }) => id)).toEqual([
      'slot-nine',
      'slot-one',
      'latest',
    ]);
  });

  it('uses safe catalog summaries to resolve occupied slots', () => {
    const secretEntry = {
      ...entry('secret', 1, { preview: 'safe preview' }),
      content: 'ORIGINAL_SECRET',
    } as HistoryCatalogEntry;
    const slots: QuickSlot[] = [{ slot: 3, itemId: 'secret' }];

    const session = buildQuickArmorySession({
      snapshot: catalog([secretEntry]),
      slots,
      mode: 'assigned',
      historyLimit: 20,
    });

    expect(session.slots).toEqual([
      {
        slot: 3,
        item: {
          id: 'secret',
          timestamp: 1,
          type: 'text',
          preview: 'safe preview',
          isPinned: false,
          slot: 3,
        },
      },
    ]);
    expect(Object.keys(session.slots[0].item).sort()).toEqual([
      'id',
      'isPinned',
      'preview',
      'slot',
      'timestamp',
      'type',
    ]);
    expect(JSON.stringify(session)).not.toContain('ORIGINAL_SECRET');
  });

  it('repeats one logical entry for the circular three-card view', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([latest]),
      slots: [],
      mode: 'chronological',
      historyLimit: 20,
    });

    expect(getCircularTriplet(session.entries, 0).map(({ id }) => id)).toEqual([
      'latest',
      'latest',
      'latest',
    ]);
  });
  it('builds type lanes in order, then custom lanes, omitting empty categories', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([
        entry('text', 10, { type: 'text' }),
        entry('other', 9, { type: 'text', customCategory: 'Other' }),
        entry('code', 8, { type: 'code' }),
        entry('image', 7, { type: 'image' }),
        entry('link', 6, { type: 'link' }),
        entry('design', 5, { type: 'image', customCategory: 'Design' }),
      ]),
      slots: [],
      mode: 'chronological',
      historyLimit: 20,
    });

    expect(session.lanes.map(({ key }) => key)).toEqual([
      'link',
      'image',
      'code',
      'text',
      'custom:Other',
      'custom:Design',
    ]);
    expect(session.lanes.map(({ entries }) => entries.map(({ id }) => id))).toEqual([
      ['link'],
      ['image', 'design'],
      ['code'],
      ['text', 'other'],
      ['other'],
      ['design'],
    ]);
  });

  it('keeps exclusive category clips out of built-in type lanes', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([
        entry('exclusive-image', 3, {
          type: 'image',
          exclusiveCategory: 'Screenshots',
        }),
        entry('regular-image', 2, { type: 'image' }),
        entry('tagged-link', 1, { type: 'link', customCategory: 'Reading' }),
      ]),
      slots: [],
      mode: 'chronological',
      historyLimit: 20,
    });

    expect(session.lanes.find(({ key }) => key === 'image')?.entries.map(({ id }) => id))
      .toEqual(['regular-image']);
    expect(session.lanes.find(({ key }) => key === 'custom:Screenshots')?.entries.map(({ id }) => id))
      .toEqual(['exclusive-image']);
    expect(session.lanes.find(({ key }) => key === 'custom:Reading')?.entries.map(({ id }) => id))
      .toEqual(['tagged-link']);
  });

  it('applies the history limit independently to each lane', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([
        entry('new-text', 6, { type: 'text', customCategory: 'Notes' }),
        entry('new-image', 5, { type: 'image' }),
        entry('middle-text', 4, { type: 'text', customCategory: 'Notes' }),
        entry('middle-image', 3, { type: 'image' }),
        entry('old-text', 2, { type: 'text', customCategory: 'Notes' }),
        entry('old-image', 1, { type: 'image' }),
      ]),
      slots: [],
      mode: 'chronological',
      historyLimit: 2,
    });

    expect(session.lanes.find(({ key }) => key === 'text')?.entries.map(({ id }) => id))
      .toEqual(['new-text', 'middle-text']);
    expect(session.lanes.find(({ key }) => key === 'image')?.entries.map(({ id }) => id))
      .toEqual(['new-image', 'middle-image']);
    expect(session.lanes.find(({ key }) => key === 'custom:Notes')?.entries.map(({ id }) => id))
      .toEqual(['new-text', 'middle-text']);
  });

  it('computes shortest circular offsets and resolves even-ring ties opposite movement', () => {
    expect(getCircularOffset(4, 0, 5, 'advance')).toBe(-1);
    expect(getCircularOffset(1, 0, 5, 'advance')).toBe(1);
    expect(getCircularOffset(2, 0, 4, 'advance')).toBe(-2);
    expect(getCircularOffset(2, 0, 4, 'retreat')).toBe(2);
    expect(getCircularOffset(2, 0, 4, null)).toBe(-2);
    expect(getCircularOffset(0, 0, 0, null)).toBe(0);
  });

  it('returns no selectable entry for an empty session', () => {
    const session = buildQuickArmorySession({
      snapshot: catalog([]),
      slots: [],
      mode: 'mixed',
      historyLimit: 20,
    });

    expect(session.entries).toEqual([]);
    expect(session.lanes).toEqual([]);
    expect(session.selectedId).toBeNull();
    expect(session.slots).toEqual([]);
    expect(getCircularTriplet(session.entries, 0)).toEqual([]);
  });

});
