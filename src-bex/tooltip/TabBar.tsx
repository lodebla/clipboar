import { h } from "preact";
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import type {
  HistoryCategory,
  HistoryTabDefinition,
} from "../../src/shared/history-view";
import type { HorizontalOverflowState } from "../../src/shared/horizontal-overflow";
import {
  getHorizontalOverflowState,
  getHorizontalPageDistance,
} from "../../src/shared/horizontal-overflow";

interface TabBarProps {
  tabs: readonly HistoryTabDefinition[];
  activeTab: HistoryCategory;
  onTabChange: (tab: HistoryCategory) => void;
  counts?: Record<string, number>;
}

const INITIAL_OVERFLOW: HorizontalOverflowState = {
  hasOverflow: false,
  canScrollBack: false,
  canScrollForward: false,
};

export function TabBar(props: TabBarProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(INITIAL_OVERFLOW);
  const tabsSignature = props.tabs
    .map(
      (tab) =>
        `${tab.name}\u0000${tab.label}\u0000${props.counts?.[tab.name] ?? ""}`,
    )
    .join("\u0001");

  const updateOverflow = useCallback(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const next = getHorizontalOverflowState(viewport);
    if (!next.canScrollBack && viewport.previousElementSibling?.matches(":focus")) {
      viewport.querySelector<HTMLElement>('[role="tab"]:first-child')?.focus({ preventScroll: true });
    } else if (!next.canScrollForward && viewport.nextElementSibling?.matches(":focus")) {
      viewport.querySelector<HTMLElement>('[role="tab"]:last-child')?.focus({ preventScroll: true });
    }
    setOverflow(next);
  }, []);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.addEventListener("scroll", updateOverflow, { passive: true });
    window.addEventListener("resize", updateOverflow);
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(updateOverflow);
    observer?.observe(viewport);
    viewport
      .querySelectorAll<HTMLElement>('[role="tab"]')
      .forEach((tab) => observer?.observe(tab));
    updateOverflow();
    return () => {
      viewport.removeEventListener("scroll", updateOverflow);
      window.removeEventListener("resize", updateOverflow);
      observer?.disconnect();
    };
  }, [tabsSignature, updateOverflow]);

  useLayoutEffect(() => {
    const active = viewportRef.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]',
    );
    active?.scrollIntoView({ block: "nearest", inline: "nearest" });
    updateOverflow();
  }, [props.activeTab, tabsSignature, updateOverflow]);

  const scroll = (direction: -1 | 1) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    viewport.scrollBy({
      left: direction * getHorizontalPageDistance(viewport.clientWidth),
      behavior: "smooth",
    });
  };

  const onTabKeyDown = (event: KeyboardEvent, index: number) => {
    const count = props.tabs.length;
    const next =
      event.key === "ArrowLeft" ? (index - 1 + count) % count
      : event.key === "ArrowRight" ? (index + 1) % count
      : event.key === "Home" ? 0
      : event.key === "End" ? count - 1
      : -1;
    if (next < 0) return;
    event.preventDefault();
    event.stopPropagation();
    const name = props.tabs[next].name;
    props.onTabChange(name);
    viewportRef.current
      ?.querySelector<HTMLElement>(`[role="tab"][data-tab-name="${CSS.escape(name)}"]`)
      ?.focus();
  };

  return (
    <div class="tooltip-tab-bar" data-testid="history-tab-bar">
      {overflow.hasOverflow && (
        <button
          type="button"
          class="tooltip-tab-scroll-control"
          aria-label="Scorri schede indietro"
          disabled={!overflow.canScrollBack}
          onClick={() => scroll(-1)}
        >
          <IconChevronLeft aria-hidden="true" size={16} stroke={1.75} />
        </button>
      )}
      <div ref={viewportRef} class="tooltip-tabs-scroll" role="tablist">
        {props.tabs.map((tab, index) => (
          <button
            key={tab.name}
            type="button"
            role="tab"
            data-tab-name={tab.name}
            aria-selected={props.activeTab === tab.name}
            tabIndex={props.activeTab === tab.name ? 0 : -1}
            onClick={() => props.onTabChange(tab.name)}
            onKeyDown={(event) => onTabKeyDown(event, index)}
          >
            <span>{tab.label}</span>
            {Boolean(props.counts?.[tab.name]) && (
              <span class="tooltip-tab-count">{props.counts?.[tab.name]}</span>
            )}
          </button>
        ))}
      </div>
      {overflow.hasOverflow && (
        <button
          type="button"
          class="tooltip-tab-scroll-control"
          aria-label="Scorri schede avanti"
          disabled={!overflow.canScrollForward}
          onClick={() => scroll(1)}
        >
          <IconChevronRight aria-hidden="true" size={16} stroke={1.75} />
        </button>
      )}
    </div>
  );
}
