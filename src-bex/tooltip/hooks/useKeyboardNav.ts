import { useState, useCallback, useRef, useLayoutEffect } from 'preact/hooks';
import type { TooltipItem } from "../../history-panel/actions";
import type { HistoryCategory } from '../../../src/shared/history-view';
import { cardGridMove } from "../../../src/shared/history-grid";

interface KeyboardNavOptions {
  items: TooltipItem[];
  disabled?: boolean;
  gridColumns?: number;
  onPaste: (item: TooltipItem) => void;
  onCopy: (item: TooltipItem) => void;
  onTogglePin: (id: string) => void;
  onDelete: (id: string) => void;
  onOpenLink: (item: TooltipItem) => void;
  onPreview?: (item: TooltipItem) => void;
  isPreviewOpen?: boolean;
  activeTab: HistoryCategory;
  onTabChange: (tab: HistoryCategory) => void;
  tabOrder: readonly HistoryCategory[];
  isSearchFocused: boolean;
  onFocusResults?: () => void;
  onKeyboardHighlight?: (index: number) => void;
  isModalOpen?: boolean;
  onModalEscape?: () => void;
  isFilterPopoverOpen?: boolean;
  /** Attached Tooltip: ArrowDown transfers the page input to the result list. */
  allowExternalInputNavigation?: boolean;
  onFilterPopoverEscape?: () => void;
  /**
   * Search focus updated synchronously from focus/blur handlers. Key events
   * can arrive before a re-render publishes `isSearchFocused`; when given,
   * this ref is the source of truth so a fast Enter is never misrouted.
   */
  searchFocusedRef?: { readonly current: boolean };
}
const INTERACTIVE_KEY_TARGET_SELECTOR =
  "input, textarea, select, button, summary, a[href], [role='button'], [role='tab'], [role='combobox'], [contenteditable='true']";

function isInteractiveKeyTarget(event: KeyboardEvent): boolean {
  const target = event.composedPath()[0] ?? event.target;
  if (!target || typeof (target as Element).closest !== "function") return false;
  return Boolean((target as Element).closest(INTERACTIVE_KEY_TARGET_SELECTOR));
}

function isCustomSelectMenuTarget(event: KeyboardEvent): boolean {
  const target = event.composedPath()[0] ?? event.target;
  if (!target || typeof (target as Element).closest !== "function") return false;
  return Boolean((target as Element).closest(
    "[data-cb-select-open='true'], [data-cb-select-listbox='true']",
  ));
}



