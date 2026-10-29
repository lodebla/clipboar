import { h, type JSX } from "preact";
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { IconPencil } from "@tabler/icons-preact";
import { Button } from "../../src-bex/ui/controls";
import "./ShortcutRecorder.css";

export interface ShortcutEntry {
  name: string;
  label: string;
  key: string;
}

export interface ShortcutRecorderLabels {
  editButton: (label: string) => string;
  fieldLabel: (label: string) => string;
  recordingPlaceholder: string;
  recordingTitle: string;
  modifierRequired: string;
  duplicate: (shortcut: string, label: string) => string;
  readonlyInfo: string;
}

export interface ShortcutRecorderProps {
  shortcuts: ShortcutEntry[];
  readonly?: boolean;
  disabled?: boolean;
  mode?: "browser" | "desktop";
  labels?: Partial<ShortcutRecorderLabels>;
  unavailable?: readonly string[];
  onUpdate?: (name: string, shortcut: string) => void;
}

const DEFAULT_LABELS: ShortcutRecorderLabels = {
  editButton: (label) => `Modifica scorciatoia: ${label}`,
  fieldLabel: (label) => `Scorciatoia per ${label}`,
  recordingPlaceholder: "Premi la scorciatoia…",
  recordingTitle: "Premi la nuova combinazione di tasti. Premi Esc per annullare.",
  modifierRequired: "Includi almeno un tasto modificatore (Ctrl, Alt o Maiusc).",
  duplicate: (shortcut, label) => `"${shortcut}" è già assegnata a "${label}".`,
  readonlyInfo: "Firefox gestisce le scorciatoie. Per configurarle, apri le impostazioni delle estensioni del browser.",
};

const NUMPAD_KEYS: Record<string, string> = {
  NumpadDecimal: "numdec",
  NumpadAdd: "numadd",
  NumpadSubtract: "numsub",
  NumpadMultiply: "nummult",
  NumpadDivide: "numdiv",
};
const DESKTOP_KEYS: Record<string, string> = {
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  "+": "Plus",
};

function normalizeKey(key: string, code: string, desktop: boolean): string {
  if (desktop) {
    if (/^Numpad[0-9]$/.test(code)) return `num${code.slice(-1)}`;
    if (NUMPAD_KEYS[code]) return NUMPAD_KEYS[code];
  }
  if (key === " " || code === "Space") return "Space";
  if (!desktop) return key.length === 1 ? key.toUpperCase() : key;
  return DESKTOP_KEYS[key] ?? (key.length === 1 ? key.toUpperCase() : key);
}

interface PendingFocus {
  row: HTMLElement;
  editButton: HTMLButtonElement;
  input: HTMLInputElement;
  allowDetachedInputFallback: boolean;
}

