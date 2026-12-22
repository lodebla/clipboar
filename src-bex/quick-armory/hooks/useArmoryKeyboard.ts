import { useLayoutEffect, useRef } from "preact/hooks";

export type ArmoryNavigationDirection = "advance" | "retreat";

export interface ArmoryKeyboardOptions {
  entryCount: number;
  selectedIndex: number;
  primaryEntryCount: number;
  slotIndexes: readonly number[];
  laneIndex: number;
  laneCount: number;
  onSelectIndex(index: number): void;
  onSelectPrimaryIndex(index: number): void;
  onChangeLane(index: number): void;
  onConfirm(): void;
  onClose(): void;
  onEmptySlot?(slot: number): void;
  onNavigate?(direction: ArmoryNavigationDirection): void;
}

export function useArmoryKeyboard(options: ArmoryKeyboardOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useLayoutEffect(() => {
    const handleKeydown = (event: KeyboardEvent) => {
      if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      const {
        entryCount,
        selectedIndex,
        primaryEntryCount,
        slotIndexes,
        laneIndex,
        laneCount,
        onSelectIndex,
        onSelectPrimaryIndex,
        onChangeLane,
        onConfirm,
        onClose,
        onEmptySlot,
        onNavigate,
      } = optionsRef.current;

      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        if (entryCount <= 1) return;
        onNavigate?.("advance");
        onSelectIndex((selectedIndex + 1) % entryCount);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        if (entryCount <= 1) return;
        onNavigate?.("retreat");
        onSelectIndex((selectedIndex - 1 + entryCount) % entryCount);
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const nextLane = laneIndex + (event.key === "ArrowDown" ? 1 : -1);
        if (nextLane >= 0 && nextLane < laneCount) onChangeLane(nextLane);
      } else if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) onConfirm();
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      } else if (/^[1-9]$/.test(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        const slot = Number(event.key);
        const slotIndex = slotIndexes[slot];
        if (
          Number.isInteger(slotIndex) &&
          slotIndex >= 0 &&
          slotIndex < primaryEntryCount
        ) {
          onSelectPrimaryIndex(slotIndex);
        } else {
          onEmptySlot?.(slot);
        }
      }
    };

    window.addEventListener("keydown", handleKeydown, true);
    return () => window.removeEventListener("keydown", handleKeydown, true);
  }, []);
}
