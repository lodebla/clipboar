import { h } from "preact";
import { IconX } from "@tabler/icons-preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type {
  ArmoryPlacement,
  DesktopSurfaceSettings,
  SharedSettings,
} from "../shared/desktop-settings";
import type { ArmoryMode } from "../shared/quick-armory";
import { THEME_NAMES, themes } from "../themes";
import { Select, type SelectOption } from "../../src-bex/ui/Select";
import {
  SegmentedControl,
  type SegmentedOption,
} from "../../src-bex/ui/SegmentedControl";

/**
 * Inline quick-settings drawer for the desktop Tooltip. It exposes only the
 * operational settings; everything else lives in the full
 * Settings window. Opening or using the drawer never touches the TargetLease:
 * it is part of the Tooltip window, so focus stays inside the overlay.
 */
export interface QuickSettingsDrawerProps {
  shared: SharedSettings;
  closing: boolean;
  surface: DesktopSurfaceSettings;
  onUpdateShared(patch: Partial<SharedSettings>): Promise<void>;
  onUpdateSurface(patch: Partial<DesktopSurfaceSettings>): Promise<void>;
  onOpenSettings(): void;
  onClose(): void;
}

const ARMORY_MODES: SelectOption<ArmoryMode>[] = [
  {
    value: "chronological",
    label: "Cronologica",
    description: "Mostra prima le clip aggiunte di recente",
  },
  {
    value: "assigned",
    label: "Slot assegnati",
    description: "Mostra solo le clip fissate negli slot",
  },
  {
    value: "mixed",
    label: "Mista",
    description: "Unisce slot assegnati e cronologia recente",
  },
];

const ARMORY_PLACEMENTS: SelectOption<ArmoryPlacement>[] = [
  {
    value: "bottom-center",
    label: "In basso al centro",
    description: "Ancorata al bordo inferiore dello schermo",
  },
  {
    value: "near-caret",
    label: "Vicino al cursore di testo",
    description: "Accanto al campo di testo attivo",
  },
  {
    value: "screen-center",
    label: "Centro dello schermo",
    description: "Posizionata al centro dello schermo",
  },
];

const DATE_FORMATS: SegmentedOption<SharedSettings["dateFormat"]>[] = [
  { value: "relative", label: "Relativa" },
  { value: "absolute", label: "Assoluta" },
];

const ARMORY_SIZES: SegmentedOption<SharedSettings["armorySize"]>[] = [
  { value: "standard", label: "Standard" },
  { value: "large", label: "Grande" },
];

const THEME_OPTIONS: SelectOption<SharedSettings["themeName"]>[] =
  THEME_NAMES.map((name) => ({
    value: name,
    label: themes[name].label,
    description: themes[name].colorScheme === "dark" ? "Tema scuro" : "Tema chiaro",
    swatch: themes[name]["--cb-primary"],
  }));

export const MAX_PASTE_DELAY_MS = 2000;

function clampInteger(value: string, min: number, max: number): number | null {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.min(Math.max(parsed, min), max);
}

