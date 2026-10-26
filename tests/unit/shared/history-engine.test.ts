import { describe, expect, it, vi } from 'vitest';
import {
  addHistoryItem,
  deleteHistoryItems,
  replaceHistory,
  restoreHistoryItems,
  setHistoryItemPinned,
  pruneHistory,
  selectRetainedHistory,
  sortHistoryItems,
} from '../../../src/shared/history-engine';
import type { ClipboardItem } from '../../../src/shared/types';

function item(id: string, content = id): ClipboardItem {
  return {
    id,
    timestamp: Number(id.replace(/\D/g, '')) || 1,
    type: 'text',
    content,
    isPinned: false,
    source: 'extension',
  };
}

describe('history engine', () => {
  it('deduplicates equal normalized content while preserving the canonical id', () => {
    vi.spyOn(Date, 'now').mockReturnValue(500);
    const existing = { ...item('existing', 'hello\nworld'), isPinned: true };
    const result = addHistoryItem([existing], {
      id: 'new-id',
      type: 'text',
      content: ' hello\r\nworld ',
      source: 'extension',
    });

    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('existing');
    expect(result[0].timestamp).toBe(500);
    expect(result[0].isPinned).toBe(true);
  });

  it('drops an inherited edit position on recapture', () => {
    const existing = { ...item('edited', 'hello'), positionId: 'original' };
    expect(addHistoryItem([existing], { type: 'text', content: 'hello', timestamp: 6 })[0]?.positionId).toBeUndefined();
  });

  it('updates sourceContext on duplicates only when new item provides it', () => {
    const withContext = {
      ...item('ctx', 'hello'),
      sourceContext: { domain: 'old', pageTitle: 'Old' },
    };
    const withoutContext = item('noctx', 'hello');

    const updated = addHistoryItem([withoutContext], {
      type: 'text',
      content: 'hello',
      sourceContext: { domain: 'new', pageTitle: 'New' },
    });
    expect(updated[0].sourceContext).toEqual({
      domain: 'new',
      pageTitle: 'New',
    });

    const preserved = addHistoryItem([withContext], {
      type: 'text',
      content: 'hello',
    });
    expect(preserved[0].sourceContext).toEqual({
      domain: 'old',
      pageTitle: 'Old',
    });

    const empty = addHistoryItem([withoutContext], {
      type: 'text',
      content: 'hello',
    });
    expect(empty[0].sourceContext).toBeUndefined();
  });

  it('deletes multiple items and returns the removed records', () => {
    const result = deleteHistoryItems([item('1'), item('2'), item('3')], ['1', '3']);
    expect(result.items.map((entry) => entry.id)).toEqual(['2']);
    expect(result.removed.map((entry) => entry.id)).toEqual(['1', '3']);
  });

  it('restores records idempotently', () => {
    const restored = restoreHistoryItems([item('1')], [item('2'), item('1')]);
    expect(restored.map((entry) => entry.id)).toEqual(['2', '1']);
    expect(restoreHistoryItems(restored, [item('2')])).toEqual(restored);
  });

  it('sets or toggles the pin state', () => {
    expect(setHistoryItemPinned([item('1')], '1')[0].isPinned).toBe(true);
    expect(setHistoryItemPinned([item('1')], '1', true)[0].isPinned).toBe(true);
  });

  it('controlled replacement removes duplicate ids and malformed values', () => {
    const result = replaceHistory([item('1'), item('1', 'duplicate'), null, 'invalid']);
    expect(result).toEqual([item('1')]);
  });
  it('sorts pinned first and keeps timestamp ordering stable', () => {
    const entries = [
      { ...item('1'), timestamp: 100 },
      { ...item('2'), timestamp: 100, isPinned: true },
      { ...item('3'), timestamp: 200 },
      { ...item('4'), timestamp: 100, isPinned: true },
    ];

    expect(sortHistoryItems(entries).map((entry) => entry.id)).toEqual(['2', '4', '3', '1']);
  });

  it('applies retention only to unpinned items', () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 10 * day;
    const result = pruneHistory([
      { ...item('pinned-old'), timestamp: now - 9 * day, isPinned: true },
      { ...item('recent'), timestamp: now - day },
      { ...item('old'), timestamp: now - 8 * day },
    ], { historyLimit: 0, retentionDays: 7 }, now);

    expect(result.map((entry) => entry.id)).toEqual(['pinned-old', 'recent']);
  });

  it('counts only unpinned items toward the history limit', () => {
    const result = pruneHistory([
      { ...item('p1'), timestamp: 1, isPinned: true },
      { ...item('p2'), timestamp: 2, isPinned: true },
      { ...item('1'), timestamp: 10 },
      { ...item('2'), timestamp: 20 },
      { ...item('3'), timestamp: 30 },
    ], { historyLimit: 2, retentionDays: 0 }, 100);

    expect(result.map((entry) => entry.id)).toEqual(['p2', 'p1', '3', '2']);
  });

  it('treats historyLimit zero as unlimited', () => {
    const result = pruneHistory(
      [{ ...item('1'), timestamp: 1 }, { ...item('2'), timestamp: 2 }],
      { historyLimit: 0, retentionDays: 0 },
      100,
    );
    expect(result.map((entry) => entry.id)).toEqual(['2', '1']);
  });

  it('selects retained generic catalog values with an injected clock', () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 20 * day;
    const values = [
      { key: 'pinned', timestamp: now - 30 * day, isPinned: true },
      { key: 'newest', timestamp: now - day, isPinned: false },
      { key: 'older', timestamp: now - 2 * day, isPinned: false },
      { key: 'expired', timestamp: now - 8 * day, isPinned: false },
    ];

    expect(
      selectRetainedHistory(
        values,
        { historyLimit: 1, retentionDays: 7 },
        now,
      ).map(({ key }) => key),
    ).toEqual(['pinned', 'newest']);
  });

});
