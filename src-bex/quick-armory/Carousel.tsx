import { h } from "preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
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
  const positionedEntries = useMemo<PositionedEntry[]>(() => {
    if (normalizedIndex < 0) return [];
    return entries
      .map((entry, index) => ({
        entry,
        offset: getCircularOffset(index, normalizedIndex, entries.length, lastMovement),
      }))
      .filter(({ offset }) => Math.abs(offset) <= extraOffset)
      .sort((left, right) => left.offset - right.offset);
  }, [entries, extraOffset, lastMovement, normalizedIndex]);

  const previousOffsets = useRef<Record<string, number>>({});
  const [wrapJumpIds, setWrapJumpIds] = useState<Record<string, true>>({});
  const offsetSignature = positionedEntries
    .map(({ entry, offset }) => `${entry.id}:${offset}`)
    .join("|");

  useLayoutEffect(() => {
    const previous = previousOffsets.current;
    const current: Record<string, number> = {};
    const jumps: Record<string, true> = {};
    for (const { entry, offset } of positionedEntries) {
      current[entry.id] = offset;
      const formerOffset = previous[entry.id];
      if (formerOffset !== undefined && Math.abs(offset - formerOffset) > 1) {
        jumps[entry.id] = true;
      }
    }
    previousOffsets.current = current;
    const jumpIds = Object.keys(jumps);
    if (jumpIds.length === 0) {
      setWrapJumpIds({});
      return;
    }
    setWrapJumpIds(jumps);
    const frame = window.requestAnimationFrame(() => setWrapJumpIds({}));
    return () => window.cancelAnimationFrame(frame);
  }, [offsetSignature]);

  return (
    <section
      className={`quick-armory-carousel quick-armory-carousel--${size}`}
      data-testid="quick-armory-carousel"
    >
      <div className="quick-armory-carousel__track" role="listbox" aria-label="Clip disponibili">
        {positionedEntries.map(({ entry, offset }) => {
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
              wrapJump={wrapJumpIds[entry.id] === true}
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
