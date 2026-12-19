import { h } from "preact";
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import {
  getCircularIndex,
  getCircularOffset,
  type QuickArmoryEntry,
} from "../../src/shared/quick-armory";
import type { ArmorySize } from "../../src/shared/types";
import type { HistoryDateDisplay } from "../../src/shared/history-date";
import type { LinkPreviewLoader } from "../../src/shared/link-preview";
import { QuickArmoryCard } from "./Card";
import type { ArmoryNavigationDirection } from "./hooks/useArmoryKeyboard";

export interface QuickArmoryCarouselProps {
  entries: readonly QuickArmoryEntry[];
  selectedIndex: number;
  size: ArmorySize;
  lastMovement?: ArmoryNavigationDirection | null;
  dateDisplay: HistoryDateDisplay;
  colorCategory?: boolean;
  getThumbnail?(id: string): Promise<string | null>;
  getLinkPreview?: LinkPreviewLoader;
  getAppIcon?(executable: string): Promise<string | null>;
  getFileAvailability?(id: string): Promise<boolean>;
  onSelect?(entry: QuickArmoryEntry, offset: number): void;
  onConfirm?(entry: QuickArmoryEntry): void;
  interactive?: boolean;
}

interface PositionedEntry {
  entry: QuickArmoryEntry;
  offset: number;
  enterFrom?: number;
}

export function QuickArmoryCarousel({
  entries,
  selectedIndex,
  size,
  lastMovement = null,
  dateDisplay,
  colorCategory = false,
  getThumbnail,
  getLinkPreview,
  getAppIcon,
  getFileAvailability,
  onSelect,
  onConfirm,
  interactive = true,
}: QuickArmoryCarouselProps) {
  const visibleOffset = size === "large" ? 2 : 1;
  const extraOffset = visibleOffset + 1;
  const normalizedIndex = getCircularIndex(selectedIndex, entries.length);
  const direction = lastMovement ?? (entries.length === 2 ? "retreat" : null);
  const previous = useRef({ entries, index: normalizedIndex, direction });
  const { cards, moving } = useMemo(() => {
    const prior = previous.current;
    const travel = prior.entries === entries
      ? -getCircularOffset(prior.index, normalizedIndex, entries.length, direction)
      : 0;
    const cards: PositionedEntry[] = [];
    // Keep DOM order stable. Moving a keyed node also cancels its CSS transition.
    for (let index = 0; index < entries.length; index++) {
      const offset = getCircularOffset(index, normalizedIndex, entries.length, direction);
      if (Math.abs(offset) > extraOffset) continue;
      const card: PositionedEntry = { entry: entries[index], offset };
      if (travel) {
        const from = offset + travel;
        const old = getCircularOffset(index, prior.index, entries.length, prior.direction);
        // A wrap comes from the incoming edge, not across the selected clip.
        // A click two positions away still travels both positions normally.
        if (from !== old || Math.abs(from) > extraOffset) card.enterFrom = from;
      }
      cards.push(card);
    }
    // A reordered catalog opens in place. Only navigation moves the existing cards.
    return { cards, moving: travel !== 0 };
  }, [entries, extraOffset, direction, normalizedIndex]);
  useLayoutEffect(() => {
    previous.current = { entries, index: normalizedIndex, direction };
  }, [entries, normalizedIndex, direction]);

  return (
    <section
      className={`quick-armory-carousel quick-armory-carousel--${size}`}
      data-testid="quick-armory-carousel"
      data-moving={moving ? "true" : undefined}
    >
      <div className="quick-armory-carousel__track" role="listbox" aria-label="Clip disponibili">
        {cards.map(({ entry, offset, enterFrom }) => {
          const distance = Math.abs(offset);
          const opacity = distance === 0 ? 1 : distance > visibleOffset ? 0 : distance === 1 ? 0.68 : 0.38;
          const scale = distance === 0 ? 1 : distance === 1 ? 0.96 : distance === 2 ? 0.92 : 0.88;
          return (
            <QuickArmoryCard
              key={entry.id}
              entry={entry}
              visible={distance <= visibleOffset}
              interactive={interactive}
              offset={offset}
              size={size}
              dateDisplay={dateDisplay}
              colorCategory={colorCategory}
              opacity={opacity}
              scale={scale}
              enterFrom={enterFrom}
              getThumbnail={getThumbnail}
              getLinkPreview={getLinkPreview}
              getAppIcon={getAppIcon}
              getFileAvailability={getFileAvailability}
              onSelect={onSelect}
              onConfirm={onConfirm}
            />
          );
        })}
      </div>
    </section>
  );
}
