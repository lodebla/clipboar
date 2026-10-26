import { h } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ItemCard } from "./ItemCard";
import type { ActionOutcome, TooltipItem } from "../history-panel/actions";
import { hasHistoryThumbnail, type HistoryItemHighlights } from "../../src/shared/history-view";
import type { HistoryViewDensity } from "./density";
import type { HistoryThumbnailLease } from "../../src/shared/history-thumbnail-client";
import { DEFAULT_HISTORY_DATE_DISPLAY, type HistoryDateDisplay } from "../../src/shared/history-date";
import type { LinkPreviewLoader } from "../../src/shared/link-preview";
import type { SurfaceClient } from "../../src/shared/surface-client";
import { CARD_HEIGHT, CARD_GAP, cardGridColumns, cardGridOffsets } from "../../src/shared/history-grid";
import {
  getVisibleIndexRange,
  isIndexVisible,
  rowOffsets,
} from "../../src/shared/visible-range";

/**
 * Row heights per density. Image clips get a taller row so their thumbnail
 * can span the full width (center-cropped) instead of a small square.
 */
const ITEM_HEIGHTS: Record<HistoryViewDensity, { row: number; image: number }> = {
  compact: { row: 40, image: 96 },
  detailed: { row: 108, image: 168 },
  cards: { row: CARD_HEIGHT, image: CARD_HEIGHT },
};
const OVERSCAN_ITEMS = 2;

type ItemActionResult = void | boolean | ActionOutcome | null;
type AsyncItemActionResult = ItemActionResult | Promise<ItemActionResult>;
interface ItemListProps {
  items: TooltipItem[];
  density?: HistoryViewDensity;
  colorCategory?: boolean;
  matchesByItemId?: Record<string, HistoryItemHighlights>;
  dateDisplay?: HistoryDateDisplay;
  searchQuery?: string;
  selectedIndex: number;
  activeDescendant?: string;
  onPaste: (item: TooltipItem) => AsyncItemActionResult;
  onCopy: (item: TooltipItem) => AsyncItemActionResult;
  onTogglePin: (id: string) => void | boolean | Promise<void | boolean>;
  onDelete: (id: string) => void;
  onOpenLink: (item: TooltipItem) => AsyncItemActionResult;
  onPreview?: (item: TooltipItem) => void;
  onAssignQuickSlot: (id: string, control?: HTMLElement) => void;
  selectMode: boolean;
  selectedIds: Set<string>;
  onToggleSelect: (id: string) => void;
  onColumnsChange?: (columns: number) => void;
  onImageDrag?: (id: string) => Promise<void>;
  onPointerHighlight?: (item: TooltipItem | null) => void;
  onPointerLeave?: (relatedTarget: EventTarget | null) => void;
  onResultsFocusChange?: (focused: boolean) => void;
  onLoadThumbnail?: (id: string) => Promise<string>;
  onRequestThumbnail?: (id: string) => HistoryThumbnailLease;
  onLoadContent?: (id: string) => Promise<string>;
  loadLinkPreview?: LinkPreviewLoader;
  getAppIcon?: SurfaceClient["getAppIcon"];
  getFileAvailability?: SurfaceClient["getFileAvailability"];
  onUpdateLanguage?: (id: string, language: string) => void;
  hasMore?: boolean;
  onLoadMore?: () => void;
}

