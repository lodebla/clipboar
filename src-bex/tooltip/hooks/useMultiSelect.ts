import { useState, useCallback, useLayoutEffect } from 'preact/hooks';
import type { TooltipItem } from '../../history-panel/actions';

interface MultiSelectOptions {
  items: TooltipItem[];
  onDelete: (ids: string[]) => Promise<boolean>;
  onCopy: (items: TooltipItem[]) => void;
  onPaste?: (items: TooltipItem[]) => void;
}
export interface MultiSelectState {
  isSelectMode: boolean;
  selectedIds: Set<string>;
  toggleSelectMode: () => void;
  toggleItem: (id: string) => void;
  selectAll: () => void;
  deleteSelected: () => Promise<void>;
  copySelected: () => void;
  pasteSelected: () => void;
}

export function useMultiSelect(options: MultiSelectOptions): MultiSelectState {
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(() => new Set<string>());

  useLayoutEffect(() => {
    setSelectedIds(previous => {
      if (previous.size === 0) return previous;
      const visible = new Set(options.items.map(item => item.id));
      let retained = previous;
      for (const id of previous) {
        if (visible.has(id)) continue;
        if (retained === previous) retained = new Set(previous);
        retained.delete(id);
      }
      return retained;
    });
  }, [options.items]);

  const toggleSelectMode = useCallback(() => {
    setIsSelectMode(prev => !prev);
    setSelectedIds(new Set());
  }, []);

  const toggleItem = useCallback((id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const selectAll = useCallback(() => {
    setSelectedIds(new Set(options.items.map(i => i.id)));
  }, [options.items]);

  const deleteSelected = useCallback(async () => {
    const ids = Array.from(selectedIds);
    if (await options.onDelete(ids)) {
      setSelectedIds(new Set());
      setIsSelectMode(false);
    }
  }, [selectedIds, options.onDelete]);

  const copySelected = useCallback(() => {
    const byId = new Map(options.items.map(item => [item.id, item]));
    const items = Array.from(selectedIds).flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
    options.onCopy(items);
  }, [selectedIds, options.items, options.onCopy]);
  const pasteSelected = useCallback(() => {
    const byId = new Map(options.items.map(item => [item.id, item]));
    options.onPaste?.(Array.from(selectedIds).flatMap(id => byId.has(id) ? [byId.get(id)!] : []));
  }, [selectedIds, options.items, options.onPaste]);

  return {
    isSelectMode,
    selectedIds,
    toggleSelectMode,
    toggleItem,
    selectAll,
    deleteSelected,
    copySelected,
    pasteSelected,
  };
}
