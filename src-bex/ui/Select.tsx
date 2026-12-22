import { IconCheck, IconChevronDown } from "@tabler/icons-preact";
import { createPortal } from "preact/compat";
import { h, type ComponentChildren, type JSX } from "preact";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "preact/hooks";

export interface SelectOption<Value extends string = string> {
  value: Value;
  label: string;
  description?: string;
  icon?: ComponentChildren;
  /** Palette value sourced from the theme definitions. */
  swatch?: string;
}

export interface SelectProps<Value extends string = string> {
  "aria-label": string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  listboxLabel?: string;
  role?: "combobox";
  value: Value | null;
  options: readonly SelectOption<Value>[];
  onChange: (value: Value, control: HTMLButtonElement) => void;
  className?: string;
  disabled?: boolean;
  tabIndex?: number;
  "data-testid"?: string;
  /** Stops row actions when a Select is embedded in a clickable item card. */
  stopPropagation?: boolean;
  placeholder?: string;
  searchable?: boolean;
  searchLabel?: string;
  onSearch?: (query: string) => void;
  instantClose?: boolean;
}

let nextSelectId = 0;
const POPOVER_GAP = 4;
const VIEWPORT_MARGIN = 8;
const MAX_POPOVER_HEIGHT = 320;
const OPTION_HEIGHT = 40;

function portalTargetFor(trigger: HTMLElement): DocumentFragment | HTMLElement {
  const root = trigger.getRootNode();
  if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot) return root;
  return trigger.ownerDocument.body;
}

function copyThemeVariables(source: HTMLElement, target: HTMLElement) {
  const computed = source.ownerDocument.defaultView?.getComputedStyle(source);
  if (!computed) return;
  for (let index = 0; index < computed.length; index += 1) {
    const property = computed.item(index);
    if (property.startsWith("--cb-"))
      target.style.setProperty(property, computed.getPropertyValue(property));
  }
}

function findNextFocusable(trigger: HTMLButtonElement, direction: -1 | 1) {
  const root = trigger.getRootNode() as Document | ShadowRoot;
  const candidates = root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
  );
  const focusable = Array.from(candidates).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.closest("[aria-hidden='true']") &&
      !element.matches("[data-cb-select-listbox]"),
  );
  const index = focusable.indexOf(trigger);
  return index < 0 ? undefined : focusable[index + direction];
}