export function QuickSettingsDrawer(props: QuickSettingsDrawerProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!props.closing) closeRef.current?.focus({ preventScroll: true });
  }, [props.closing]);

  const savedTimer = useRef<number | undefined>(undefined);
  const lastSaved = useRef<Element | null>(null);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);
  const save = (
    control: HTMLInputElement | HTMLButtonElement,
    previous: string | boolean,
    request: Promise<void>,
  ) => {
    const inputControl = control instanceof HTMLInputElement;
    const segmentedGroup = inputControl
      ? null
      : control.closest<HTMLElement>(".cb-segmented");
    const pendingTarget = segmentedGroup ?? control;
    if (inputControl) control.disabled = true;
    else pendingTarget.setAttribute("aria-disabled", "true");
    void request.then(
      () => {
        window.clearTimeout(savedTimer.current);
        lastSaved.current?.removeAttribute("data-saved");
        const row = control.closest(".desktop-drawer__row");
        row?.setAttribute("data-saved", "true");
        lastSaved.current = row;
        savedTimer.current = window.setTimeout(() => {
          row?.removeAttribute("data-saved");
          if (lastSaved.current === row) lastSaved.current = null;
        }, 1500);
      },
      () => {
        if (inputControl && control.type === "checkbox")
          control.checked = previous as boolean;
        else if (inputControl) control.value = previous as string;
      },
    ).finally(() => {
      if (inputControl) control.disabled = false;
      else pendingTarget.removeAttribute("aria-disabled");
    });
  };
  const { shared, surface } = props;
  const retain = surface.armoryRetainConfirmedItemInClipboard;
  return (
    <aside
      class="desktop-drawer"
      data-closing={props.closing || undefined}
      role="dialog"
      aria-modal={props.closing ? undefined : "true"}
      aria-hidden={props.closing || undefined}
      inert={props.closing}
      aria-label="Impostazioni rapide"
      onKeyDown={(event) => {
        if (event.key !== "Tab" || event.defaultPrevented) return;
        const from = event.shiftKey ? closeRef.current : settingsRef.current;
        const to = event.shiftKey ? settingsRef.current : closeRef.current;
        if (event.target === from) {
          event.preventDefault();
          to?.focus();
        }
      }}
    >
      <header class="desktop-drawer__header">
        <strong>Impostazioni rapide</strong>
        <button
          type="button"
          class="desktop-icon-button"
          ref={closeRef}
          aria-label="Chiudi impostazioni rapide"
          onClick={props.onClose}
        >
          <IconX aria-hidden="true" size={16} stroke={1.75} />
        </button>
      </header>

      <label class="desktop-drawer__row">
        <input
          type="checkbox"
          checked={surface.autoPasteEnabled}
          onChange={(event) => save(event.currentTarget, surface.autoPasteEnabled,
            props.onUpdateSurface({ autoPasteEnabled: event.currentTarget.checked }))}
        />
        <span>Incolla automaticamente nella destinazione</span>
      </label>

      <label class="desktop-drawer__row">
        <span>Ritardo incolla (ms)</span>
        <input
          type="number"
          min={0}
          max={MAX_PASTE_DELAY_MS}
          step={10}
          aria-label="Ritardo incolla in millisecondi"
          value={surface.pasteDelayMs}
          onChange={(event) => {
            const value = clampInteger(event.currentTarget.value, 0, MAX_PASTE_DELAY_MS);
            if (value !== null)
              save(event.currentTarget, String(surface.pasteDelayMs),
                props.onUpdateSurface({ pasteDelayMs: value }));
          }}
        />
      </label>

      <label class="desktop-drawer__row">
        <input
          type="checkbox"
          checked={surface.watcherPaused}
          onChange={(event) => save(event.currentTarget, surface.watcherPaused,
            props.onUpdateSurface({ watcherPaused: event.currentTarget.checked }))}
        />
        <span>Metti in pausa la cattura degli appunti</span>
      </label>

      {/* Composite controls (radiogroups, menu buttons) name themselves; a
          wrapping <label> would relabel their first button and turn a click
          on the row into a click on that segment. */}
      <div class="desktop-drawer__row">
        <span>Densità Tooltip</span>
        <SegmentedControl
          aria-label="Densità Tooltip"
          value={shared.tooltipDensity}
          options={[
            { value: "compact", label: "Compatta" },
            { value: "detailed", label: "Dettagliata" },
            { value: "cards", label: "Schede" },
          ]}
          onChange={(value, control) =>
            save(control, shared.tooltipDensity, props.onUpdateShared({ tooltipDensity: value }))
          }
        />
      </div>
      <div class="desktop-drawer__row">
        <span>Formato data</span>
        <SegmentedControl
          aria-label="Formato data"
          data-testid="date-format"
          value={shared.dateFormat}
          options={DATE_FORMATS}
          onChange={(value, control) =>
            save(control, shared.dateFormat, props.onUpdateShared({ dateFormat: value }))
          }
        />
      </div>

      <div class="desktop-drawer__row">
        <span>Tema</span>
        <Select
          aria-label="Tema"
          value={shared.themeName}
          options={THEME_OPTIONS}
          onChange={(value, control) =>
            save(control, shared.themeName, props.onUpdateShared({ themeName: value }))
          }
        />
      </div>

      <fieldset class="desktop-drawer__group">
        <legend>Quick Armory</legend>
        <div class="desktop-drawer__row">
          <span>Modalità</span>
          <Select
            aria-label="Modalità Quick Armory"
            value={shared.armoryMode}
            options={ARMORY_MODES}
            onChange={(value, control) =>
              save(control, shared.armoryMode, props.onUpdateShared({ armoryMode: value }))
            }
          />
        </div>
        <label class="desktop-drawer__row">
          <span>Clip cronologiche</span>
          <input
            type="number"
            min={1}
            max={20}
            aria-label="Numero di clip Quick Armory"
            value={shared.armoryHistoryLimit}
            onChange={(event) => {
              const value = clampInteger(event.currentTarget.value, 1, 20);
              if (value !== null)
                save(event.currentTarget, String(shared.armoryHistoryLimit),
                  props.onUpdateShared({ armoryHistoryLimit: value }));
            }}
          />
        </label>
        <div class="desktop-drawer__row">
          <span>Dimensione</span>
          <SegmentedControl
            aria-label="Dimensione Quick Armory"
            data-testid="armory-size"
            value={shared.armorySize}
            options={ARMORY_SIZES}
            onChange={(value, control) =>
              save(control, shared.armorySize, props.onUpdateShared({ armorySize: value }))
            }
          />
        </div>
        <div class="desktop-drawer__row">
          <span>Posizione</span>
          <Select
            aria-label="Posizione Quick Armory"
            value={surface.armoryPlacement}
            options={ARMORY_PLACEMENTS}
            onChange={(value, control) =>
              save(control, surface.armoryPlacement, props.onUpdateSurface({ armoryPlacement: value }))
            }
          />
        </div>
        <label class="desktop-drawer__row desktop-drawer__row--stacked">
          <span class="desktop-drawer__inline">
            <input
              type="checkbox"
              checked={retain}
              onChange={(event) => save(event.currentTarget, retain,
                props.onUpdateSurface({
                  armoryRetainConfirmedItemInClipboard: event.currentTarget.checked,
                }))}
            />
            <span>Mantieni negli appunti la clip confermata</span>
          </span>
          <small data-testid="armory-retain-description">
            {retain
              ? "La clip confermata resta disponibile per un Ctrl+V manuale successivo."
              : "Dopo l'incolla viene ripristinato il contenuto precedente degli appunti: la clip confermata non resta disponibile per un Ctrl+V successivo."}
          </small>
        </label>
      </fieldset>

      <button
        type="button"
        ref={settingsRef}
        class="desktop-drawer__link"
        onClick={props.onOpenSettings}
      >
        Apri impostazioni complete
      </button>
    </aside>
  );
}
