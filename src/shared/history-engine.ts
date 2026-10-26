import { normalizeClipboardItems } from './data-contracts';
import type { ClipboardItem, ClipboardType, UserSettings } from './types';

export function addHistoryItem(items: ClipboardItem[], input: Partial<ClipboardItem>): ClipboardItem[] {
  if (typeof input.content !== 'string' || typeof input.type !== 'string') return [...items];

  const next = [...items];
  const normalizedContent = normalizeContent(input.content, input.type);
  const existingIndex = next.findIndex(
    (item) => normalizeContent(item.content, item.type) === normalizedContent && item.type === input.type,
  );

  if (existingIndex !== -1) {
    const existing = next.splice(existingIndex, 1)[0];
    next.unshift({
      ...existing,
      ...input,
      id: existing.id,
      positionId: undefined,
      isPinned: existing.isPinned,
      timestamp: input.timestamp || Date.now(),
      sourceContext: input.sourceContext ?? existing.sourceContext,
      ocrText: input.ocrText ?? existing.ocrText,
      files: input.files ?? existing.files,
      sourceApp: input.sourceApp ?? existing.sourceApp,
      snippetTag: input.snippetTag ?? existing.snippetTag,
    } as ClipboardItem);
  } else {
    next.unshift({
      ...input,
      id: input.id || createHistoryId(),
      timestamp: input.timestamp || Date.now(),
      isPinned: input.isPinned ?? false,
      source: input.source || 'extension',
    } as ClipboardItem);
  }

  return normalizeClipboardItems(next);
}

export function deleteHistoryItems(
  items: ClipboardItem[],
  ids: string[],
): { items: ClipboardItem[]; removed: ClipboardItem[] } {
  const removeIds = new Set(ids);
  return {
    items: items.filter((item) => !removeIds.has(item.id)),
    removed: items.filter((item) => removeIds.has(item.id)),
  };
}

export function restoreHistoryItems(items: ClipboardItem[], restored: ClipboardItem[]): ClipboardItem[] {
  const existingIds = new Set(items.map((item) => item.id));
  const missing = normalizeClipboardItems(restored).filter((item) => !existingIds.has(item.id));
  return [...missing, ...items];
}

export function setHistoryItemPinned(
  items: ClipboardItem[],
  id: string,
  isPinned?: boolean,
): ClipboardItem[] {
  return items.map((item) => (
    item.id === id
      ? { ...item, isPinned: isPinned ?? !item.isPinned }
      : item
  ));
}

export function updateHistoryItemLanguage(
  items: ClipboardItem[],
  id: string,
  language: string,
): ClipboardItem[] {
  return items.map((item) => (
    item.id === id && item.type === 'code' ? { ...item, language } : item
  ));
}

export function replaceHistory(items: unknown): ClipboardItem[] {
  const normalized = normalizeClipboardItems(items);
  const seenIds = new Set<string>();
  return normalized.filter((item) => {
    if (!item.id || seenIds.has(item.id)) return false;
    seenIds.add(item.id);
    return true;
  });
}

export function selectRetainedHistory<
  T extends { timestamp: number; isPinned: boolean },
>(
  values: readonly T[],
  settings: Pick<UserSettings, 'historyLimit' | 'retentionDays'>,
  now = Date.now(),
): T[] {
  const sorted = sortRetainableValues(values);
  const pinned = sorted.filter((value) => value.isPinned);
  let unpinned = sorted.filter((value) => !value.isPinned);

  if (settings.retentionDays > 0) {
    const retentionThreshold = now - settings.retentionDays * 24 * 60 * 60 * 1000;
    unpinned = unpinned.filter((value) => value.timestamp >= retentionThreshold);
  }

  if (settings.historyLimit > 0) {
    unpinned = unpinned.slice(0, settings.historyLimit);
  }

  return [...pinned, ...unpinned];
}

export function pruneHistory(
  items: unknown,
  settings: Pick<UserSettings, 'historyLimit' | 'retentionDays'>,
  now = Date.now(),
): ClipboardItem[] {
  return selectRetainedHistory(replaceHistory(items), settings, now);
}

export function sortHistoryItems(items: ClipboardItem[]): ClipboardItem[] {
  return sortRetainableValues(items);
}

function sortRetainableValues<
  T extends { timestamp: number; isPinned: boolean },
>(values: readonly T[]): T[] {
  return values
    .map((value, index) => ({ value, index }))
    .sort((left, right) => {
      if (left.value.isPinned !== right.value.isPinned) {
        return left.value.isPinned ? -1 : 1;
      }
      const timestampDifference = right.value.timestamp - left.value.timestamp;
      return timestampDifference || left.index - right.index;
    })
    .map(({ value }) => value);
}

export function normalizeContent(value: string, type: ClipboardType): string {
  return type === 'file' ? value : String(value || '').replace(/\r\n/g, '\n').trim();
}

function createHistoryId(): string {
  return Math.random().toString(36).substring(2, 15);
}
