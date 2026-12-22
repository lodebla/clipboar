import { h, type JSX, type ComponentChildren } from "preact";
import { useRef } from "preact/hooks";

export interface SegmentedOption<Value extends string = string> {
  value: Value;
  label: string;
  icon?: ComponentChildren;
}

export interface SegmentedControlProps<Value extends string = string> {
  "aria-label": string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
  value: Value;
  options: readonly SegmentedOption<Value>[];
  onChange: (value: Value, control: HTMLButtonElement) => void;
  disabled?: boolean;
  iconOnly?: boolean;
  className?: string;
  "data-testid"?: string;
}

export function SegmentedControl<Value extends string = string>(
  props: SegmentedControlProps<Value>,
) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(
    0,
    props.options.findIndex((option) => option.value === props.value),
  );

  const moveTo = (index: number) => {
    const boundedIndex = Math.min(Math.max(index, 0), props.options.length - 1);
    const option = props.options[boundedIndex];
    const button = buttonRefs.current[boundedIndex];
    if (
      !option ||
      !button ||
      props.disabled ||
      button.closest(".cb-segmented")?.getAttribute("aria-disabled") === "true"
    )
      return;
    button.focus();
    props.onChange(option.value, button);
  };

  const handleKeyDown = (
    event: JSX.TargetedKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (
      props.disabled ||
      event.currentTarget.closest(".cb-segmented")?.getAttribute("aria-disabled") === "true"
    )
      return;
    let nextIndex: number;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        nextIndex = (index + 1) % props.options.length;
        break;
      case "ArrowLeft":
      case "ArrowUp":
        nextIndex = (index - 1 + props.options.length) % props.options.length;
        break;
      case "Home":
        nextIndex = 0;
        break;
      case "End":
        nextIndex = props.options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    moveTo(nextIndex);
  };

  return (
    <div
      class={`cb-segmented${props.iconOnly ? " cb-segmented--icons" : ""}${props.className ? ` ${props.className}` : ""}`}
      role="radiogroup"
      aria-label={props["aria-labelledby"] ? undefined : props["aria-label"]}
      aria-labelledby={props["aria-labelledby"]}
      aria-describedby={props["aria-describedby"]}
      data-testid={props["data-testid"]}
      aria-disabled={props.disabled || undefined}
      style={{
        "--cb-segment-count": String(props.options.length),
        "--cb-segment-index": String(selectedIndex),
      }}
    >
      <span class="cb-segmented__thumb" aria-hidden="true" />
      {props.options.map((option, index) => (
        <button
          ref={(element) => { buttonRefs.current[index] = element; }}
          class={`cb-segmented__option${option.value === props.value ? " is-selected" : ""}`}
          type="button"
          role="radio"
          aria-checked={option.value === props.value}
          aria-label={option.label}
          title={props.iconOnly ? option.label : undefined}
          tabIndex={index === selectedIndex ? 0 : -1}
          disabled={props.disabled}
          onClick={(event) => {
            if (
              props.disabled ||
              event.currentTarget.closest(".cb-segmented")?.getAttribute("aria-disabled") === "true"
            )
              return;
            props.onChange(option.value, event.currentTarget);
          }}
          onKeyDown={(event) => handleKeyDown(event, index)}
        >
          {props.iconOnly ? option.icon : <span class="cb-segmented__label">{option.label}</span>}
        </button>
      ))}
    </div>
  );
}

/** Styles shared by every surface rendering `SegmentedControl`. */
export const SEGMENTED_CONTROL_CSS = `
  .cb-segmented {
    position: relative;
    display: inline-flex;
    align-items: stretch;
    width: 100%;
    min-width: 0;
    min-height: 36px;
    padding: 3px;
    border: 1px solid var(--cb-border);
    border-radius: var(--cb-radius-sm);
    background: var(--cb-surface);
    isolation: isolate;
  }
  .cb-segmented[aria-disabled="true"] { opacity: 0.65; }
  .cb-segmented[aria-disabled="true"] .cb-segmented__option { cursor: progress; }
  .cb-segmented__thumb {
    position: absolute;
    z-index: -1;
    top: 3px;
    bottom: 3px;
    left: 3px;
    width: calc((100% - 6px) / var(--cb-segment-count, 2));
    border: 1px solid var(--cb-border);
    border-radius: calc(var(--cb-radius-sm) - 1px);
    background: var(--cb-elevated);
    box-shadow: var(--cb-shadow-sm, 0 1px 3px rgba(var(--cb-shadow-rgb), 0.2));
    transform: translateX(calc(var(--cb-segment-index, 0) * 100%));
    transition: transform var(--cb-motion-base) var(--cb-ease-in-out);
  }
  .cb-segmented__option {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 1 1 0;
    min-width: 0;
    min-height: 28px;
    padding: 0 9px;
    border: 0;
    border-radius: calc(var(--cb-radius-sm) - 1px);
    background: transparent;
    color: var(--cb-text-muted);
    font-family: var(--cb-font-body);
    font-size: var(--cb-font-sm);
    line-height: 1.1;
    cursor: pointer;
  }
  .cb-segmented__option:hover:not(:disabled) { color: var(--cb-text); }
  .cb-segmented__option.is-selected { color: var(--cb-text); }
  .cb-segmented__option:disabled { cursor: not-allowed; opacity: 0.55; }
  .cb-segmented__option:focus-visible {
    outline: 2px solid transparent;
    outline-offset: 2px;
    box-shadow: var(--cb-focus-ring);
  }
  .cb-segmented__label {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (prefers-reduced-motion: reduce) {
    .cb-segmented__thumb { transition: none; }
  }
`;
