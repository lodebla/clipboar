import { IconCheck, IconPin } from "@tabler/icons-preact";
import { h, type JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Button, TextField, Toggle } from "../../src-bex/ui/controls";
import { confirmAction } from "../desktop-bridge/confirm";
import CategoryRuleEditor from "../components/CategoryRuleEditor";
import DesktopBrowserPairing from "../components/DesktopBrowserPairing";
import DesktopIgnoredApps from "../components/DesktopIgnoredApps";
import DesktopSecurity from "../components/DesktopSecurity";
import DesktopShortcutControls from "../components/DesktopShortcutControls";
import ThemePicker from "../components/ThemePicker";
import SettingsSelect from "../components/settings/SettingsSelect";
import SettingsSegmented from "../components/settings/SettingsSegmented";
import { useDesktopTheme } from "../composables/useDesktopTheme";
import { navigate } from "../router";
import type {
  DesktopSurfaceSettings,
  SharedSettings,
} from "../shared/desktop-settings";
import { formatAbsoluteDate, formatRelativeTime } from "../shared/history-date";
import { historyUndo, type HistoryUndo } from "../shared/history-repository";
import type { DesktopPairingState } from "../shared/pairing-contracts";
import type { QuickSlotView } from "../shared/quick-armory";
import { QUICK_SLOT_NUMBERS, type QuickSlotNumber } from "../shared/quick-slots";
import type { SurfaceSyncStatus } from "../shared/surface-client";
import type { ClipboardType } from "../shared/types";
import type {
  CryptoStatusSnapshot,
  DesktopOnboardingState,
} from "../types/desktop-bridge";
import "./DesktopSettingsPage.css";

type ShortcutKey = keyof DesktopSurfaceSettings["shortcuts"];
type SlotChoice = { label: string; value: string };

interface NumericSettingFieldProps {
  value: number;
  label: string;
  min: number;
  max?: number;
  onCommit: (value: number) => void;
}

function NumericSettingField({ value, onCommit, ...props }: NumericSettingFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const dirty = useRef(false);
  const commit = (event: JSX.TargetedEvent<HTMLInputElement>) => {
    if (!dirty.current) return;
    const next = Number(event.currentTarget.value);
    dirty.current = false;
    setDraft(null);
    onCommit(next);
  };
  return <TextField
    {...props}
    type="number"
    value={draft ?? value}
    onValueChange={text => {
      dirty.current = true;
      setDraft(text);
    }}
    // compat maps onChange to input; capture preserves the native commit event.
    onChangeCapture={commit}
    onBlur={commit}
  />;
}

interface SettingsState {
  shared: SharedSettings | null;
  surface: DesktopSurfaceSettings | null;
  shortcutSaving: boolean;
  themeSaving: boolean;
  crypto: CryptoStatusSnapshot | null;
  cryptoStatusFailed: boolean;
  sync: SurfaceSyncStatus;
  slots: QuickSlotView[];
  slotThumbnails: Record<string, string>;
  onboarding: DesktopOnboardingState | null;
  recent: SlotChoice[];
  diagnostics: Record<string, unknown> | null;
  error: string | null;
  notice: string | null;
  saved: boolean;
  clearUndo: HistoryUndo | null;
}

