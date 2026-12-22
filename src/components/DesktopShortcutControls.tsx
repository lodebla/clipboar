import { h } from "preact";
import ShortcutRecorder from "./ShortcutRecorder";
import type { DesktopSurfaceSettings } from "../shared/desktop-settings";
import { QUICK_PASTE_SHORTCUT_ACTIONS } from "../shared/quick-paste";
import "./DesktopShortcutControls.css";

type ShortcutName = keyof DesktopSurfaceSettings["shortcuts"];

interface DesktopShortcutControlsProps {
  bindings: DesktopSurfaceSettings["shortcuts"];
  disabled?: boolean;
  unavailable?: readonly string[];
  onUpdate?: (name: ShortcutName, accelerator: string) => void;
}

const labels = {
  editButton: (label: string) => `Modifica scorciatoia: ${label}`,
  fieldLabel: (label: string) => `Scorciatoia: ${label}`,
  recordingPlaceholder: "Premi i tasti…",
  recordingTitle: "Premi la nuova combinazione; Esc per annullare",
  modifierRequired: "Includi almeno un tasto modificatore (Ctrl, Alt o Maiusc).",
  duplicate: (accelerator: string, label: string) =>
    `“${accelerator}” è già usata da “${label}”.`,
  readonlyInfo:
    "Le scorciatoie si configurano nelle impostazioni dell'estensione del browser.",
};

export default function DesktopShortcutControls({
  bindings,
  disabled = false,
  unavailable,
  onUpdate,
}: DesktopShortcutControlsProps) {
  const shortcuts = [
    {
      name: "toggleTooltip",
      label: "Apri/chiudi Tooltip",
      key: bindings.toggleTooltip,
    },
    {
      name: "toggleArmory",
      label: "Apri/chiudi Quick Armory",
      key: bindings.toggleArmory,
    },
    {
      name: "pauseWatcher",
      label: "Pausa/riprendi cattura appunti",
      key: bindings.pauseWatcher,
    },
  ];
  const quickShortcuts = QUICK_PASTE_SHORTCUT_ACTIONS.map((name, index) => ({
    name,
    label: `Incolla elemento ${index + 1}`,
    key: bindings[name],
  }));

  function update(name: string, accelerator: string): void {
    if (
      name === "toggleTooltip" ||
      name === "toggleArmory" ||
      name === "pauseWatcher" ||
      QUICK_PASTE_SHORTCUT_ACTIONS.includes(
        name as (typeof QUICK_PASTE_SHORTCUT_ACTIONS)[number],
      )
    ) {
      onUpdate?.(name as ShortcutName, accelerator);
    }
  }

  return (
    <div class="desktop-shortcut-controls">
      <ShortcutRecorder
        shortcuts={shortcuts}
        labels={labels}
        mode="desktop"
        disabled={disabled}
        onUpdate={update}
      />
      <details class="desktop-shortcut-controls__quick">
        <summary>Incolla rapido</summary>
        <p class="desktop-shortcut-controls__help">
          Slot assegnati Quick Armory oppure ultimi elementi copiati, senza priorità ai preferiti.
          Gli slot vuoti non eseguono azioni.
        </p>
        <ShortcutRecorder
          shortcuts={quickShortcuts}
          labels={labels}
          unavailable={unavailable}
          mode="desktop"
          disabled={disabled}
          onUpdate={update}
        />
      </details>
    </div>
  );
}
