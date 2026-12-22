import { type ComponentChildren, type JSX } from "preact";
import { createPortal } from "preact/compat";
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import "./controls.css";

export interface ButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "danger" | "outline" | "ghost";
  loading?: boolean;
  className?: string;
}

export function Button({ variant = "ghost", loading, className, class: classValue, children, disabled, ...props }: ButtonProps) {
  return <button type="button" {...props} class={`cb-button cb-button--${variant} ${className ?? classValue ?? ""}`} disabled={disabled || loading} aria-busy={loading || undefined}>
    {loading && <span class="cb-button__spinner" aria-hidden="true" />}{children}
  </button>;
}

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  persistent?: boolean;
  modal?: boolean;
  className?: string;
  children: ComponentChildren;
}

const FOCUSABLE = 'button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Dialog({ open, onClose, title, persistent, modal = true, className = "", children }: DialogProps) {
  const content = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const id = useId();
  useLayoutEffect(() => {
    if (!open) return;
    const panel = content.current;
    if (!panel) return;
    const doc = panel.ownerDocument;
    const previous = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
    let backwards = false;
    const ownsFocus = (target: Node) => {
      if (panel.contains(target)) return true;
      if (!(target instanceof Element)) return false;
      const layer = target.closest("[data-cb-select-layer]");
      const listboxId = layer?.querySelector('[role="listbox"]')?.id;
      return Boolean(listboxId && Array.from(panel.querySelectorAll("[aria-controls]")).some(trigger => trigger.getAttribute("aria-controls") === listboxId));
    };
    const trackTab = (event: KeyboardEvent) => {
      if (event.key === "Tab" && event.target instanceof Node && ownsFocus(event.target)) backwards = event.shiftKey;
    };
    const containFocus = (event: FocusEvent) => {
      if (!(event.target instanceof Node) || ownsFocus(event.target)) return;
      const controls = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(control => !control.hidden && control.getAttribute("aria-hidden") !== "true");
      ((backwards ? controls[controls.length - 1] : controls[0]) ?? panel).focus({ preventScroll: true });
    };
    if (modal) {
      doc.addEventListener("keydown", trackTab, true);
      doc.addEventListener("focusin", containFocus);
    }
    (panel.querySelector<HTMLElement>(FOCUSABLE) ?? panel).focus();
    return () => {
      if (modal) {
        doc.removeEventListener("keydown", trackTab, true);
        doc.removeEventListener("focusin", containFocus);
      }
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open, modal]);
  if (!open) return null;
  return createPortal(<div class="cb-dialog-backdrop" onPointerDown={event => {
    if (!persistent && event.target === event.currentTarget) close.current();
  }}>
    <div ref={content} role="dialog" aria-modal={modal ? "true" : undefined} aria-labelledby={title ? id : undefined} tabIndex={-1} class={`cb-dialog ${className}`} onKeyDown={event => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!persistent) close.current();
      } else if (modal && event.key === "Tab") {
        const focusable = Array.from(content.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(element => !element.hidden && element.getAttribute("aria-hidden") !== "true");
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (!first) { event.preventDefault(); content.current?.focus(); }
        else if (event.shiftKey && (document.activeElement === first || document.activeElement === content.current)) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }}>
      {title && <h2 id={id} class="cb-dialog__title">{title}</h2>}
      {children}
    </div>
  </div>, document.body);
}

export interface TextFieldProps extends JSX.InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  className?: string;
  onValueChange?: (value: string) => void;
}

export function TextField({ label, className, class: classValue, onValueChange, onInput, ...props }: TextFieldProps) {
  return <label class={`cb-text-field ${className ?? classValue ?? ""}`}>
    {label && <span class="cb-text-field__label">{label}</span>}
    <input {...props} onInput={event => {
      onValueChange?.(event.currentTarget.value);
      if (typeof onInput === "function") onInput(event);
    }} />
  </label>;
}

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
  class?: string;
  "data-testid"?: string;
  "aria-label"?: string;
}

export function Toggle({ checked, onChange, label, disabled, className, class: classValue, ...attrs }: ToggleProps) {
  return <label class={`cb-toggle ${className ?? classValue ?? ""}`} data-testid={attrs["data-testid"]}>
    <input type="checkbox" checked={checked} disabled={disabled} aria-label={attrs["aria-label"] ?? label} onChange={event => onChange(event.currentTarget.checked)} />
    <span class="cb-toggle__track" aria-hidden="true"><span class="cb-toggle__thumb" /></span>
    <span class="cb-toggle__label">{label}</span>
  </label>;
}

export interface SliderProps extends Omit<JSX.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange"> {
  value: number;
  label?: string;
  className?: string;
  onValueChange?: (value: number) => void;
  onCommit?: (value: number) => void;
}

export function Slider({ value, label, className, class: classValue, onValueChange, onCommit, onInput, ...attrs }: SliderProps) {
  // compat remaps onChange to input; capture keeps the native commit after onInput.
  return <input {...attrs} class={`cb-slider ${className ?? classValue ?? ""}`} type="range" value={value} aria-label={attrs["aria-label"] ?? label} aria-valuenow={value} onInput={event => {
    onValueChange?.(Number(event.currentTarget.value));
    if (typeof onInput === "function") onInput(event);
  }} onChangeCapture={event => onCommit?.(Number(event.currentTarget.value))} />;
}

export function Tooltip({ text, children }: { text: string; children: ComponentChildren }) {
  const id = useId();
  const [visible, setVisible] = useState(false);
  return <span class="cb-tooltip-anchor" aria-describedby={visible ? id : undefined} onMouseEnter={() => setVisible(true)} onMouseLeave={() => setVisible(false)} onFocusIn={() => setVisible(true)} onFocusOut={() => setVisible(false)}>
    {children}{visible && <span class="cb-tooltip" role="tooltip" id={id}>{text}</span>}
  </span>;
}