const slotTypeLabels: Record<ClipboardType, string> = {
  text: "Testo",
  link: "Link",
  code: "Codice",
  image: "Immagine",
  file: "File",
};
const densityOptions = [
  {
    label: "Compatta",
    value: "compact",
    description: "Mostra solo le informazioni essenziali.",
  },
  {
    label: "Dettagliata",
    value: "detailed",
    description: "Include anteprime e dettagli aggiuntivi.",
  },
  {
    label: "Schede",
    value: "cards",
    description: "Anteprime grandi e informazioni organizzate.",
  },
];
const multiPasteSeparatorOptions = [
  { label: "A capo", value: "newline" },
  { label: "Spazio", value: "space" },
  { label: "Nessuno", value: "none" },
];
const armoryModeOptions = [
  {
    label: "Cronologica",
    value: "chronological",
    description: "Mostra le clip recenti in ordine cronologico.",
  },
  {
    label: "Slot assegnati",
    value: "assigned",
    description: "Mostra solo le clip assegnate agli slot.",
  },
  {
    label: "Mista",
    value: "mixed",
    description: "Alterna gli slot assegnati e le clip recenti.",
  },
];
const dateFormatExampleNow = Date.now();
const dateFormatOptions = [
  {
    label: "Relativa",
    value: "relative",
    description: `Esempio: ${formatRelativeTime(
      dateFormatExampleNow - 2 * 60_000,
      dateFormatExampleNow,
    )}.`,
  },
  {
    label: "Assoluta",
    value: "absolute",
    description: `Esempio: ${formatAbsoluteDate(
      new Date(2026, 9, 6, 17, 38).getTime(),
    )}.`,
  },
];
const armorySizeOptions = [
  {
    label: "Standard",
    value: "standard",
    description: "Mostra tre clip alla volta.",
  },
  {
    label: "Grande",
    value: "large",
    description: "Mostra cinque clip alla volta.",
  },
];
const armoryPlacementOptions = [
  {
    label: "In basso al centro",
    value: "bottom-center",
    description: "Allinea il Quick Armory al bordo inferiore dello schermo.",
  },
  {
    label: "Vicino al cursore di testo",
    value: "near-caret",
    description: "Mostra il Quick Armory vicino al cursore attivo.",
  },
  {
    label: "Centro dello schermo",
    value: "screen-center",
    description: "Posiziona il Quick Armory al centro dello schermo.",
  },
];
const tooltipPlacementOptions = [
  {
    label: "Centro del monitor attivo",
    value: "active-monitor-center",
    description: "Centra il Tooltip sul monitor attivo.",
  },
  {
    label: "Vicino al cursore di testo",
    value: "near-caret",
    description: "Mostra il Tooltip vicino al cursore attivo.",
  },
  {
    label: "Ultima posizione",
    value: "last-position",
    description: "Riprende l'ultima posizione scelta.",
  },
];
const SYNC_LABELS: Record<SurfaceSyncStatus, string> = {
  offline: "non in linea (il browser non è collegato)",
  connecting: "connessione in corso",
  live: "attiva",
  error: "errore",
};
const PASTE_STATUS_LABELS: Record<string, string> = {
  confirmed: "confermato",
  "injected-unverified": "incollato (non verificato)",
  "copied-only": "solo copiato",
  "target-stale": "destinazione non più disponibile",
  "permission-denied": "permesso negato",
  unsupported: "non supportato",
};

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * Desktop Settings reads and writes only through `window.clipboardDesktop`.
 * Shared settings, surface preferences, and redacted diagnostics remain owned
 * by the desktop authority. Security stays reachable while the profile is locked.
 */