export function ItemList(props: ItemListProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(300);
  const [viewportWidth, setViewportWidth] = useState(0);
  const columns = props.density === "cards" ? cardGridColumns(viewportWidth) : 1;
  const density = props.density || "compact";
  const dateDisplay = props.dateDisplay ?? DEFAULT_HISTORY_DATE_DISPLAY;
  const hasItems = props.items.length > 0;
  const heights = ITEM_HEIGHTS[density];
  const offsets = useMemo(
    () =>
      density === "cards" ? cardGridOffsets(props.items.length, columns) :
      rowOffsets(props.items, (item) =>
        hasHistoryThumbnail(item) ? heights.image : heights.row,
      ),
    [props.items, heights, density, columns],
  );
  // Read by the keyboard-scroll effect, which must run only when the
  // selection moves, not on every live refresh of the rows.
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const updateHeight = () => {
      setViewportHeight(viewport.clientHeight || 300);
      setViewportWidth(viewport.clientWidth);
    };
    updateHeight();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(updateHeight);
    observer?.observe(viewport);
    const frame = requestAnimationFrame(updateHeight);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [hasItems]);
  useEffect(() => { props.onColumnsChange?.(columns); }, [columns, props.onColumnsChange]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || props.selectedIndex < 0) return;
    const row = Math.floor(props.selectedIndex / columns);
    const itemTop = offsetsRef.current[row];
    const itemBottom = offsetsRef.current[row + 1];
    if (itemTop === undefined || itemBottom === undefined) return;
    if (itemTop < viewport.scrollTop) viewport.scrollTop = itemTop;
    else if (itemBottom > viewport.scrollTop + viewport.clientHeight) {
      viewport.scrollTop = itemBottom - viewport.clientHeight;
    }
  }, [props.selectedIndex, heights, columns]);

  const visibleRange = useMemo(
    () => getVisibleIndexRange(offsets, scrollTop, viewportHeight),
    [offsets, scrollTop, viewportHeight],
  );
  const windowed = useMemo(() => {
    const start = Math.max(0, visibleRange.start - OVERSCAN_ITEMS) * columns;
    const end = Math.min(props.items.length, (visibleRange.end + OVERSCAN_ITEMS) * columns);
    return { start, items: props.items.slice(start, end) };
  }, [props.items, visibleRange.start, visibleRange.end, columns]);
  const selectionOrders = useMemo(() => {
    const order = new Map<string, number>();
    let index = 1;
    for (const id of props.selectedIds) order.set(id, index++);
    return order;
  }, [props.selectedIds]);


  return (
    <div
      ref={viewportRef}
      class={`tooltip-item-viewport density-${density}`}
      data-testid="tooltip-item-viewport"
      role="listbox"
      aria-label="Risultati della cronologia degli appunti"
      aria-activedescendant={props.activeDescendant}
      aria-multiselectable={props.selectMode ? true : undefined}
      tabIndex={0}
      onFocus={() => props.onResultsFocusChange?.(true)}
      onBlur={(event) => {
        const next = event.relatedTarget as Node | null;
        if (!next || !event.currentTarget.contains(next))
          props.onResultsFocusChange?.(false);
      }}
      onMouseLeave={(event) => {
        if (props.onPointerLeave) {
          props.onPointerLeave(event.relatedTarget);
        } else {
          props.onPointerHighlight?.(null);
        }
      }}
      onScroll={(event) => {
        const viewport = event.currentTarget;
        setScrollTop(viewport.scrollTop);
        if (
          props.hasMore &&
          viewport.scrollTop + viewport.clientHeight >=
            viewport.scrollHeight - heights.row * 2
        )
          props.onLoadMore?.();
      }}
    >
      {props.items.length === 0 ? (
        <div class="empty-state">Nessun elemento trovato</div>
      ) : (
        <div
        class="tooltip-item-spacer"
        style={{ height: `${offsets[offsets.length - 1]}px` }}
      >
        <div
          class="tooltip-item-window"
          style={{
            transform: `translateY(${offsets[Math.floor(windowed.start / columns)]}px)`,
            ...(density === "cards" ? { display: "grid", gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: `${CARD_GAP}px`, padding: "0 8px", boxSizing: "border-box" } : {}),
          }}
        >
          {windowed.items.map((item, offset) => {
            const index = windowed.start + offset;
            return (
              <ItemCard
                key={item.id}
                item={item}
                density={density}
                colorCategory={props.colorCategory}
                dateDisplay={dateDisplay}
                highlights={props.matchesByItemId?.[item.id]}
                searchQuery={props.searchQuery || ""}
                isInteractionVisible={isIndexVisible(Math.floor(index / columns), visibleRange)}
                isKeyboardSelected={index === props.selectedIndex}
                isMultiSelected={props.selectedIds.has(item.id)}
                selectionOrder={selectionOrders.get(item.id)}
                onImageDrag={props.onImageDrag}
                selectMode={props.selectMode}
                onPaste={props.onPaste}
                onCopy={props.onCopy}
                onTogglePin={props.onTogglePin}
                onDelete={props.onDelete}
                onOpenLink={props.onOpenLink}
                onPreview={props.onPreview}
                onAssignQuickSlot={props.onAssignQuickSlot}
                onPointerHighlight={props.onPointerHighlight}
                loadLinkPreview={props.loadLinkPreview}
                getAppIcon={props.getAppIcon}
                getFileAvailability={props.getFileAvailability}
                onToggleSelect={props.onToggleSelect}
                onLoadThumbnail={props.onLoadThumbnail}
                onRequestThumbnail={props.onRequestThumbnail}
                onLoadContent={props.onLoadContent}
                onUpdateLanguage={props.onUpdateLanguage}
              />
            );
          })}
        </div>
      </div>
        )}
    </div>
  );
}