export function Select<Value extends string = string>(props: SelectProps<Value>) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const listboxRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const portalRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const focusOnOpenRef = useRef(false);
  const typeaheadRef = useRef({ text: "", time: 0 });
  const idRef = useRef("");
  if (!idRef.current) idRef.current = `cb-select-${++nextSelectId}`;
  const [portalNode, setPortalNode] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const selectedIndex = Math.max(
    0,
    props.options.findIndex((option) => option.value === props.value),
  );
  const [activeIndex, setActiveIndex] = useState(selectedIndex);
  const expanded = open && !closing;
  const optionId = (index: number) => `${idRef.current}-option-${index}`;

  const ensurePortal = useCallback(() => {
    if (portalRef.current) return portalRef.current;
    const trigger = triggerRef.current;
    if (!trigger) return null;
    const portal = trigger.ownerDocument.createElement("div");
    portal.className = "cb-select-layer";
    portal.dataset.cbSelectLayer = "true";
    portalTargetFor(trigger).appendChild(portal);
    portalRef.current = portal;
    setPortalNode(portal);
    return portal;
  }, []);

  const positionPopover = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = popoverRef.current;
    const portal = portalRef.current;
    if (!trigger || !menu || !portal) return;
    copyThemeVariables(trigger, portal);

    const view = trigger.ownerDocument.defaultView;
    const viewport = view?.visualViewport;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportWidth = viewport?.width ?? view?.innerWidth ?? 0;
    const viewportHeight = viewport?.height ?? view?.innerHeight ?? 0;
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(rect.width, Math.max(0, viewportWidth - VIEWPORT_MARGIN * 2));
    const left = Math.min(
      Math.max(rect.left, viewportLeft + VIEWPORT_MARGIN),
      viewportLeft + viewportWidth - VIEWPORT_MARGIN - width,
    );
    const above = Math.max(0, rect.top - viewportTop - VIEWPORT_MARGIN - POPOVER_GAP);
    const below = Math.max(0, viewportTop + viewportHeight - rect.bottom - VIEWPORT_MARGIN - POPOVER_GAP);
    const desiredHeight = Math.min(
      MAX_POPOVER_HEIGHT,
      Math.max(menu.scrollHeight, props.options.length * OPTION_HEIGHT + 12),
    );
    const placeAbove = below < desiredHeight && above > below;
    const availableHeight = placeAbove ? above : below;
    const displayedHeight = Math.min(desiredHeight, availableHeight);
    const top = placeAbove
      ? Math.max(viewportTop + VIEWPORT_MARGIN, rect.top - displayedHeight - POPOVER_GAP)
      : rect.bottom + POPOVER_GAP;

    menu.dataset.placement = placeAbove ? "top" : "bottom";
    if (listboxRef.current) listboxRef.current.dataset.placement = menu.dataset.placement;
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.style.width = `${width}px`;
    menu.style.maxHeight = `${availableHeight}px`;
  }, [props.options.length]);

  const closeMenu = useCallback((restoreFocus: boolean, immediate = false) => {
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
    if (immediate || props.instantClose || window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      setOpen(false);
      setClosing(false);
      return;
    }
    setClosing(true);
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      setClosing(false);
      closeTimerRef.current = undefined;
    }, 90);
  }, [props.instantClose]);

  const openMenu = useCallback(() => {
    if (
      props.disabled ||
      triggerRef.current?.getAttribute("aria-disabled") === "true" ||
      (!props.searchable && props.options.length === 0)
    )
      return;
    if (closeTimerRef.current !== undefined) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = undefined;
    }
    ensurePortal();
    if (props.searchable) {
      if (searchInputRef.current) searchInputRef.current.value = "";
      props.onSearch?.("");
    }
    focusOnOpenRef.current = true;
    setActiveIndex(selectedIndex);
    setClosing(false);
    setOpen(true);
  }, [ensurePortal, props.disabled, props.onSearch, props.options.length, props.searchable, selectedIndex]);

  useLayoutEffect(() => {
    if (!open || !portalNode) return;
    positionPopover();
    if (focusOnOpenRef.current) {
      (props.searchable ? searchInputRef.current : listboxRef.current)?.focus({ preventScroll: true });
      focusOnOpenRef.current = false;
    }
  }, [activeIndex, open, portalNode, positionPopover, props.searchable]);

  useEffect(() => {
    if (!open || !portalNode) return;
    const view = triggerRef.current?.ownerDocument.defaultView;
    const doc = triggerRef.current?.ownerDocument;
    const onPointerDown = (event: PointerEvent) => {
      const path = event.composedPath();
      if (
        (triggerRef.current && path.includes(triggerRef.current)) ||
        (wrapperRef.current && path.includes(wrapperRef.current)) ||
        (popoverRef.current && path.includes(popoverRef.current))
      )
        return;
      closeMenu(false);
    };
    doc?.addEventListener("pointerdown", onPointerDown, true);
    view?.addEventListener("resize", positionPopover);
    view?.addEventListener("scroll", positionPopover, true);
    view?.visualViewport?.addEventListener("resize", positionPopover);
    view?.visualViewport?.addEventListener("scroll", positionPopover);
    return () => {
      doc?.removeEventListener("pointerdown", onPointerDown, true);
      view?.removeEventListener("resize", positionPopover);
      view?.removeEventListener("scroll", positionPopover, true);
      view?.visualViewport?.removeEventListener("resize", positionPopover);
      view?.visualViewport?.removeEventListener("scroll", positionPopover);
    };
  }, [closeMenu, open, portalNode, positionPopover]);

  useEffect(() => () => {
    if (closeTimerRef.current !== undefined) window.clearTimeout(closeTimerRef.current);
    portalRef.current?.remove();
    portalRef.current = null;
  }, []);

  const choose = (index: number) => {
    const option = props.options[index];
    const trigger = triggerRef.current;
    if (!option || !trigger) return;
    closeMenu(true);
    props.onChange(option.value, trigger);
  };

  const moveActive = (index: number) => {
    const next = Math.min(Math.max(index, 0), props.options.length - 1);
    setActiveIndex(next);
    const view = triggerRef.current?.ownerDocument.defaultView;
    view?.requestAnimationFrame(() => {
      listboxRef.current
        ?.querySelector<HTMLElement>(`#${optionId(next)}`)
        ?.scrollIntoView?.({ block: "nearest" });
    });
  };

  const onTriggerKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLButtonElement>) => {
    if (props.stopPropagation && (event.key !== "Escape" || expanded)) event.stopPropagation();
    if (["Enter", " ", "ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      openMenu();
      if (event.key === "Home") setActiveIndex(0);
      else if (event.key === "End") setActiveIndex(props.options.length - 1);
    }
  };

  const onListboxKeyDown = (event: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        moveActive(activeIndex + 1);
        return;
      case "ArrowUp":
        event.preventDefault();
        moveActive(activeIndex - 1);
        return;
      case "Home":
        event.preventDefault();
        moveActive(0);
        return;
      case "End":
        event.preventDefault();
        moveActive(props.options.length - 1);
        return;
      case "Enter":
      case " ":
        event.preventDefault();
        choose(activeIndex);
        return;
      case "Escape":
        event.preventDefault();
        closeMenu(true);
        return;
      case "Tab": {
        const trigger = triggerRef.current;
        const next = trigger ? findNextFocusable(trigger, event.shiftKey ? -1 : 1) : undefined;
        if (next) {
          event.preventDefault();
          next.focus();
        }
        closeMenu(false);
        return;
      }
      default:
        break;
    }
    if (event.key.length !== 1 || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const now = Date.now();
    const previous = typeaheadRef.current;
    const text = now - previous.time > 700 ? event.key : previous.text + event.key;
    typeaheadRef.current = { text, time: now };
    const repeated = text.split("").every(
      (character) => character.toLocaleLowerCase() === text[0]?.toLocaleLowerCase(),
    );
    const query = (repeated ? text[0] : text).toLocaleLowerCase();
    const start = repeated ? activeIndex + 1 : activeIndex;
    for (let offset = 0; offset < props.options.length; offset += 1) {
      const index = (start + offset) % props.options.length;
      if (props.options[index]!.label.toLocaleLowerCase().startsWith(query)) {
        moveActive(index);
        return;
      }
    }
  };

  const selectedOption = props.options.find((option) => option.value === props.value);
  const listbox = open && portalNode
    ? createPortal(
        <div
          ref={popoverRef}
          class={`cb-select__listbox${closing ? " is-closing" : ""}`}
          data-state={closing ? "closing" : "open"}
        >
          {props.searchable && <label class="cb-select__search">
            <span class="cb-select__search-label">{props.searchLabel ?? "Cerca opzioni"}</span>
            <input ref={searchInputRef} type="search" aria-label={props.searchLabel ?? "Cerca opzioni"} placeholder={props.searchLabel ?? "Cerca opzioni"} onInput={event => { setActiveIndex(0); props.onSearch?.(event.currentTarget.value); }} onKeyDown={event => {
              event.stopPropagation();
              if (event.key === "ArrowDown") { event.preventDefault(); setActiveIndex(0); listboxRef.current?.focus(); }
              else if (event.key === "Escape") { event.preventDefault(); closeMenu(true); }
              else if (event.key === "Tab") closeMenu(false);
            }} />
          </label>}
          {props.options.length === 0 && <p role="status" class="cb-select__empty">Nessuna opzione disponibile</p>}
          <div
            ref={listboxRef}
            id={`${idRef.current}-listbox`}
            class="cb-select__options"
            role="listbox"
            aria-label={props.listboxLabel ?? props["aria-label"]}
            aria-activedescendant={expanded && props.options.length > 0 ? optionId(activeIndex) : undefined}
            tabIndex={-1}
            data-cb-select-listbox="true"
            onKeyDown={onListboxKeyDown}
          >
          {props.options.map((option, index) => (
            <div
              id={optionId(index)}
              key={option.value}
              class={`cb-select__option${activeIndex === index ? " is-active" : ""}`}
              role="option"
              aria-selected={option.value === props.value}
              aria-label={option.label}
              aria-describedby={option.description ? `${optionId(index)}-description` : undefined}
              onMouseEnter={() => moveActive(index)}
              onClick={(event) => {
                event.stopPropagation();
                event.preventDefault();
                choose(index);
              }}
            >
              {option.swatch ? (
                <span
                  class="cb-select__swatch"
                  aria-hidden="true"
                  style={{ "--cb-select-swatch": option.swatch }}
                />
              ) : option.icon ? (
                <span class="cb-select__option-icon" aria-hidden="true">{option.icon}</span>
              ) : null}
              <span class="cb-select__option-copy">
                <span class="cb-select__option-label">{option.label}</span>
                {option.description && (
                  <span id={`${optionId(index)}-description`} class="cb-select__option-description">
                    {option.description}
                  </span>
                )}
              </span>
              {option.value === props.value && (
                <IconCheck class="cb-select__check" aria-hidden="true" size={16} stroke={1.75} />
              )}
            </div>
          ))}
          </div>
        </div>,
        portalNode,
      )
    : null;

  return (
    <div
      ref={wrapperRef}
      class={`cb-select${props.className ? ` ${props.className}` : ""}`}
      data-cb-select-open={expanded ? "true" : undefined}
    >
      <button
        ref={triggerRef}
        type="button"
        class="cb-select__trigger"
        role={props.role}
        aria-label={props["aria-labelledby"] ? undefined : props["aria-label"]}
        aria-labelledby={props["aria-labelledby"]}
        aria-describedby={props["aria-describedby"]}
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={`${idRef.current}-listbox`}
        data-testid={props["data-testid"]}
        disabled={props.disabled}
        tabIndex={props.tabIndex}
        onClick={(event) => {
          if (props.stopPropagation) event.stopPropagation();
          if (expanded) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {selectedOption?.swatch ? (
          <span
            class="cb-select__swatch cb-select__trigger-swatch"
            aria-hidden="true"
            style={{ "--cb-select-swatch": selectedOption.swatch }}
          />
        ) : selectedOption?.icon ? (
          <span class="cb-select__trigger-icon" aria-hidden="true">{selectedOption.icon}</span>
        ) : null}
        <span class="cb-select__value">{selectedOption?.label ?? props.value ?? props.placeholder ?? "Seleziona un'opzione"}</span>
        <IconChevronDown class={`cb-select__chevron${expanded ? " is-open" : ""}`} aria-hidden="true" size={15} stroke={1.75} />
      </button>
      {listbox}
    </div>
  );
}

/** Styles shared by every surface rendering `Select`. */
export const SELECT_CSS = `
  .cb-select-layer,
  .cb-select-layer *,
  .cb-select-layer *::before,
  .cb-select-layer *::after { box-sizing: border-box; }
  .cb-select {
    position: relative;
    display: inline-flex;
    flex: 0 0 auto;
    min-width: 82px;
    max-width: 180px;
    color: var(--cb-text);
    font-family: var(--cb-font-body);
  }
  .cb-select__trigger {
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
    gap: 7px;
    width: 100%;
    min-width: 0;
    min-height: 34px;
    padding: 0 9px;
    border: 1px solid var(--cb-border);
    border-radius: var(--cb-radius-sm);
    background: var(--cb-surface);
    color: var(--cb-text);
    font-family: var(--cb-font-body);
    font-size: var(--cb-font-sm);
    line-height: 1.2;
    text-align: left;
    cursor: pointer;
  }
  .cb-select__trigger[aria-disabled="true"] { opacity: 0.65; cursor: progress; }
  .cb-select__trigger:hover:not(:disabled) {
    background: var(--cb-elevated);
    border-color: var(--cb-primary);
  }
  .cb-select__trigger:disabled { opacity: 0.55; cursor: not-allowed; }
  .cb-select__trigger:focus-visible,
  .cb-select__listbox:focus-visible {
    outline: 2px solid transparent;
    outline-offset: 2px;
    box-shadow: var(--cb-focus-ring);
  }
  .cb-select__value {
    display: block;
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cb-select__chevron {
    flex: 0 0 auto;
    color: var(--cb-muted, var(--cb-text-muted));
    transition: transform var(--cb-motion-fast) var(--cb-ease-out);
  }
  .cb-select__chevron.is-open { transform: rotate(180deg); color: var(--cb-primary); }
  .cb-select__trigger-icon,
  .cb-select__option-icon,
  .cb-select__swatch { flex: 0 0 auto; }
  .cb-select__trigger-icon,
  .cb-select__option-icon { display: inline-flex; align-items: center; justify-content: center; color: var(--cb-muted, var(--cb-text-muted)); }
  .cb-select__swatch {
    display: inline-block;
    width: 14px;
    height: 14px;
    border: 1px solid var(--cb-border);
    border-radius: 50%;
    background: var(--cb-select-swatch);
    box-shadow: inset 0 0 0 2px var(--cb-elevated);
  }
  .cb-select__trigger-swatch { width: 12px; height: 12px; }
  .cb-select-layer {
    position: fixed;
    inset: 0;
    z-index: 1000001;
    pointer-events: none;
  }
  .cb-select__listbox {
    position: fixed;
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow: auto;
    overscroll-behavior: contain;
    padding: 5px;
    border: 1px solid var(--cb-border);
    border-radius: var(--cb-radius-md);
    background: var(--cb-elevated);
    color: var(--cb-text);
    box-shadow: var(--cb-shadow-md, 0 12px 28px rgba(var(--cb-shadow-rgb), 0.28));
    pointer-events: auto;
    scrollbar-width: thin;
    scrollbar-color: var(--cb-border) transparent;
    animation: cb-select-open calc(var(--cb-motion-fast, 120ms) + 20ms) var(--cb-ease-out) both;
  }
  .cb-select__listbox[data-placement="top"] { transform-origin: bottom center; }
  .cb-select__listbox[data-placement="bottom"] { transform-origin: top center; }
  .cb-select__listbox.is-closing {
    animation: cb-select-close calc(var(--cb-motion-fast) - 30ms) var(--cb-ease-in-out) both;
    pointer-events: none;
  }
  .cb-select__option {
    display: flex;
    align-items: center;
    gap: 9px;
    flex: 0 0 auto;
    min-height: 36px;
    padding: 6px 8px;
    border-radius: calc(var(--cb-radius-sm) - 1px);
    color: var(--cb-text);
    font-family: var(--cb-font-body);
    font-size: var(--cb-font-sm);
    line-height: 1.25;
    cursor: pointer;
  }
  .cb-select__option:hover,
  .cb-select__option.is-active { background: color-mix(in srgb, var(--cb-primary) 12%, transparent); }
  .cb-select__option[aria-selected="true"] .cb-select__option-label { color: var(--cb-primary); font-weight: 600; }
  .cb-select__option-copy { display: flex; flex: 1; flex-direction: column; min-width: 0; gap: 2px; }
  .cb-select__option-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cb-select__option-description { color: var(--cb-text-muted); font-size: var(--cb-font-xs); line-height: 1.2; }
  .cb-select__options { display: flex; flex-direction: column; min-width: 0; }
  .cb-select__options:focus-visible { outline: 2px solid transparent; outline-offset: -2px; box-shadow: var(--cb-focus-ring); }
  .cb-select__check { flex: 0 0 auto; color: var(--cb-primary); }
  .cb-select__search { position: sticky; top: -5px; z-index: 1; display: block; background: var(--cb-elevated); padding: 4px 0 8px; }
  .cb-select__search input { width: 100%; padding: 8px; border: 1px solid var(--cb-border); border-radius: var(--cb-radius-sm); color: var(--cb-text); background: var(--cb-surface); font: inherit; font-size: var(--cb-font-sm); }
  .cb-select__search-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .cb-select__empty { padding: 8px; color: var(--cb-text-muted); font-size: var(--cb-font-sm); }
  @keyframes cb-select-open {
    from { opacity: 0; transform: translateY(4px) scale(0.985); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  @keyframes cb-select-close {
    to { opacity: 0; transform: translateY(-2px) scale(0.99); }
  }
  @media (prefers-reduced-motion: reduce) {
    .cb-select__chevron,
    .cb-select__listbox,
    .cb-select__listbox.is-closing { transition: none; animation: none; }
  }
`;