export default function DesktopSettingsPage() {
  const [state, setState] = useState<SettingsState>({
    shared: null,
    surface: null,
    shortcutSaving: false,
    themeSaving: false,
    crypto: null,
    cryptoStatusFailed: false,
    sync: "offline",
    slots: [],
    slotThumbnails: {},
    onboarding: null,
    recent: [],
    diagnostics: null,
    error: null,
    notice: null,
    saved: false,
    clearUndo: null,
  });
  // Async bridge callbacks always read the latest state, including changes
  // queued before Preact has rendered the next frame.
  const currentState = useRef(state);
  const active = useRef(true);
  const requests = useRef({
    load: 0,
    slots: 0,
    choices: 0,
    onboarding: 0,
    sharedSaveSequence: 0,
    pendingSharedSaves: 0,
  });
  const savedTimer = useRef<number | undefined>();
  const importInput = useRef<HTMLInputElement>(null);
  const dataHeading = useRef<HTMLHeadingElement>(null);
  const noticeRef = useRef<HTMLParagraphElement>(null);

  function update(patch: Partial<SettingsState>): void {
    if (!active.current) return;
    currentState.current = { ...currentState.current, ...patch };
    setState(currentState.current);
  }

  const {
    shared,
    surface,
    crypto,
    cryptoStatusFailed,
    shortcutSaving,
    themeSaving,
    onboarding,
    recent,
    slots,
    slotThumbnails,
    diagnostics,
    error,
    notice,
    saved,
    clearUndo,
  } = state;
  useDesktopTheme(shared);

  const shortcutDiagnostics = diagnostics?.shortcuts;
  const conflicts =
    shortcutDiagnostics &&
    typeof shortcutDiagnostics === "object" &&
    "conflicts" in shortcutDiagnostics
      ? shortcutDiagnostics.conflicts
      : undefined;
  const shortcutConflicts = Array.isArray(conflicts)
    ? conflicts.filter(
        (conflict: unknown): conflict is { action: string; accelerator: string } =>
          conflict !== null &&
          typeof conflict === "object" &&
          "action" in conflict &&
          typeof conflict.action === "string" &&
          "accelerator" in conflict &&
          typeof conflict.accelerator === "string",
      )
    : [];
  const watcher = diagnostics?.watcher;
  const watcherState =
    watcher && typeof watcher === "object" ? watcher : null;
  const watcherRunning =
    watcherState && "running" in watcherState && watcherState.running === true;
  const watcherError =
    watcherState &&
    "lastErrorCode" in watcherState &&
    typeof watcherState.lastErrorCode === "string"
      ? watcherState.lastErrorCode
      : "";
  const watcherLabel = !watcherState
    ? "non disponibile"
    : surface?.watcherPaused
      ? "in pausa"
      : `${watcherRunning ? "attiva" : "ferma"}${
          watcherError ? ` (ultimo errore: ${watcherError})` : ""
        }`;
  const events = diagnostics?.events;
  const lastPaste = Array.isArray(events)
    ? [...events].reverse().find(
        (event: unknown): event is Record<string, unknown> =>
          event !== null &&
          typeof event === "object" &&
          "code" in event &&
          event.code === "paste",
      )
    : undefined;
  const pasteStatus = lastPaste
    ? (PASTE_STATUS_LABELS[String(lastPaste.status)] ?? String(lastPaste.status))
    : "nessuno";
  const lastPasteLabel = lastPaste?.diagnosticCode
    ? `${pasteStatus} (${lastPaste.diagnosticCode})`
    : pasteStatus;

  function pulseSaved(): void {
    window.clearTimeout(savedTimer.current);
    update({ saved: true });
    savedTimer.current = window.setTimeout(() => update({ saved: false }), 1500);
  }

  function slotLabel(view: QuickSlotView | undefined): string {
    if (!view) return "Libero";
    if (view.item.type === "image") return "Immagine";
    return `${slotTypeLabels[view.item.type]}: ${view.item.preview.trim() || "Anteprima non disponibile"}`;
  }

  async function setSlots(next: QuickSlotView[]): Promise<void> {
    if (!active.current) return;
    const request = ++requests.current.slots;
    update({ slots: next });
    const results = await Promise.all(
      next
        .filter(({ item }) => item.type === "image")
        .map(async ({ item }) => {
          const response = await window.clipboardDesktop
            .getThumbnail(item.id)
            .catch(() => null);
          return [item.id, response?.thumbnail?.dataUrl] as const;
        }),
    );
    if (!active.current || request !== requests.current.slots) return;
    update({
      slotThumbnails: Object.fromEntries(
        results.filter(
          (result): result is readonly [string, string] => Boolean(result[1]),
        ),
      ),
    });
  }

  /** A bounded, summary-only page; no clip originals are fetched for a picker. */
  async function slotChoices(query: string): Promise<SlotChoice[]> {
    const page = await window.clipboardDesktop.queryHistory({
      clientId: "desktop-settings",
      token: Date.now(),
      query,
      category: "all",
      filters: {
        date: "all",
        pin: "all",
        source: "all",
        language: "",
        app: "",
        format: "",
      },
      offset: 0,
      limit: 30,
    });
    return page.items.map((item) => ({
      value: item.id,
      label:
        item.type === "image"
          ? "Immagine"
          : `${slotTypeLabels[item.type]}: ${item.preview.slice(0, 60)}`,
    }));
  }

  function filterSlotChoices(query: string): void {
    const request = ++requests.current.choices;
    void slotChoices(query.trim()).then(
      (choices) => {
        if (active.current && request === requests.current.choices)
          update({ recent: choices });
      },
      () => undefined,
    );
  }

  async function load(): Promise<void> {
    if (!active.current) return;
    const desktop = window.clipboardDesktop;
    const request = ++requests.current.load;
    const sharedSequence = requests.current.sharedSaveSequence;
    const slotRequest = ++requests.current.slots;
    const choiceRequest = ++requests.current.choices;
    update({ cryptoStatusFailed: false });
    const current = () => active.current && request === requests.current.load;
    const lockedMessage =
      "Il profilo è bloccato: sbloccalo per vedere le altre impostazioni.";
    // Primary controls never wait for independent status or diagnostics calls.
    void desktop.getCryptoStatus().then(
      (next) => {
        if (!current()) return;
        update({ crypto: next });
        if (
          next.locked &&
          currentState.current.shared === null &&
          currentState.current.error !== null
        )
          update({ error: lockedMessage });
      },
      () => {
        if (current()) update({ crypto: null, cryptoStatusFailed: true });
      },
    );
    void desktop.getSyncStatus().then(
      (next) => {
        if (current()) update({ sync: next });
      },
      () => {
        if (current()) update({ sync: "offline" });
      },
    );
    void desktop.getDiagnostics().then(
      (next) => {
        if (current()) update({ diagnostics: next });
      },
      () => {
        if (current()) update({ diagnostics: null });
      },
    );
    try {
      const [nextShared, nextSurface] = await Promise.all([
        desktop.getSharedSettings(),
        desktop.getDesktopSettings(),
      ]);
      if (!current()) return;
      // A settings invalidation or older save response cannot roll back a
      // newer local shared-setting edit while its commit is pending.
      if (
        requests.current.pendingSharedSaves === 0 &&
        sharedSequence === requests.current.sharedSaveSequence
      )
        update({ shared: nextShared });
      update({ surface: nextSurface, error: null });
      // Slot thumbnails and remote choices are independent of one another and
      // of the usable form. Their own generations reject stale replies.
      void desktop.getQuickSlots().then(
        (next) => {
          if (current() && slotRequest === requests.current.slots)
            return setSlots(next);
        },
        () => undefined,
      );
      void slotChoices("").then(
        (next) => {
          if (current() && choiceRequest === requests.current.choices)
            update({ recent: next });
        },
        () => undefined,
      );
    } catch {
      if (!current()) return;
      update({
        shared: null,
        surface: null,
        slots: [],
        slotThumbnails: {},
        recent: [],
        error:
          currentState.current.crypto?.locked === true
            ? lockedMessage
            : "Impossibile caricare le impostazioni.",
      });
    }
  }

  /** A Settings pairing completes a postponed first-run pairing in the host. */
  function onPairingChange(pairing: DesktopPairingState): void {
    if (
      pairing.paired.length > 0 &&
      currentState.current.onboarding?.browserPairing === "postponed"
    ) {
      const request = ++requests.current.onboarding;
      void window.clipboardDesktop.getOnboardingState().then(
        (next) => {
          if (active.current && request === requests.current.onboarding)
            update({ onboarding: next });
        },
        () => undefined,
      );
    }
  }

  function showNotice(message: string): void {
    update({ error: null, notice: message, clearUndo: null });
  }

  function showError(message: string): void {
    update({ notice: null, error: message, clearUndo: null });
  }

  async function run(
    action: () => Promise<void>,
    success?: string,
    inlineSaved = false,
  ): Promise<void> {
    update({ error: null, notice: null, saved: false, clearUndo: null });
    try {
      await action();
      // Reloading after an action may itself report a locked-profile state.
      if (active.current && currentState.current.error === null) {
        update({ notice: success ?? null });
        if (inlineSaved) pulseSaved();
      }
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "";
      update({ notice: null });
      // Restore the authoritative state before explaining a refused mutation.
      await load();
      update({
        error: message.includes("SHORTCUT_CONFLICT")
          ? "Scorciatoia non disponibile: è usata da un'altra applicazione o duplicata."
          : message.includes("HISTORY_EXPORT_TOO_LARGE")
            ? "Cronologia troppo grande per un unico file di esportazione (limite 64 MB)."
            : "Operazione non riuscita.",
      });
    }
  }

  function saveShared(patch: Partial<SharedSettings>): Promise<void> {
    const sequence = ++requests.current.sharedSaveSequence;
    requests.current.pendingSharedSaves += 1;
    return run(
      async () => {
        try {
          const next = await window.clipboardDesktop.updateSharedSettings(patch);
          if (sequence === requests.current.sharedSaveSequence)
            update({ shared: next });
        } finally {
          // Decrement before run() reloads on failure, so that reload applies.
          requests.current.pendingSharedSaves -= 1;
        }
      },
      undefined,
      true,
    );
  }

  function editShared(patch: Partial<SharedSettings>): void {
    const previous = currentState.current.shared;
    if (previous) update({ shared: { ...previous, ...patch } });
  }

  function changeShared(patch: Partial<SharedSettings>): void {
    editShared(patch);
    void saveShared(patch);
  }

  async function saveTheme(themeName: SharedSettings["themeName"]): Promise<void> {
    if (currentState.current.themeSaving) return;
    update({ themeSaving: true });
    try {
      await saveShared({ themeName });
    } finally {
      update({ themeSaving: false });
    }
  }

  function saveSurface(patch: Partial<DesktopSurfaceSettings>): Promise<void> {
    return run(
      async () => {
        update({
          surface: await window.clipboardDesktop.updateDesktopSettings(patch),
        });
      },
      undefined,
      true,
    );
  }

  function editSurface(patch: Partial<DesktopSurfaceSettings>): void {
    const previous = currentState.current.surface;
    if (previous) update({ surface: { ...previous, ...patch } });
  }

  function changeSurface(patch: Partial<DesktopSurfaceSettings>): void {
    editSurface(patch);
    void saveSurface(patch);
  }

  async function saveShortcut(key: string, accelerator: string): Promise<void> {
    const previous = currentState.current.surface;
    if (
      !previous ||
      currentState.current.shortcutSaving ||
      !accelerator ||
      !Object.hasOwn(previous.shortcuts, key)
    )
      return;
    update({ shortcutSaving: true });
    try {
      await run(
        async () => {
          update({
            surface: await window.clipboardDesktop.updateDesktopSettings({
              shortcuts: { [key as ShortcutKey]: accelerator },
            } as Partial<DesktopSurfaceSettings>),
          });
          // Optional diagnostics cannot turn a committed shortcut into failure.
          const generation = requests.current.load;
          void window.clipboardDesktop.getDiagnostics().then(
            (next) => {
              if (active.current && generation === requests.current.load)
                update({ diagnostics: next });
            },
            () => undefined,
          );
        },
        "Scorciatoia aggiornata.",
        true,
      );
    } finally {
      update({ shortcutSaving: false });
    }
  }

  function assignSlot(slot: QuickSlotNumber, itemId: string | null): Promise<void> {
    if (!itemId) return Promise.resolve();
    return run(async () => {
      const result = await window.clipboardDesktop.assignQuickSlot(
        slot,
        itemId,
        true,
      );
      if (!result.success) throw new Error(result.error || "SLOT_FAILED");
      await setSlots(result.slots);
    }, `Slot ${slot} assegnato.`);
  }

  function removeSlot(slot: QuickSlotNumber): Promise<void> {
    return run(async () => {
      const result = await window.clipboardDesktop.removeQuickSlot(slot);
      if (!result.success) throw new Error(result.error || "SLOT_FAILED");
      await setSlots(result.slots);
    }, `Slot ${slot} liberato.`);
  }

  function exportDiagnostics(): Promise<void> {
    return run(async () => {
      download(
        "clipboard-manager-diagnostics.json",
        await window.clipboardDesktop.exportDiagnostics(),
      );
    }, "Diagnostica esportata (senza contenuti degli appunti).");
  }

  function exportHistory(): Promise<void> {
    return run(async () => {
      download(
        "clipboard-manager-history.json",
        await window.clipboardDesktop.exportHistory(),
      );
    }, "Cronologia esportata.");
  }

  async function importHistory(
    event: JSX.TargetedEvent<HTMLInputElement, Event>,
  ): Promise<void> {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    const text = await file.text();
    let summary = "";
    await run(async () => {
      const result = await window.clipboardDesktop.importHistory(text);
      summary = `Importate ${result.imported} clip (${result.skipped} scartate).`;
      await load();
    });
    if (currentState.current.error === null) update({ notice: summary });
  }

  useEffect(() => {
    if (!clearUndo) return;
    const timer = window.setTimeout(() => {
      if (currentState.current.clearUndo !== clearUndo) return;
      if (noticeRef.current?.contains(document.activeElement)) dataHeading.current?.focus();
      update({ clearUndo: null });
    }, clearUndo.expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [clearUndo]);

  async function clearHistory(): Promise<void> {
    if (
      !(await confirmAction(
        "Eliminare tutta la cronologia? L'operazione è annullabile per pochi secondi.",
      ))
    )
      return;
    let undo: HistoryUndo | null = null;
    await run(async () => {
      const mutation = await window.clipboardDesktop.clearHistory();
      await load();
      undo = historyUndo(mutation);
    }, "Cronologia svuotata.");
    if (!currentState.current.error && undo) update({ clearUndo: undo });
  }

  function undoClear(): Promise<void> {
    const undo = currentState.current.clearUndo;
    if (!undo) return Promise.resolve();
    dataHeading.current?.focus();
    if (undo.expiresAt <= Date.now()) {
      update({ clearUndo: null });
      return Promise.resolve();
    }
    return run(async () => {
      await window.clipboardDesktop.restoreDelete(undo.token);
      await load();
    }, "Cronologia ripristinata.");
  }

  async function resetSettings(): Promise<void> {
    if (!(await confirmAction("Ripristinare tutte le impostazioni ai valori predefiniti?")))
      return;
    return run(async () => {
      await window.clipboardDesktop.resetSettings();
      await load();
    }, "Impostazioni ripristinate.");
  }

  useEffect(() => {
    active.current = true;
    const desktop = window.clipboardDesktop;
    const onboardingRequest = ++requests.current.onboarding;
    void desktop.getOnboardingState().then(
      (next) => {
        if (!active.current || onboardingRequest !== requests.current.onboarding)
          return;
        update({ onboarding: next });
        if (next.active) navigate("/onboarding", { replace: true });
      },
      () => undefined,
    );
    void load();
    const unsubscribers = [
      desktop.onSettingsInvalidated(() => void load()),
      desktop.onLockStateChanged(() => void load()),
      desktop.onSyncStatusChanged((event) => update({ sync: event.status })),
      desktop.onQuickArmoryInvalidated(() => {
        const request = ++requests.current.slots;
        void desktop.getQuickSlots().then(
          (next) => {
            if (active.current && request === requests.current.slots)
              return setSlots(next);
          },
          () => undefined,
        );
      }),
    ];
    return () => {
      active.current = false;
      ++requests.current.load;
      ++requests.current.slots;
      ++requests.current.choices;
      ++requests.current.onboarding;
      for (const unsubscribe of unsubscribers) unsubscribe();
      window.clearTimeout(savedTimer.current);
    };
  }, []);

  return (
    <div class="desktop-settings">
      <header class="settings-header">
        <div>
          <h1>
            Impostazioni desktop
          </h1>
          <p>Aspetto, scorciatoie e strumenti della tua cronologia.</p>
        </div>
        <span class={`saved-confirmation${saved ? " visible" : ""}`} role="status">
          {saved && (
            <>
              <IconCheck size={18} stroke={1.75} aria-hidden="true" /> Salvato
            </>
          )}
        </span>
      </header>
      <main class="settings-body">
        {onboarding?.browserPairing === "postponed" && (
          <p class="settings-warning" role="status" data-testid="release-incomplete">
            Configurazione incompleta: nessun browser associato. Il browser e questa
            app non si sincronizzano finché non ne associ uno.
          </p>
        )}
        <Button
          type="button"
          variant="ghost"
          className="settings-replay-onboarding"
          data-testid="replay-onboarding"
          onClick={() => navigate("/onboarding")}
        >
          Rivedi configurazione iniziale
        </Button>

        {shared && (
          <section aria-labelledby="settings-appearance">
            <h2 id="settings-appearance">Aspetto</h2>
            <p class="settings-help">
              Scegli il tema: gli stessi colori e caratteri vengono usati
              nell’estensione e nell’app.
            </p>
            <ThemePicker
              modelValue={shared.themeName}
              disabled={themeSaving}
              onChange={(name) => void saveTheme(name)}
            />
          </section>
        )}

        <DesktopSecurity
          status={crypto}
          failed={cryptoStatusFailed}
          onChanged={() => void load()}
        />

        {shared && surface ? (
          <>
            <section aria-labelledby="settings-history">
              <h2 id="settings-history">Cronologia</h2>
              <NumericSettingField
                value={shared.historyLimit}
                label="Numero massimo di clip"
                min={1}
                onCommit={(value) => changeShared({ historyLimit: value })}
              />
              <NumericSettingField
                value={shared.retentionDays}
                label="Conservazione (giorni, 0 = illimitata)"
                min={0}
                onCommit={(value) => changeShared({ retentionDays: value })}
              />
              <SettingsSegmented
                modelValue={shared.tooltipDensity}
                options={densityOptions}
                label="Densità elenco"
                onChange={(value) =>
                  changeShared({ tooltipDensity: value as SharedSettings["tooltipDensity"] })
                }
              />
              <SettingsSegmented
                modelValue={shared.multiPasteSeparator}
                options={multiPasteSeparatorOptions}
                label="Separatore incolla multiplo"
                onChange={(value) =>
                  changeShared({ multiPasteSeparator: value as SharedSettings["multiPasteSeparator"] })
                }
              />
              <SettingsSegmented
                modelValue={shared.dateFormat}
                options={dateFormatOptions}
                label="Formato data"
                data-testid="date-format"
                onChange={(value) =>
                  changeShared({ dateFormat: value as SharedSettings["dateFormat"] })
                }
              />
              <Toggle
                className="settings-toggle"
                checked={shared.showAbsoluteDateInDetail}
                label="Mostra anche la data assoluta nella vista dettagliata"
                data-testid="show-absolute-date-in-detail"
                disabled={shared.dateFormat === "absolute"}
                onChange={(value) => changeShared({ showAbsoluteDateInDetail: value })}
              />
              <Toggle
                className="settings-toggle"
                checked={shared.linkPreviews}
                label="Anteprime dei link"
                data-testid="link-previews"
                onChange={(value) => changeShared({ linkPreviews: value })}
              />
              <p class="settings-help" data-testid="link-previews-help">
                Quando copi un link, l’app contatta il sito collegato una volta
                per scaricare titolo, immagine e icona, e li salva con la clip.
                Disattivata per impostazione predefinita.
              </p>
              <Toggle
                className="settings-toggle"
                checked={shared.ocrEnabled}
                label="Riconosci il testo nelle immagini"
                data-testid="ocr-enabled"
                onChange={(value) => changeShared({ ocrEnabled: value })}
              />
              <p class="settings-help" data-testid="ocr-help">
                Riconoscimento italiano e inglese nelle nuove immagini copiate, senza servizi esterni.
                Il testo resta sul dispositivo e si sincronizza solo con i tuoi dispositivi associati.
              </p>
              <Toggle
                className="settings-toggle"
                checked={shared.colorCategory}
                label="Categoria Colori"
                data-testid="color-category"
                onChange={(value) => changeShared({ colorCategory: value })}
              />
              <p class="settings-help">
                Mostra la scheda Colori, i campioni colore e la categoria in Quick Armory per le clip con valori HEX, RGB e HSL. Le clip restano anche in Testo.
              </p>
            </section>

            <section aria-labelledby="settings-categories">
              <h2 id="settings-categories">Categorie personalizzate</h2>
              <CategoryRuleEditor
                modelValue={shared.categoryRules}
                onChange={(rules) => void saveShared({ categoryRules: rules })}
              />
            </section>

            <section aria-labelledby="settings-armory">
              <h2 id="settings-armory">Quick Armory</h2>
              <SettingsSelect
                modelValue={shared.armoryMode}
                options={armoryModeOptions}
                label="Modalità"
                onChange={(value) =>
                  changeShared({ armoryMode: value as SharedSettings["armoryMode"] })
                }
              />
              <NumericSettingField
                value={shared.armoryHistoryLimit}
                label="Clip cronologiche (1–20)"
                min={1}
                max={20}
                onCommit={(value) => changeShared({ armoryHistoryLimit: value })}
              />
              <SettingsSegmented
                modelValue={shared.armorySize}
                options={armorySizeOptions}
                label="Dimensione"
                data-testid="armory-size"
                onChange={(value) =>
                  changeShared({ armorySize: value as SharedSettings["armorySize"] })
                }
              />
              <SettingsSelect
                modelValue={surface.armoryPlacement}
                options={armoryPlacementOptions}
                label="Posizione"
                onChange={(value) =>
                  changeSurface({ armoryPlacement: value as DesktopSurfaceSettings["armoryPlacement"] })
                }
              />
              <Toggle
                className="settings-toggle"
                checked={surface.armoryRetainConfirmedItemInClipboard}
                label="Mantieni negli appunti la clip confermata (disponibile per un Ctrl+V successivo)"
                onChange={(value) =>
                  changeSurface({ armoryRetainConfirmedItemInClipboard: value })
                }
              />

              <h3>Slot</h3>
              <ul class="slot-list" data-testid="quick-slot-list">
                {QUICK_SLOT_NUMBERS.map((slot) => {
                  const view = slots.find((item) => item.slot === slot);
                  const thumbnail =
                    view?.item.type === "image"
                      ? slotThumbnails[view.item.id]
                      : undefined;
                  return (
                    <li key={slot} data-slot={slot} class={view ? "occupied" : ""}>
                      <strong class="slot-heading">
                        <span>Slot {slot}</span>
                        {view && <IconPin size={16} stroke={1.75} aria-hidden="true" />}
                      </strong>
                      <span class="slot-preview">
                        {thumbnail ? (
                          <img
                            src={thumbnail}
                            alt="Anteprima immagine"
                            class="slot-thumbnail"
                          />
                        ) : slotLabel(view)}
                      </span>
                      <SettingsSelect
                        modelValue={null}
                        options={recent}
                        searchable
                        searchLabel="Cerca nella cronologia"
                        label={`Assegna allo slot ${slot}`}
                        onSearch={filterSlotChoices}
                        onChange={(itemId) => void assignSlot(slot, itemId as string | null)}
                      />
                      {view && (
                        <Button
                          type="button"
                          variant="ghost"
                          aria-label={`Libera slot ${slot}`}
                          onClick={() => void removeSlot(slot)}
                        >
                          Libera
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>

            <section aria-labelledby="settings-desktop">
              <h2 id="settings-desktop">Tooltip, incolla e avvio</h2>
              <SettingsSelect
                modelValue={surface.tooltipPlacement}
                options={tooltipPlacementOptions}
                label="Posizione del Tooltip"
                onChange={(value) =>
                  changeSurface({ tooltipPlacement: value as DesktopSurfaceSettings["tooltipPlacement"] })
                }
              />
              <Toggle
                className="settings-toggle"
                checked={surface.autoPasteEnabled}
                label="Incolla automaticamente nella destinazione"
                onChange={(value) => changeSurface({ autoPasteEnabled: value })}
              />
              <NumericSettingField
                value={surface.pasteDelayMs}
                label="Ritardo incolla (ms)"
                min={0}
                max={2000}
                onCommit={(value) => changeSurface({ pasteDelayMs: value })}
              />
              <Toggle
                className="settings-toggle"
                checked={surface.contextualRanking}
                label="Suggerisci clip per finestra"
                onChange={(value) => changeSurface({ contextualRanking: value })}
              />
              <p class="settings-help">
                In Cronologia e nei Recenti di Quick Armory, mostra prima le clip che incolli
                spesso nell’app di destinazione. Tiene conto della finestra e dell’ultima clip
                incollata, senza leggerne il contenuto. Le abitudini restano in memoria finché
                non blocchi il profilo, chiudi Clipboar o disattivi i suggerimenti.
              </p>
              <Toggle
                className="settings-toggle"
                checked={surface.watcherPaused}
                label="Metti in pausa la cattura degli appunti"
                onChange={(value) => changeSurface({ watcherPaused: value })}
              />
              <Toggle
                className="settings-toggle"
                checked={surface.launchAtLogin}
                label="Avvia all'accesso a Windows"
                onChange={(value) => changeSurface({ launchAtLogin: value })}
              />
            </section>

            <DesktopIgnoredApps
              apps={surface.ignoredApps}
              onUpdated={(next) => {
                update({ surface: next });
                pulseSaved();
              }}
            />

            <section aria-labelledby="settings-shortcuts">
              <h2 id="settings-shortcuts">Scorciatoie globali</h2>
              <p class="settings-help">
                Premi Modifica, poi la nuova combinazione. Usa Esc per annullare. Le
                scorciatoie funzionano nelle altre app; sono sospese mentre
                Impostazioni ha il focus.
              </p>
              <DesktopShortcutControls
                bindings={surface.shortcuts}
                disabled={shortcutSaving}
                unavailable={shortcutConflicts.map(({ action }) => action)}
                onUpdate={(name, accelerator) => void saveShortcut(name, accelerator)}
              />
              {shortcutSaving && (
                <p role="status" class="settings-help">Salvataggio della scorciatoia…</p>
              )}
              {shortcutConflicts.length > 0 && (
                <p
                  class="settings-error"
                  role="alert"
                  data-testid="shortcut-conflicts"
                >
                  Scorciatoie non disponibili (usate da un'altra applicazione o
                  duplicate): {shortcutConflicts.map((conflict) => conflict.accelerator).join(", ")}
                </p>
              )}
            </section>

            <section aria-labelledby="settings-sync">
              <h2 id="settings-sync">Sincronizzazione con il browser</h2>
              <p data-testid="sync-status">Stato: {SYNC_LABELS[state.sync]}</p>
            </section>

            <section aria-labelledby="settings-pairing">
              <h2 id="settings-pairing">Browser associati</h2>
              <DesktopBrowserPairing
                onNotice={showNotice}
                onError={showError}
                onChange={onPairingChange}
              />
            </section>

            <section aria-labelledby="settings-diagnostics">
              <h2 id="settings-diagnostics">Diagnostica</h2>
              <p data-testid="watcher-status">Cattura: {watcherLabel}</p>
              <p data-testid="last-paste-status">Ultimo incolla: {lastPasteLabel}</p>
              <Button
                type="button"
                variant="outline"
                onClick={() => void exportDiagnostics()}
              >
                Esporta diagnostica
              </Button>
            </section>

            <section aria-labelledby="settings-data">
              <h2 id="settings-data" ref={dataHeading} tabIndex={-1}>Dati</h2>
              <div class="settings-data-actions">
                <Button type="button" variant="outline" onClick={() => void exportHistory()}>
                  Esporta cronologia
                </Button>
                <Button type="button" variant="outline" onClick={() => importInput.current?.click()}>
                  Importa cronologia
                </Button>
                <input
                  ref={importInput}
                  type="file"
                  accept="application/json"
                  class="hidden-input"
                  data-testid="history-import-input"
                  onChange={(event) => void importHistory(event)}
                />
                <Button type="button" variant="danger" onClick={() => void clearHistory()}>
                  Svuota cronologia
                </Button>
                <Button type="button" variant="danger" onClick={() => void resetSettings()}>
                  Ripristina impostazioni
                </Button>
              </div>
            </section>
          </>
        ) : !error ? <p>Caricamento…</p> : null}
      </main>
      {error && (
        <p class="settings-error" role="alert" data-testid="settings-error">
          {error}
        </p>
      )}
      {notice && (
        <p ref={noticeRef} class="settings-notice" role="status" data-testid="settings-notice">
          {notice}
          {clearUndo && (
            <Button type="button" variant="ghost" data-testid="settings-undo-clear" onClick={() => void undoClear()}>
              Annulla
            </Button>
          )}
        </p>
      )}
    </div>
  );
}