export default function ShortcutRecorder({
  shortcuts,
  readonly = false,
  disabled = false,
  mode = "browser",
  labels: customLabels,
  unavailable,
  onUpdate,
}: ShortcutRecorderProps) {
  const [editingShortcut, setEditingShortcut] = useState<string | null>(null);
  const editingName = useRef<string | null>(null);
  const [pendingShortcut, setPendingShortcut] = useState("");
  const [error, setError] = useState("");
  const shortcutInput = useRef<HTMLInputElement>(null);
  const pendingFocus = useRef<PendingFocus | null>(null);
  const cancelledFocus = useRef<HTMLButtonElement | null>(null);
  const errorId = `shortcut-recorder-error-${useId()}`;
  const labels = { ...DEFAULT_LABELS, ...customLabels };

  function changeEditing(name: string | null) {
    editingName.current = name;
    setEditingShortcut(name);
  }

  function startEditing(name: string) {
    if (disabled || readonly) return;
    pendingFocus.current = null;
    cancelledFocus.current = null;
    changeEditing(name);
    setPendingShortcut("");
    setError("");
  }

  function cancelEditing(input: HTMLInputElement) {
    cancelledFocus.current = input.closest(".shortcut-input-wrapper")?.querySelector<HTMLButtonElement>(".edit-btn") ?? null;
    pendingFocus.current = null;
    changeEditing(null);
    setPendingShortcut("");
    setError("");
  }

  function restoreFocusAfterSave() {
    const pending = pendingFocus.current;
    if (!pending) return;
    if (!pending.row.isConnected || !pending.editButton.isConnected) {
      pendingFocus.current = null;
      return;
    }
    const activeElement = pending.row.ownerDocument.activeElement;
    const focusStayedOnRow = activeElement === pending.row;
    const inputWasDetached = pending.allowDetachedInputFallback &&
      (activeElement === pending.row.ownerDocument.body || (activeElement === pending.input && !pending.input.isConnected));
    if (!focusStayedOnRow && !inputWasDetached) {
      pendingFocus.current = null;
      return;
    }
    pending.allowDetachedInputFallback = false;
    if (disabled) {
      if (!focusStayedOnRow) pending.row.focus({ preventScroll: true });
      return;
    }
    pending.editButton.focus({ preventScroll: true });
    pendingFocus.current = null;
  }

  useLayoutEffect(() => {
    if (editingShortcut) {
      shortcutInput.current?.focus();
      return;
    }
    const editButton = cancelledFocus.current;
    if (editButton) {
      cancelledFocus.current = null;
      if (editButton.isConnected && !editButton.disabled) editButton.focus();
    } else restoreFocusAfterSave();
  }, [editingShortcut]);

  useLayoutEffect(() => {
    if (!disabled) restoreFocusAfterSave();
  }, [disabled]);

  useLayoutEffect(() => () => {
    pendingFocus.current = null;
    cancelledFocus.current = null;
  }, []);

  function onKeydown(event: JSX.TargetedKeyboardEvent<HTMLInputElement>) {
    event.stopPropagation();
    if (event.key === "Escape" && editingName.current) {
      event.preventDefault();
      cancelEditing(event.currentTarget);
      return;
    }
    event.preventDefault();
    if (!editingName.current || disabled || readonly) return;

    const parts: string[] = [];
    if (event.ctrlKey) parts.push(mode === "desktop" ? "CommandOrControl" : "Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    if (event.metaKey) parts.push("Meta");
    if (["Control", "Alt", "Shift", "Meta", "OS"].includes(event.key)) return;
    if (parts.length === 0) {
      setError(labels.modifierRequired);
      return;
    }

    parts.push(normalizeKey(event.key, event.code, mode === "desktop"));
    const combo = parts.join("+");
    setPendingShortcut(combo);
    const duplicate = shortcuts.find((shortcut) => shortcut.name !== editingName.current && shortcut.key === combo);
    if (duplicate) {
      setError(labels.duplicate(combo, duplicate.label));
      return;
    }

    const name = editingName.current;
    const input = event.currentTarget;
    const row = input.closest<HTMLElement>(".shortcut-row");
    const editButton = input.closest(".shortcut-input-wrapper")?.querySelector<HTMLButtonElement>(".edit-btn");
    pendingFocus.current = row && editButton ? { row, editButton, input, allowDetachedInputFallback: true } : null;
    changeEditing(null);
    setPendingShortcut("");
    setError("");
    onUpdate?.(name, combo);
  }

  function onBlur(name: string) {
    if (editingName.current !== name) return;
    changeEditing(null);
    setPendingShortcut("");
  }

  return (
    <div className="shortcut-recorder">
      {shortcuts.map((shortcut) => (
        <div key={shortcut.name} className="shortcut-row" data-shortcut-name={shortcut.name} role="group" aria-label={labels.fieldLabel(shortcut.label)} tabIndex={-1}>
          <span className="shortcut-caption">{shortcut.label}</span>
          {unavailable?.includes(shortcut.name) && <span className="shortcut-unavailable" role="status">Non disponibile: combinazione già in uso.</span>}
          <div className="shortcut-input-wrapper">
            {editingShortcut === shortcut.name ? (
              <input
                ref={shortcutInput}
                value={pendingShortcut}
                placeholder={labels.recordingPlaceholder}
                title={labels.recordingTitle}
                aria-label={labels.fieldLabel(shortcut.label)}
                aria-describedby={error ? errorId : undefined}
                disabled={disabled || readonly}
                className="shortcut-input recording"
                onKeyDown={onKeydown}
                onBlur={() => onBlur(shortcut.name)}
              />
            ) : <span className="shortcut-key">{shortcut.key}</span>}
            {!readonly && (
              <Button type="button" variant="ghost" className="edit-btn cb-focus-ring" aria-label={labels.editButton(shortcut.label)} title={labels.editButton(shortcut.label)} disabled={disabled} onClick={() => startEditing(shortcut.name)}>
                <IconPencil size={17} stroke={1.75} aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      ))}
      {error && <div id={errorId} className="shortcut-error" role="alert">{error}</div>}
      {readonly && <div className="shortcut-info">{labels.readonlyInfo}</div>}
    </div>
  );
}