export function useKeyboardNav(options: KeyboardNavOptions) {
  const { items, onPaste, onCopy, onTogglePin, onDelete, onOpenLink, activeTab, onTabChange, isSearchFocused, onFocusResults } = options;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [selectedIndex, setSelectedIndexState] = useState(items.length ? 0 : -1);
  const selectedIndexRef = useRef(selectedIndex);
  const selectedIdRef = useRef<string | undefined>(undefined);

  const setSelectedIndex = useCallback((index: number) => {
    selectedIdRef.current = itemsRef.current[index]?.id;
    selectedIndexRef.current = index;
    setSelectedIndexState(index);
  }, []);

  // Follow an explicit choice across reordering. Until navigation, the first row wins.
  useLayoutEffect(() => {
    const id = selectedIdRef.current;
    if (id !== undefined && items[selectedIndex]?.id !== id) {
      const retained = items.findIndex(item => item.id === id);
      if (retained >= 0) {
        setSelectedIndex(retained);
        return;
      }
      selectedIdRef.current = undefined;
    }
    const bounded = Math.min(Math.max(0, selectedIndex), items.length - 1);
    if (bounded !== selectedIndex) {
      selectedIndexRef.current = bounded;
      setSelectedIndexState(bounded);
    }
  }, [items, selectedIndex, setSelectedIndex]);

  const callbacksRef = useRef({ onPaste, onCopy, onTogglePin, onDelete, onOpenLink, onFocusResults, onKeyboardHighlight: options.onKeyboardHighlight });
  callbacksRef.current = { onPaste, onCopy, onTogglePin, onDelete, onOpenLink, onFocusResults, onKeyboardHighlight: options.onKeyboardHighlight };

  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const tabOrderRef = useRef(options.tabOrder);
  tabOrderRef.current = options.tabOrder;

  const onTabChangeRef = useRef(onTabChange);
  onTabChangeRef.current = onTabChange;

  const isModalOpenRef = useRef(Boolean(options.isModalOpen));
  isModalOpenRef.current = Boolean(options.isModalOpen);

  const onModalEscapeRef = useRef(options.onModalEscape);
  onModalEscapeRef.current = options.onModalEscape;
  const isFilterPopoverOpenRef = useRef(Boolean(options.isFilterPopoverOpen));
  isFilterPopoverOpenRef.current = Boolean(options.isFilterPopoverOpen);
  const onFilterPopoverEscapeRef = useRef(options.onFilterPopoverEscape);
  onFilterPopoverEscapeRef.current = options.onFilterPopoverEscape;
  const allowExternalInputNavigationRef = useRef(Boolean(options.allowExternalInputNavigation));
  allowExternalInputNavigationRef.current = Boolean(options.allowExternalInputNavigation);
  const previewRef = useRef({ open: Boolean(options.isPreviewOpen), onOpen: options.onPreview });
  previewRef.current = { open: Boolean(options.isPreviewOpen), onOpen: options.onPreview };
  const gridColumnsRef = useRef(options.gridColumns);
  gridColumnsRef.current = options.gridColumns;


  const handleKeydown = useCallback((e: KeyboardEvent) => {
    if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (previewRef.current.open) return;
    if (isCustomSelectMenuTarget(e)) return;
    if (isModalOpenRef.current) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onModalEscapeRef.current?.();
      }
      return;
    }
    if (e.key === "Escape" && isFilterPopoverOpenRef.current) {
      e.preventDefault();
      e.stopPropagation();
      onFilterPopoverEscapeRef.current?.();
      return;
    }


    const searchFocused = options.searchFocusedRef
      ? options.searchFocusedRef.current
      : isSearchFocused;
    if (searchFocused && e.key !== 'Escape') {
      if (e.key === 'ArrowDown' && itemsRef.current.length > 0) {
        setSelectedIndex(0);
        callbacksRef.current.onKeyboardHighlight?.(0);
        callbacksRef.current.onFocusResults?.();
        e.preventDefault();
      }
      e.stopPropagation();
      return;
    }
    if (isInteractiveKeyTarget(e)) {
      const target = e.composedPath()[0] as Element | undefined;
      const attachedInput = allowExternalInputNavigationRef.current &&
        target?.closest?.("input, textarea, [contenteditable='true']") &&
        !target.closest(".history-panel");
      if (!attachedInput || e.key !== "ArrowDown" || itemsRef.current.length === 0) return;
      setSelectedIndex(0);
      callbacksRef.current.onKeyboardHighlight?.(0);
      callbacksRef.current.onFocusResults?.();
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.repeat && ["Enter", " ", "Delete", "d", "p", "m", "o"].includes(e.key)) {
      e.preventDefault();
      return;
    }


    const currentIdx = selectedIndexRef.current;
    const currentItems = itemsRef.current;
    const cb = callbacksRef.current;
    const currentItem = currentIdx >= 0 ? currentItems[currentIdx] : undefined;
    const currentTab = activeTabRef.current;
    const changeTab = onTabChangeRef.current;

    const tabs = tabOrderRef.current;
    const tabIndex = Math.max(0, tabs.indexOf(currentTab));

    const changeRelativeTab = (direction: -1 | 1) => {
      if (tabs.length === 0) return;
      const nextIndex = (tabIndex + direction + tabs.length) % tabs.length;
      changeTab(tabs[nextIndex]);
    };
    if (gridColumnsRef.current && /^Arrow(Up|Down|Left|Right)$/.test(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      const next = cardGridMove(currentIdx, e.key, currentItems.length, gridColumnsRef.current);
      setSelectedIndex(next);
      if (next !== currentIdx) cb.onKeyboardHighlight?.(next);
      return;
    }

    switch (e.key) {
      case 'ArrowDown': {
        e.preventDefault();
        e.stopPropagation();
        if (currentItems.length === 0) return;
        const next = currentIdx < 0 ? 0 : Math.min(currentIdx + 1, currentItems.length - 1);
        setSelectedIndex(next);
        if (next !== currentIdx) cb.onKeyboardHighlight?.(next);
        break;
      }
      case 'ArrowUp': {
        e.preventDefault();
        e.stopPropagation();
        if (currentItems.length === 0) return;
        const next = currentIdx < 0 ? 0 : Math.max(currentIdx - 1, 0);
        setSelectedIndex(next);
        if (next !== currentIdx) cb.onKeyboardHighlight?.(next);
        break;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        e.stopPropagation();
        changeRelativeTab(-1);
        break;
      }
      case 'ArrowRight': {
        e.preventDefault();
        e.stopPropagation();
        changeRelativeTab(1);
        break;
      }
      case 'Tab': {
        if ((e.composedPath()[0] as Element)?.matches?.(".tooltip-item-viewport")) return;
        e.preventDefault();
        e.stopPropagation();
        changeRelativeTab(e.shiftKey ? -1 : 1);
        break;
      }
      case ' ':
        if (currentItem && previewRef.current.onOpen) {
          e.preventDefault();
          e.stopPropagation();
          previewRef.current.onOpen(currentItem);
        }
        break;
      case 'Enter': {
        e.preventDefault();
        e.stopPropagation();
        if (currentItems.length === 0) return;
        if (!currentItem) {
          const first = currentItems[0];
          setSelectedIndex(0);
          cb.onPaste(first);
          return;
        }
        cb.onPaste(currentItem);
        break;
      }
      case 'Escape':
        break;
      case 'p':
        e.preventDefault();
        e.stopPropagation();
        if (currentItem) cb.onTogglePin(currentItem.id);
        break;
      case 'Delete':
      case 'd':
        e.preventDefault();
        e.stopPropagation();
        if (currentItem) cb.onDelete(currentItem.id);
        break;
      case 'm':
        e.preventDefault();
        e.stopPropagation();
        if (currentItem) cb.onCopy(currentItem);
        break;
      case 'o':
        e.preventDefault();
        e.stopPropagation();
        if (currentItem && currentItem.type === 'link') cb.onOpenLink(currentItem);
        break;
      default:
        if (!e.altKey && !e.metaKey && !e.ctrlKey) {
          e.stopPropagation();
        }
        break;
    }
  }, [isSearchFocused]);

  useLayoutEffect(() => {
    if (options.disabled) return;
    window.addEventListener('keydown', handleKeydown, true);
    return () => window.removeEventListener('keydown', handleKeydown, true);
  }, [handleKeydown, options.disabled]);

  return { selectedIndex, setSelectedIndex, handleKeydown };
}
