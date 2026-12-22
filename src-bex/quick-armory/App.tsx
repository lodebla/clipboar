import { h } from "preact";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { QUICK_SLOT_NUMBERS } from "../../src/shared/quick-slots";
import { motionDurationMs } from "../../src/themes";
import {
  getCircularIndex,
  getSlotIndex,
  QUICK_ARMORY_MODE_LABELS,
  type QuickArmoryEntry,
  type QuickArmoryLane,
  type QuickArmorySession,
} from "../../src/shared/quick-armory";
import type { HistoryDateDisplay } from "../../src/shared/history-date";
import type { LinkPreviewLoader } from "../../src/shared/link-preview";
import type { ArmorySize } from "../../src/shared/types";
import { QuickArmoryCarousel } from "./Carousel";
import {
  type ArmoryNavigationDirection,
  useArmoryKeyboard,
} from "./hooks/useArmoryKeyboard";

const FEEDBACK_DURATION_MS = 1_500;
const WHEEL_THRESHOLD = 40;
const WHEEL_IDLE_MS = 180;
const PRIMARY_LANE_KEY = "__primary__";
/** Vertical travel of a lane change; short, so it reads as direction, not as a page scroll. */
const LANE_SLIDE_PX = 24;
const LANE_SLIDE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

type LaneDirection = "up" | "down";

interface LaneView {
  key: string;
  label: string;
  entries: readonly QuickArmoryEntry[];
}

interface LaneSnapshot extends LaneView {
  selectedIndex: number;
  lastMovement: ArmoryNavigationDirection | null;
}

interface LaneTransition {
  outgoing: LaneSnapshot;
  direction: LaneDirection;
}

interface WheelState {
  x: number;
  y: number;
  locked: boolean;
  timer?: number;
}

export interface ArmoryFeedback {
  message: string;
  kind: "error" | "info";
}

export interface QuickArmoryAppProps {
  session: QuickArmorySession;
  selectedIndex: number;
  onSelectIndex(index: number): void;
  /** Resolves the selected summary only after explicit confirmation. */
  onConfirm(entry: QuickArmoryEntry): Promise<ArmoryFeedback | void>;
  onClose(): void;
  size: ArmorySize;
  dateDisplay: HistoryDateDisplay;
  colorCategory?: boolean;
  suggestedIds?: readonly string[];
  confirmActionLabel?: "Incolla" | "Copia";
  getThumbnail?(id: string): Promise<string | null>;
  getLinkPreview?: LinkPreviewLoader;
  getAppIcon?(executable: string): Promise<string | null>;
  getFileAvailability?(id: string): Promise<boolean>;
}

export function QuickArmoryApp({
  session,
  selectedIndex,
  onSelectIndex,
  onConfirm,
  onClose,
  size,
  dateDisplay,
  colorCategory = false,
  suggestedIds,
  confirmActionLabel = "Incolla",
  getThumbnail,
  getLinkPreview,
  getAppIcon,
  getFileAvailability,
}: QuickArmoryAppProps) {
  const [feedback, setFeedback] = useState<ArmoryFeedback | null>(null);
  const [activeLaneKey, setActiveLaneKey] = useState(PRIMARY_LANE_KEY);
  const [laneSelections, setLaneSelections] = useState<Record<string, string>>({});
  const [laneTransition, setLaneTransition] = useState<LaneTransition | null>(null);
  const feedbackTimer = useRef<number | undefined>(undefined);
  const outgoingRow = useRef<HTMLDivElement>(null);
  const activeRow = useRef<HTMLDivElement>(null);
  const laneNav = useRef<HTMLElement>(null);
  const confirmationInFlight = useRef(false);
  const wheel = useRef<WheelState>({ x: 0, y: 0, locked: false });
  const lastMovementByLane = useRef<Record<string, ArmoryNavigationDirection | null>>({});

  const lanes = useMemo<LaneView[]>(() => [
    {
      key: PRIMARY_LANE_KEY,
      label: QUICK_ARMORY_MODE_LABELS[session.mode],
      entries: session.entries,
    },
    ...session.lanes.map((lane: QuickArmoryLane) => ({
      key: lane.key,
      label: lane.label,
      entries: lane.entries,
    })),
  ], [session.entries, session.lanes, session.mode]);
  const primarySelectedIndex = getCircularIndex(selectedIndex, session.entries.length);
  const requestedLaneIndex = lanes.findIndex(({ key }) => key === activeLaneKey);
  const activeLaneIndex = requestedLaneIndex >= 0 ? requestedLaneIndex : 0;
  const activeLane = lanes[activeLaneIndex];
  const activeSelectedIndex = activeLaneIndex === 0
    ? primarySelectedIndex
    : Math.max(0, activeLane.entries.findIndex(({ id }) => id === laneSelections[activeLane.key]));
  const activeEntry = activeLane.entries[activeSelectedIndex];
  const slotIndexes = useMemo(() => {
    const indexes = Array.from({ length: 10 }, () => -1);
    for (const slot of QUICK_SLOT_NUMBERS) {
      indexes[slot] = getSlotIndex(session.entries, slot);
    }
    return indexes;
  }, [session.entries]);

  const showFeedback = useCallback((message: string, kind: ArmoryFeedback["kind"] = "info") => {
    if (feedbackTimer.current !== undefined) window.clearTimeout(feedbackTimer.current);
    setFeedback({ message, kind });
    feedbackTimer.current = window.setTimeout(() => {
      feedbackTimer.current = undefined;
      setFeedback(null);
    }, FEEDBACK_DURATION_MS);
  }, []);

  useEffect(() => {
    if (activeLaneKey !== lanes[activeLaneIndex]?.key) {
      setActiveLaneKey(lanes[activeLaneIndex]?.key ?? PRIMARY_LANE_KEY);
    }
  }, [activeLaneIndex, activeLaneKey, lanes]);

  useEffect(() => {
    if (primarySelectedIndex !== selectedIndex) onSelectIndex(primarySelectedIndex);
  }, [onSelectIndex, primarySelectedIndex, selectedIndex]);

  useEffect(() => () => {
    if (feedbackTimer.current !== undefined) window.clearTimeout(feedbackTimer.current);
    if (wheel.current.timer !== undefined) window.clearTimeout(wheel.current.timer);
  }, []);

  // Keep the outgoing row and its loaded images mounted until the slide finishes.
  useLayoutEffect(() => {
    if (!laneTransition) return;
    const duration = motionDurationMs("slide");
    const outgoing = outgoingRow.current;
    const incoming = activeRow.current;
    if (duration === 0 || typeof outgoing?.animate !== "function" || typeof incoming?.animate !== "function") {
      setLaneTransition(null);
      return;
    }
    const travel = laneTransition.direction === "down" ? LANE_SLIDE_PX : -LANE_SLIDE_PX;
    const timing = { duration, easing: LANE_SLIDE_EASING };
    const leave = outgoing.animate(
      [
        { transform: "translateY(0)", opacity: 1 },
        { transform: `translateY(${-travel}px)`, opacity: 0 },
      ],
      { ...timing, fill: "forwards" },
    );
    const arrive = incoming.animate(
      [
        { transform: `translateY(${travel}px)`, opacity: 0 },
        { transform: "translateY(0)", opacity: 1 },
      ],
      timing,
    );
    // Cancelling (a newer lane change, unmount) rejects `finished`; nothing waits on it.
    for (const animation of [leave, arrive]) animation.finished?.catch(() => undefined);
    leave.onfinish = () => setLaneTransition(null);
    return () => {
      leave.onfinish = null;
      leave.cancel();
      arrive.cancel();
    };
  }, [laneTransition]);

  const laneSnapshot = useCallback((lane: LaneView, laneIndex: number): LaneSnapshot => {
    const selected = laneIndex === 0
      ? primarySelectedIndex
      : Math.max(0, lane.entries.findIndex(({ id }) => id === laneSelections[lane.key]));
    return {
      ...lane,
      selectedIndex: selected,
      lastMovement: lastMovementByLane.current[lane.key] ?? null,
    };
  }, [laneSelections, primarySelectedIndex]);

  const changeLane = useCallback((nextLaneIndex: number) => {
    const boundedIndex = Math.max(0, Math.min(lanes.length - 1, nextLaneIndex));
    if (boundedIndex === activeLaneIndex) return;
    const currentLane = lanes[activeLaneIndex];
    const targetLane = lanes[boundedIndex];
    if (!currentLane || !targetLane) return;
    const direction: LaneDirection = boundedIndex > activeLaneIndex ? "down" : "up";
    setActiveLaneKey(targetLane.key);
    setLaneTransition(
      motionDurationMs("slide") === 0
        ? null
        : { outgoing: laneSnapshot(currentLane, activeLaneIndex), direction },
    );
  }, [activeLaneIndex, laneSnapshot, lanes]);

  const selectLaneIndex = useCallback((lane: LaneView, laneIndex: number, index: number) => {
    if (lane.entries.length === 0) return;
    const normalizedIndex = getCircularIndex(index, lane.entries.length);
    const entry = lane.entries[normalizedIndex];
    if (!entry) return;
    if (laneIndex === 0) {
      onSelectIndex(normalizedIndex);
    } else {
      setLaneSelections((current) => ({ ...current, [lane.key]: entry.id }));
    }
  }, [onSelectIndex]);

  const rememberMovement = useCallback((direction: ArmoryNavigationDirection) => {
    lastMovementByLane.current[activeLane.key] = direction;
  }, [activeLane.key]);

  const handleNavigate = useCallback((direction: ArmoryNavigationDirection) => {
    if (activeLane.entries.length <= 1) return;
    rememberMovement(direction);
    const nextIndex = direction === "advance"
      ? (activeSelectedIndex + 1) % activeLane.entries.length
      : (activeSelectedIndex - 1 + activeLane.entries.length) % activeLane.entries.length;
    selectLaneIndex(activeLane, activeLaneIndex, nextIndex);
  }, [activeLane, activeLaneIndex, activeSelectedIndex, rememberMovement, selectLaneIndex]);

  const selectPrimarySlot = useCallback((index: number) => {
    if (activeLaneIndex !== 0) changeLane(0);
    selectLaneIndex(lanes[0], 0, index);
  }, [activeLaneIndex, changeLane, lanes, selectLaneIndex]);

  const handleConfirm = useCallback(() => {
    if (confirmationInFlight.current || !activeEntry) return;
    confirmationInFlight.current = true;
    void (async () => {
      try {
        const result = await onConfirm(activeEntry);
        if (result) showFeedback(result.message, result.kind);
      } catch {
        showFeedback("Impossibile incollare la clip. Riprova.", "error");
      } finally {
        confirmationInFlight.current = false;
      }
    })();
  }, [activeEntry, onConfirm, showFeedback]);

  useArmoryKeyboard({
    entryCount: activeLane.entries.length,
    selectedIndex: activeSelectedIndex,
    primaryEntryCount: session.entries.length,
    slotIndexes,
    laneIndex: activeLaneIndex,
    laneCount: lanes.length,
    onSelectIndex: (index) => selectLaneIndex(activeLane, activeLaneIndex, index),
    onSelectPrimaryIndex: selectPrimarySlot,
    onChangeLane: changeLane,
    onConfirm: handleConfirm,
    onClose,
    onEmptySlot: (slot) => showFeedback(`Lo slot ${slot} è vuoto.`),
    onNavigate: rememberMovement,
  });

  const handleCarouselSelect = useCallback((entry: QuickArmoryEntry, offset: number) => {
    rememberMovement(offset > 0 ? "advance" : "retreat");
    const index = activeLane.entries.findIndex(({ id }) => id === entry.id);
    selectLaneIndex(activeLane, activeLaneIndex, index);
  }, [activeLane, activeLaneIndex, rememberMovement, selectLaneIndex]);

  const handleWheel = useCallback((event: WheelEvent) => {
    if (event.ctrlKey || (!event.deltaX && !event.deltaY)) return;
    event.preventDefault();
    const state = wheel.current;
    const horizontal = event.shiftKey || lanes.length === 1;
    const x = horizontal && !event.deltaX ? event.deltaY : event.deltaX;
    const y = horizontal ? 0 : event.deltaY;
    if (event.deltaMode !== 0) {
      // Line and page deltas are discrete notches, not trackpad pixels.
      if (Math.abs(x) >= Math.abs(y)) handleNavigate(x > 0 ? "advance" : "retreat");
      else changeLane(activeLaneIndex + (y > 0 ? 1 : -1));
      return;
    }
    state.x += x;
    state.y += y;
    if (!state.locked) {
      if (Math.abs(state.x) >= WHEEL_THRESHOLD && Math.abs(state.x) >= Math.abs(state.y)) {
        state.locked = true;
        handleNavigate(state.x > 0 ? "advance" : "retreat");
      } else if (Math.abs(state.y) >= WHEEL_THRESHOLD) {
        state.locked = true;
        changeLane(activeLaneIndex + (state.y > 0 ? 1 : -1));
      }
    }
    if (state.timer !== undefined) window.clearTimeout(state.timer);
    state.timer = window.setTimeout(() => {
      state.x = 0;
      state.y = 0;
      state.locked = false;
      state.timer = undefined;
    }, WHEEL_IDLE_MS);
  }, [activeLaneIndex, changeLane, handleNavigate, lanes.length]);

  const activeSelectedEntryId = activeEntry?.id;
  const isSuggested = activeLaneIndex === 0 && activeEntry && !activeEntry.isPinned &&
    suggestedIds?.includes(activeEntry.id);
  const hasLanes = lanes.length > 1;

  // Many custom categories overflow the rail: keep the active tab visible.
  useLayoutEffect(() => {
    const nav = laneNav.current;
    const tab = nav?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!nav || !tab) return;
    const top = tab.offsetTop - 4;
    const bottom = tab.offsetTop + tab.offsetHeight + 4;
    if (top < nav.scrollTop) nav.scrollTop = top;
    else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight;
  }, [activeLaneIndex, hasLanes]);

  return (
    <section
      className={`quick-armory-app quick-armory-app--${size}`}
      data-size={size}
      aria-label="Quick Armory"
      onWheel={handleWheel}
    >
      <div className={`quick-armory-content${hasLanes ? " has-lanes" : ""}`}>
        {hasLanes && (
          <nav
            ref={laneNav}
            className="quick-armory-lane-tabs"
            role="tablist"
            aria-orientation="vertical"
            aria-label="Categorie"
            style={`--active-lane-index:${activeLaneIndex}`}
          >
            <span className="quick-armory-lane-tabs__indicator" aria-hidden="true" />
            {lanes.map((lane, index) => (
              <button
                key={lane.key}
                type="button"
                className="quick-armory-lane-tab"
                role="tab"
                aria-selected={activeLaneIndex === index}
                aria-label={`${lane.label}, ${lane.entries.length}`}
                title={lane.label}
                // ArrowUp/ArrowDown switch lanes; a focused tab would turn Enter into a lane click.
                tabIndex={-1}
                data-lane-key={lane.key}
                onClick={() => changeLane(index)}
              >
                <span className="quick-armory-lane-tab__label">{lane.label}</span>
                <span className="quick-armory-lane-tab__count">{lane.entries.length}</span>
              </button>
            ))}
          </nav>
        )}
        <div className="quick-armory-stage" data-lane-active={activeLane.key}>
          {laneTransition && (
            <div
              key={laneTransition.outgoing.key}
              ref={outgoingRow}
              className="quick-armory-stage__row quick-armory-stage__row--outgoing"
              aria-hidden="true"
            >
              {laneTransition.outgoing.entries.length > 0 ? (
                <QuickArmoryCarousel
                  entries={laneTransition.outgoing.entries}
                  selectedIndex={laneTransition.outgoing.selectedIndex}
                  size={size}
                  lastMovement={laneTransition.outgoing.lastMovement}
                  dateDisplay={dateDisplay}
                  colorCategory={colorCategory}
                  getThumbnail={getThumbnail}
                  getLinkPreview={getLinkPreview}
                  getAppIcon={getAppIcon}
                  getFileAvailability={getFileAvailability}
                  interactive={false}
                />
              ) : <p className="quick-armory-empty">Nessuna clip negli appunti.</p>}
            </div>
          )}
          <div
            key={activeLane.key}
            ref={activeRow}
            className="quick-armory-stage__row quick-armory-stage__row--active"
            data-lane-key={activeLane.key}
          >
            {activeLane.entries.length === 0 ? (
              <p className="quick-armory-empty" data-testid="quick-armory-empty">
                Nessuna clip negli appunti.
              </p>
            ) : (
              <QuickArmoryCarousel
                entries={activeLane.entries}
                selectedIndex={activeSelectedIndex}
                size={size}
                lastMovement={lastMovementByLane.current[activeLane.key] ?? null}
                dateDisplay={dateDisplay}
                colorCategory={colorCategory}
                getThumbnail={getThumbnail}
                getLinkPreview={getLinkPreview}
                getAppIcon={getAppIcon}
                getFileAvailability={getFileAvailability}
                onSelect={handleCarouselSelect}
                onConfirm={() => handleConfirm()}
              />
            )}
          </div>
        </div>
      </div>
      <footer className="quick-armory-footer">
        {feedback ? (
          <p
            className={`quick-armory-feedback quick-armory-feedback--${feedback.kind}`}
            role={feedback.kind === "error" ? "alert" : "status"}
            aria-live={feedback.kind === "error" ? "assertive" : "polite"}
          >
            {feedback.message}
          </p>
        ) : (
          <>
            <span className="quick-armory-footer__position">
              {activeSelectedEntryId ? `${activeSelectedIndex + 1} di ${activeLane.entries.length}` : `0 di ${activeLane.entries.length}`}
              {isSuggested && <span title="Suggerita per questa finestra"> · Suggerita</span>}
            </span>
            <div className="quick-armory-footer__hints" aria-label="Scorciatoie">
              <span><kbd>←</kbd><kbd>→</kbd> Scorri</span>
              {hasLanes && <span><kbd>↑</kbd><kbd>↓</kbd> Categoria</span>}
              <span data-testid="armory-confirm-hint"><kbd>Invio</kbd> {confirmActionLabel}</span>
              <span><kbd>Esc</kbd> Chiudi</span>
            </div>
          </>
        )}
      </footer>
      <p className="quick-armory-announcement" aria-live="polite" aria-atomic="true">
        {activeEntry
          ? `${activeLane.label}, ${activeSelectedIndex + 1} di ${activeLane.entries.length}: ${
              activeEntry.type === "image"
                ? "immagine"
                : activeEntry.preview.replace(/\s+/g, " ").trim().slice(0, 80)
            }${isSuggested ? ", suggerita per questa finestra" : ""}`
          : ""}
      </p>
    </section>
  );
}
