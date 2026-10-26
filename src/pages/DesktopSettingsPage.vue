<template>
  <div class="desktop-settings">
    <header class="settings-header">
      <div>
        <h1>
          <q-icon name="settings" aria-hidden="true" /> Impostazioni desktop
        </h1>
        <p>Aspetto, scorciatoie e strumenti della tua cronologia.</p>
      </div>
      <span
        class="saved-confirmation"
        :class="{ visible: saved }"
        role="status"
      >
        <template v-if="saved"
          ><q-icon name="check" aria-hidden="true" /> Salvato</template
        >
      </span>
    </header>
    <main class="settings-body">
      <p
        v-if="onboarding?.browserPairing === 'postponed'"
        class="text-warning"
        role="status"
        data-testid="release-incomplete"
      >
        Configurazione incompleta: nessun browser associato. Il browser e questa
        app non si sincronizzano finché non ne associ uno.
      </p>
      <q-btn
        flat
        dense
        label="Rivedi configurazione iniziale"
        data-testid="replay-onboarding"
        @click="router.push('/onboarding')"
      />

      <p
        v-if="error"
        class="text-negative"
        role="alert"
        data-testid="settings-error"
      >
        {{ error }}
      </p>
      <p
        v-if="notice"
        class="text-positive"
        role="status"
        data-testid="settings-notice"
      >
        {{ notice }}
        <q-btn
          v-if="clearUndoToken"
          dense
          flat
          label="Annulla"
          data-testid="settings-undo-clear"
          @click="undoClear"
        />
      </p>

      <section v-if="shared" aria-labelledby="settings-appearance">
        <h2 id="settings-appearance">Aspetto</h2>
        <p class="settings-help">
          Scegli il tema: gli stessi colori e caratteri vengono usati
          nell’estensione e nell’app.
        </p>
        <ThemePicker
          :model-value="shared.themeName"
          :disabled="themeSaving"
          @update:model-value="saveTheme"
        />
      </section>

      <DesktopSecurity :status="crypto" :failed="cryptoStatusFailed" @changed="load" />

      <template v-if="shared && surface">
        <section aria-labelledby="settings-history">
          <h2 id="settings-history" class="text-h6">Cronologia</h2>
          <q-input
            outlined
            dense
            v-model.number="shared.historyLimit"
            type="number"
            label="Numero massimo di clip"
            :min="1"
            @change="saveShared({ historyLimit: shared.historyLimit })"
          />
          <q-input
            outlined
            dense
            v-model.number="shared.retentionDays"
            type="number"
            label="Conservazione (giorni, 0 = illimitata)"
            :min="0"
            @change="saveShared({ retentionDays: shared.retentionDays })"
          />
          <SettingsSegmented
            v-model="shared.tooltipDensity"
            :options="densityOptions"
            label="Densità elenco"
            @update:model-value="
              saveShared({ tooltipDensity: shared.tooltipDensity })
            "
          />
          <SettingsSegmented
            v-model="shared.multiPasteSeparator"
            :options="multiPasteSeparatorOptions"
            label="Separatore incolla multiplo"
            class="q-mt-sm"
            @update:model-value="saveShared({ multiPasteSeparator: shared.multiPasteSeparator })"
          />
          <SettingsSegmented
            v-model="shared.dateFormat"
            :options="dateFormatOptions"
            label="Formato data"
            data-testid="date-format"
            @update:model-value="saveShared({ dateFormat: shared.dateFormat })"
          />
          <q-toggle
            class="settings-toggle"
            v-model="shared.showAbsoluteDateInDetail"
            label="Mostra anche la data assoluta nella vista dettagliata"
            data-testid="show-absolute-date-in-detail"
            :disable="shared.dateFormat === 'absolute'"
            @update:model-value="
              saveShared({
                showAbsoluteDateInDetail: shared.showAbsoluteDateInDetail,
              })
            "
          />
          <q-toggle
            class="settings-toggle"
            v-model="shared.linkPreviews"
            label="Anteprime dei link"
            data-testid="link-previews"
            @update:model-value="
              saveShared({ linkPreviews: shared.linkPreviews })
            "
          />
          <p class="settings-help" data-testid="link-previews-help">
            Quando copi un link, l’app contatta il sito collegato una volta
            per scaricare titolo, immagine e icona, e li salva con la clip.
            Disattivata per impostazione predefinita.
          </p>
          <q-toggle
            class="settings-toggle"
            v-model="shared.ocrEnabled"
            label="Riconosci il testo nelle immagini"
            data-testid="ocr-enabled"
            @update:model-value="saveShared({ ocrEnabled: shared.ocrEnabled })"
          />
          <p class="settings-help" data-testid="ocr-help">
            Riconoscimento italiano e inglese nelle nuove immagini copiate, senza servizi esterni.
            Il testo resta sul dispositivo e si sincronizza solo con i tuoi dispositivi associati.
          </p>
          <q-toggle
            class="settings-toggle"
            v-model="shared.colorCategory"
            label="Categoria Colori"
            data-testid="color-category"
            @update:model-value="saveShared({ colorCategory: shared.colorCategory })"
          />
          <p class="settings-help">
            Mostra la scheda Colori, i campioni colore e la categoria in Quick Armory per le clip con valori HEX, RGB e HSL. Le clip restano anche in Testo.
          </p>
        </section>

        <section aria-labelledby="settings-categories">
          <h2 id="settings-categories" class="text-h6">
            Categorie personalizzate
          </h2>
          <CategoryRuleEditor
            :model-value="shared.categoryRules"
            @update:model-value="
              (rules) => saveShared({ categoryRules: rules })
            "
          />
        </section>

        <section aria-labelledby="settings-armory">
          <h2 id="settings-armory" class="text-h6">Quick Armory</h2>
          <SettingsSelect
            v-model="shared.armoryMode"
            :options="armoryModeOptions"
            label="Modalità"
            @update:model-value="saveShared({ armoryMode: shared.armoryMode })"
          />
          <q-input
            outlined
            dense
            v-model.number="shared.armoryHistoryLimit"
            type="number"
            label="Clip cronologiche (1–20)"
            :min="1"
            :max="20"
            @change="
              saveShared({ armoryHistoryLimit: shared.armoryHistoryLimit })
            "
          />
          <SettingsSegmented
            v-model="shared.armorySize"
            :options="armorySizeOptions"
            label="Dimensione"
            data-testid="armory-size"
            @update:model-value="
              saveShared({ armorySize: shared.armorySize })
            "
          />
          <SettingsSelect
            v-model="surface.armoryPlacement"
            :options="armoryPlacementOptions"
            label="Posizione"
            @update:model-value="
              saveSurface({ armoryPlacement: surface.armoryPlacement })
            "
          />
          <q-toggle
            class="settings-toggle"
            v-model="surface.armoryRetainConfirmedItemInClipboard"
            label="Mantieni negli appunti la clip confermata (disponibile per un Ctrl+V successivo)"
            @update:model-value="
              saveSurface({
                armoryRetainConfirmedItemInClipboard:
                  surface.armoryRetainConfirmedItemInClipboard,
              })
            "
          />

          <h3 class="text-subtitle1 q-mb-none">Slot</h3>
          <ul class="slot-list" data-testid="quick-slot-list">
            <li
              v-for="slot in slotNumbers"
              :key="slot"
              :data-slot="slot"
              :class="{ occupied: Boolean(slotView(slot)) }"
            >
              <strong class="slot-heading"
                ><span>Slot {{ slot }}</span
                ><q-icon
                  v-if="slotView(slot)"
                  name="push_pin"
                  aria-hidden="true"
              /></strong>
              <span class="slot-preview">
                <img
                  v-if="
                    slotView(slot)?.item.type === 'image' &&
                    slotThumbnails[slotView(slot)!.item.id]
                  "
                  :src="slotThumbnails[slotView(slot)!.item.id]"
                  alt="Anteprima immagine"
                  class="slot-thumbnail"
                />
                <template v-else>{{ slotLabel(slot) }}</template>
              </span>
              <SettingsSelect
                :model-value="null"
                :options="recent"
                searchable
                search-label="Cerca nella cronologia"
                :label="`Assegna allo slot ${slot}`"
                @search="filterSlotChoices"
                @update:model-value="(itemId) => assignSlot(slot, itemId)"
              />
              <q-btn
                v-if="slotView(slot)"
                dense
                flat
                :aria-label="`Libera slot ${slot}`"
                label="Libera"
                @click="removeSlot(slot)"
              />
            </li>
          </ul>
        </section>

        <section aria-labelledby="settings-desktop">
          <h2 id="settings-desktop" class="text-h6">
            Tooltip, incolla e avvio
          </h2>
          <SettingsSelect
            v-model="surface.tooltipPlacement"
            :options="tooltipPlacementOptions"
            label="Posizione del Tooltip"
            @update:model-value="
              saveSurface({ tooltipPlacement: surface.tooltipPlacement })
            "
          />
          <q-toggle
            class="settings-toggle"
            v-model="surface.autoPasteEnabled"
            label="Incolla automaticamente nella destinazione"
            @update:model-value="
              saveSurface({ autoPasteEnabled: surface.autoPasteEnabled })
            "
          />
          <q-input
            outlined
            dense
            v-model.number="surface.pasteDelayMs"
            type="number"
            label="Ritardo incolla (ms)"
            :min="0"
            :max="2000"
            @change="saveSurface({ pasteDelayMs: surface.pasteDelayMs })"
          />
          <q-toggle
            class="settings-toggle"
            v-model="surface.watcherPaused"
            label="Metti in pausa la cattura degli appunti"
            @update:model-value="
              saveSurface({ watcherPaused: surface.watcherPaused })
            "
          />
          <q-toggle
            class="settings-toggle"
            v-model="surface.launchAtLogin"
            label="Avvia all'accesso a Windows"
            @update:model-value="
              saveSurface({ launchAtLogin: surface.launchAtLogin })
            "
          />
        </section>

        <DesktopIgnoredApps :apps="surface.ignoredApps" @updated="surface = $event; pulseSaved()" />

        <section aria-labelledby="settings-shortcuts">
          <h2 id="settings-shortcuts" class="text-h6">Scorciatoie globali</h2>
          <p class="settings-help">
            Premi Modifica, poi la nuova combinazione. Usa Esc per annullare. Le
            scorciatoie funzionano nelle altre app; sono sospese mentre
            Impostazioni ha il focus.
          </p>
          <DesktopShortcutControls
            :bindings="surface.shortcuts"
            :disabled="shortcutSaving"
            :unavailable="shortcutConflicts.map(({ action }) => action)"
            @update="saveShortcut"
          />
          <p v-if="shortcutSaving" role="status" class="settings-help">
            Salvataggio della scorciatoia…
          </p>
          <p
            v-if="shortcutConflicts.length"
            class="text-negative"
            role="alert"
            data-testid="shortcut-conflicts"
          >
            Scorciatoie non disponibili (usate da un'altra applicazione o
            duplicate):
            {{
              shortcutConflicts
                .map((conflict) => conflict.accelerator)
                .join(", ")
            }}
          </p>
        </section>

        <section aria-labelledby="settings-sync">
          <h2 id="settings-sync" class="text-h6">
            Sincronizzazione con il browser
          </h2>
          <p data-testid="sync-status">Stato: {{ syncLabel }}</p>
        </section>

        <section aria-labelledby="settings-pairing">
          <h2 id="settings-pairing" class="text-h6">Browser associati</h2>
          <DesktopBrowserPairing
            @notice="showNotice"
            @error="showError"
            @change="onPairingChange"
          />
        </section>

        <section aria-labelledby="settings-diagnostics">
          <h2 id="settings-diagnostics" class="text-h6">Diagnostica</h2>
          <p data-testid="watcher-status">Cattura: {{ watcherLabel }}</p>
          <p data-testid="last-paste-status">
            Ultimo incolla: {{ lastPasteLabel }}
          </p>
          <q-btn
            label="Esporta diagnostica"
            outline
            @click="exportDiagnostics"
          />
        </section>

        <section aria-labelledby="settings-data">
          <h2 id="settings-data" class="text-h6">Dati</h2>
          <div class="row q-gutter-sm">
            <q-btn label="Esporta cronologia" outline @click="exportHistory" />
            <q-btn label="Importa cronologia" outline @click="pickImport" />
            <input
              ref="importInput"
              type="file"
              accept="application/json"
              class="hidden-input"
              data-testid="history-import-input"
              @change="importHistory"
            />
            <q-btn
              label="Svuota cronologia"
              color="negative"
              outline
              @click="clearHistory"
            />
            <q-btn
              label="Ripristina impostazioni"
              color="negative"
              outline
              @click="resetSettings"
            />
          </div>
        </section>
      </template>
      <p v-else-if="!error">Caricamento…</p>
    </main>
  </div>
</template>

<script setup lang="ts">
/**
 * Desktop Settings window (`#/desktop-settings`). Reads and writes only through
 * `window.clipboardDesktop`: shared settings commit as repository sync
 * operations in main, surface settings persist in the desktop settings file,
 * diagnostics arrive already redacted. Security stays reachable while the
 * profile is locked.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import CategoryRuleEditor from "../components/CategoryRuleEditor.vue";
import SettingsSelect from "../components/settings/SettingsSelect.vue";
import SettingsSegmented from "../components/settings/SettingsSegmented.vue";
import DesktopShortcutControls from "../components/DesktopShortcutControls.vue";
import DesktopIgnoredApps from "../components/DesktopIgnoredApps.vue";
import ThemePicker from "../components/ThemePicker.vue";
import DesktopSecurity from "../components/DesktopSecurity.vue";
import { useDesktopTheme } from "../composables/useDesktopTheme";
import type {
  DesktopSurfaceSettings,
  SharedSettings,
} from "../shared/desktop-settings";
import type { QuickSlotView } from "../shared/quick-armory";
import {
  QUICK_SLOT_NUMBERS,
  type QuickSlotNumber,
} from "../shared/quick-slots";
import type { SurfaceSyncStatus } from "../shared/surface-client";
import type { ClipboardType } from "../shared/types";
import type {
  CryptoStatusSnapshot,
  DesktopOnboardingState,
} from "../types/electron";
import DesktopBrowserPairing from "../components/DesktopBrowserPairing.vue";
import { useRouter } from "vue-router";
import type { DesktopPairingState } from "../shared/pairing-contracts";
import {
  formatAbsoluteDate,
  formatRelativeTime,
} from "../shared/history-date";

type ShortcutKey = keyof DesktopSurfaceSettings["shortcuts"];

const shared = ref<SharedSettings | null>(null);
useDesktopTheme(shared);
const surface = ref<DesktopSurfaceSettings | null>(null);
const shortcutSaving = ref(false);
const themeSaving = ref(false);
const crypto = ref<CryptoStatusSnapshot | null>(null);
const cryptoStatusFailed = ref(false);
const sync = ref<SurfaceSyncStatus>("offline");
const slots = ref<QuickSlotView[]>([]);
const slotThumbnails = ref<Record<string, string>>({});
let slotRequest = 0;
let slotChoiceRequest = 0;
let loadRequest = 0;
/**
 * Local shared-setting saves own `shared` while they run: a late response
 * from an earlier save, or a reload triggered by its invalidation, would
 * otherwise roll back a newer edit (and re-disable controls the user had
 * just enabled).
 */
let sharedSaveSequence = 0;
let pendingSharedSaves = 0;
const router = useRouter();
const onboarding = ref<DesktopOnboardingState | null>(null);
const recent = ref<Array<{ label: string; value: string }>>([]);
const diagnostics = ref<Record<string, unknown> | null>(null);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
const saved = ref(false);
let savedTimer: ReturnType<typeof setTimeout> | undefined;
function pulseSaved(): void {
  if (savedTimer) clearTimeout(savedTimer);
  saved.value = true;
  savedTimer = setTimeout(() => {
    saved.value = false;
  }, 1500);
}
/** Undo token of the last "clear history"; shown until the next action. */
const clearUndoToken = ref<string | null>(null);
const importInput = ref<HTMLInputElement | null>(null);

const slotNumbers = QUICK_SLOT_NUMBERS;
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
  { label: "Schede", value: "cards", description: "Anteprime grandi e informazioni organizzate." },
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

const syncLabel = computed(() => SYNC_LABELS[sync.value]);
const shortcutConflicts = computed(() => {
  const value = diagnostics.value?.shortcuts;
  const conflicts =
    value && typeof value === "object"
      ? (value as { conflicts?: unknown }).conflicts
      : undefined;
  return Array.isArray(conflicts)
    ? (conflicts as Array<{ action: string; accelerator: string }>)
    : [];
});
const watcherLabel = computed(() => {
  const watcher = diagnostics.value?.watcher as
    { running?: boolean; lastErrorCode?: string } | null | undefined;
  if (!watcher) return "non disponibile";
  if (surface.value?.watcherPaused) return "in pausa";
  const base = watcher.running ? "attiva" : "ferma";
  return watcher.lastErrorCode
    ? `${base} (ultimo errore: ${watcher.lastErrorCode})`
    : base;
});
const lastPasteLabel = computed(() => {
  const events = diagnostics.value?.events;
  if (!Array.isArray(events)) return "nessuno";
  const last = [...events]
    .reverse()
    .find((event) => (event as { code?: string }).code === "paste") as
    { status?: string; diagnosticCode?: string } | undefined;
  if (!last) return "nessuno";
  const rawStatus = String(last.status);
  const status = PASTE_STATUS_LABELS[rawStatus] ?? rawStatus;
  return last.diagnosticCode ? `${status} (${last.diagnosticCode})` : status;
});

/** IPC structured clone cannot copy Vue reactive proxies: send plain data. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function slotView(slot: QuickSlotNumber): QuickSlotView | undefined {
  return slots.value.find((view) => view.slot === slot);
}

function slotLabel(slot: QuickSlotNumber): string {
  const view = slotView(slot);
  if (!view) return "Libero";
  if (view.item.type === "image") return "Immagine";
  return `${slotTypeLabels[view.item.type]}: ${view.item.preview.trim() || "Anteprima non disponibile"}`;
}

async function setSlots(next: QuickSlotView[]): Promise<void> {
  const request = ++slotRequest;
  slots.value = next;
  const images = next.filter(({ item }) => item.type === "image");
  const results = await Promise.all(
    images.map(async ({ item }) => {
      const response = await window.clipboardDesktop
        .getThumbnail(item.id)
        .catch(() => null);
      return [item.id, response?.thumbnail?.dataUrl] as const;
    }),
  );
  if (request !== slotRequest) return;
  slotThumbnails.value = Object.fromEntries(
    results.filter((result) => Boolean(result[1])),
  ) as Record<string, string>;
}

async function loadCrypto(): Promise<void> {
  crypto.value = await window.clipboardDesktop.getCryptoStatus();
}

/** A browser paired from Settings completes a postponed first-run pairing (main persists it). */
function onPairingChange(state: DesktopPairingState): void {
  if (
    state.paired.length > 0 &&
    onboarding.value?.browserPairing === "postponed"
  ) {
    void window.clipboardDesktop.getOnboardingState().then(
      (next) => {
        onboarding.value = next;
      },
      () => undefined,
    );
  }
}

function showNotice(message: string): void {
  error.value = null;
  notice.value = message;
}

function showError(message: string): void {
  notice.value = null;
  error.value = message;
}

async function load(): Promise<void> {
  const desktop = window.clipboardDesktop;
  const request = ++loadRequest;
  const sharedSequence = sharedSaveSequence;
  ++slotRequest;
  const choiceRequest = ++slotChoiceRequest;
  cryptoStatusFailed.value = false;
  const current = () => request === loadRequest;
  const lockedMessage =
    "Il profilo è bloccato: sbloccalo per vedere le altre impostazioni.";
  // Primary controls must not wait for independent status/diagnostics IPC.
  void desktop.getCryptoStatus().then(
    (next) => {
      if (!current()) return;
      crypto.value = next;
      if (next.locked && shared.value === null && error.value !== null)
        error.value = lockedMessage;
    },
    () => {
      if (current()) {
        crypto.value = null;
        cryptoStatusFailed.value = true;
      }
    },
  );
  void desktop.getSyncStatus().then(
    (next) => {
      if (current()) sync.value = next;
    },
    () => {
      if (current()) sync.value = "offline";
    },
  );
  void desktop.getDiagnostics().then(
    (next) => {
      if (current()) diagnostics.value = next;
    },
    () => {
      if (current()) diagnostics.value = null;
    },
  );
  try {
    const [nextShared, nextSurface] = await Promise.all([
      desktop.getSharedSettings(),
      desktop.getDesktopSettings(),
    ]);
    if (!current()) return;
    if (pendingSharedSaves === 0 && sharedSequence === sharedSaveSequence)
      shared.value = nextShared;
    surface.value = nextSurface;
    error.value = null;
    // Slot thumbnails and picker choices also load independently, after the
    // form is usable. A slow thumbnail never delays the picker or the form.
    void desktop.getQuickSlots().then(
      (next) => {
        if (current()) return setSlots(next);
      },
      () => undefined,
    );
    void slotChoices("").then(
      (next) => {
        if (current() && choiceRequest === slotChoiceRequest)
          recent.value = next;
      },
      () => undefined,
    );
  } catch {
    if (!current()) return;
    shared.value = null;
    surface.value = null;
    slots.value = [];
    slotThumbnails.value = {};
    recent.value = [];
    error.value =
      crypto.value?.locked === true
        ? lockedMessage
        : "Impossibile caricare le impostazioni.";
  }
}

/** One bounded page of clips matching `query` across the whole history. */
async function slotChoices(
  query: string,
): Promise<Array<{ label: string; value: string }>> {
  const page = await window.clipboardDesktop.queryHistory({
    clientId: "desktop-settings",
    token: Date.now(),
    query,
    category: "all",
    filters: { date: "all", pin: "all", source: "all", language: "", app: "", format: "" },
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
  const request = ++slotChoiceRequest;
  slotChoices(query.trim()).then(
    (choices) => {
      if (request === slotChoiceRequest) recent.value = choices;
    },
    () => undefined,
  );
}

async function run(
  action: () => Promise<void>,
  success?: string,
  inlineSaved = false,
): Promise<void> {
  error.value = null;
  notice.value = null;
  saved.value = false;
  clearUndoToken.value = null;
  try {
    await action();
    // `load()` inside the action may report a state (e.g. locked profile).
    if (error.value === null) {
      notice.value = success ?? null;
      if (inlineSaved) pulseSaved();
    }
  } catch (reason) {
    notice.value = null;
    const message = reason instanceof Error ? reason.message : "";
    // Reload the authoritative state first, then report the failure.
    await load();
    error.value = message.includes("SHORTCUT_CONFLICT")
      ? "Scorciatoia non disponibile: è usata da un'altra applicazione o duplicata."
      : message.includes("HISTORY_EXPORT_TOO_LARGE")
        ? "Cronologia troppo grande per un unico file di esportazione (limite 64 MB)."
        : "Operazione non riuscita.";
  }
}

function saveShared(patch: Partial<SharedSettings>): Promise<void> {
  const sequence = ++sharedSaveSequence;
  pendingSharedSaves += 1;
  return run(
    async () => {
      try {
        const next = await window.clipboardDesktop.updateSharedSettings(
          plain(patch),
        );
        if (sequence === sharedSaveSequence) shared.value = next;
      } finally {
        // Before `run` reloads after a failure, so that reload applies.
        pendingSharedSaves -= 1;
      }
    },
    undefined,
    true,
  );
}

async function saveTheme(themeName: string): Promise<void> {
  if (themeSaving.value) return;
  themeSaving.value = true;
  try {
    await saveShared({ themeName });
  } finally {
    themeSaving.value = false;
  }
}

function saveSurface(patch: Partial<DesktopSurfaceSettings>): Promise<void> {
  return run(
    async () => {
      surface.value = await window.clipboardDesktop.updateDesktopSettings(
        plain(patch),
      );
    },
    undefined,
    true,
  );
}

async function saveShortcut(key: string, accelerator: string): Promise<void> {
  if (
    !surface.value ||
    shortcutSaving.value ||
    !accelerator ||
    !Object.hasOwn(surface.value.shortcuts, key)
  )
    return;
  shortcutSaving.value = true;
  try {
    await run(
      async () => {
        surface.value = await window.clipboardDesktop.updateDesktopSettings({
          shortcuts: { [key as ShortcutKey]: accelerator },
        } as Partial<DesktopSurfaceSettings>);
        // Diagnostics are optional and must not turn a committed change into a failure.
        const generation = loadRequest;
        void window.clipboardDesktop.getDiagnostics().then(
          (next) => {
            if (generation === loadRequest) diagnostics.value = next;
          },
          () => undefined,
        );
      },
      "Scorciatoia aggiornata.",
      true,
    );
  } finally {
    shortcutSaving.value = false;
  }
}

function assignSlot(
  slot: QuickSlotNumber,
  itemId: string | null,
): Promise<void> {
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

function pickImport(): void {
  importInput.value?.click();
}

async function importHistory(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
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
  if (error.value === null) notice.value = summary;
}

function clearHistory(): Promise<void> {
  if (
    !window.confirm(
      "Eliminare tutta la cronologia? L'operazione è annullabile per pochi secondi.",
    )
  ) {
    return Promise.resolve();
  }
  let undoToken: string | null = null;
  return run(async () => {
    const mutation = await window.clipboardDesktop.clearHistory();
    undoToken = mutation.undoToken ?? null;
    await load();
  }, "Cronologia svuotata.").then(() => {
    if (error.value === null) clearUndoToken.value = undoToken;
  });
}

function undoClear(): Promise<void> {
  const token = clearUndoToken.value;
  if (!token) return Promise.resolve();
  return run(async () => {
    await window.clipboardDesktop.restoreDelete(token);
    await load();
  }, "Cronologia ripristinata.");
}

function resetSettings(): Promise<void> {
  if (
    !window.confirm("Ripristinare tutte le impostazioni ai valori predefiniti?")
  ) {
    return Promise.resolve();
  }
  return run(async () => {
    await window.clipboardDesktop.resetSettings();
    await load();
  }, "Impostazioni ripristinate.");
}

const unsubscribers: Array<() => void> = [];
onMounted(() => {
  // First run continues here until completed (Phase B).
  void window.clipboardDesktop.getOnboardingState().then(
    (state) => {
      onboarding.value = state;
      if (state.active) void router.replace("/onboarding");
    },
    () => undefined,
  );
  void load();
  const desktop = window.clipboardDesktop;
  unsubscribers.push(
    desktop.onSettingsInvalidated(() => void load()),
    desktop.onLockStateChanged(() => void load()),
    desktop.onSyncStatusChanged((event) => {
      sync.value = event.status;
    }),
    desktop.onQuickArmoryInvalidated(() => {
      void desktop.getQuickSlots().then(setSlots, () => undefined);
    }),
  );
});
onBeforeUnmount(() => {
  ++loadRequest;
  ++slotRequest;
  ++slotChoiceRequest;
  for (const unsubscribe of unsubscribers) unsubscribe();
  if (savedTimer) clearTimeout(savedTimer);
});
</script>

<style scoped>
.desktop-settings {
  height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--cb-bg);
  color: var(--cb-text);
  font-family: var(--cb-font-body);
  font-size: var(--cb-font-md);
}
.settings-header {
  position: relative;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--cb-space-3);
  padding: var(--cb-space-3) var(--cb-space-4);
  background: var(--cb-surface);
  border-bottom: 1px solid var(--cb-border);
}
.settings-header h1 {
  display: flex;
  align-items: center;
  gap: var(--cb-space-2);
  margin: 0;
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-lg);
  line-height: 1.35;
  font-weight: 600;
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
}
.settings-header h1 .q-icon {
  color: var(--cb-primary);
}
.settings-header p {
  margin: var(--cb-space-1) 0 0;
  font-size: var(--cb-font-sm);
  color: var(--cb-text-muted);
}
.settings-body {
  flex: 1;
  min-height: 0;
  width: 100%;
  max-width: 960px;
  box-sizing: border-box;
  margin: 0 auto;
  padding: var(--cb-space-4);
  overflow: auto;
}
.settings-help {
  margin: 0;
  color: var(--cb-text-muted);
  font-size: var(--cb-font-sm);
  line-height: 1.5;
}
.saved-confirmation {
  flex-shrink: 0;
  min-width: 74px;
  color: var(--cb-success);
  font-size: var(--cb-font-sm);
}
.saved-confirmation.visible {
  animation: saved-pulse var(--cb-motion-slow) var(--cb-ease-spring) both;
}
@keyframes saved-pulse {
  from {
    opacity: 0;
    transform: scale(0.9);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
.settings-body > section {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--cb-space-3);
  margin-bottom: var(--cb-space-4);
  padding: var(--cb-space-4);
  background: var(--cb-surface);
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  box-shadow: var(--cb-shadow-sm);
}
.settings-body > section::before,
.settings-header::before {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 2px;
  background: linear-gradient(90deg, var(--cb-primary), transparent 70%);
  opacity: var(--cb-hud-accent);
  pointer-events: none;
}
.settings-body > section > h2,
.settings-body > section > h3 {
  line-height: 1.4;
  font-family: var(--cb-font-display);
  letter-spacing: var(--cb-label-tracking);
  text-transform: var(--cb-label-transform);
}
.settings-body > section > h2 {
  margin: 0;
  font-size: var(--cb-font-sm);
  font-weight: 600;
  color: var(--cb-text-muted);
}
.settings-body > section > h3 {
  font-size: var(--cb-font-md);
}
.slot-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--cb-space-2);
}
.slot-list li {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: var(--cb-space-2);
  padding: var(--cb-space-3);
  border: 1px dashed var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  color: var(--cb-text-muted);
}
.slot-list li.occupied {
  border-style: solid;
  border-color: var(--cb-primary);
  box-shadow: var(--cb-glow);
  color: var(--cb-text);
}
.slot-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-xs);
}
.slot-preview {
  min-height: 42px;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: var(--cb-font-sm);
  line-height: 1.4;
}
.slot-thumbnail {
  display: block;
  max-width: 100%;
  max-height: 64px;
  object-fit: contain;
}
.hidden-input {
  display: none;
}
:deep(.q-field__label),
:deep(.q-field__marginal) {
  color: var(--cb-text-muted);
}
:deep(.q-field__native),
:deep(.q-field__input) {
  color: var(--cb-text);
}
:deep(.q-field--outlined .q-field__control) {
  background: var(--cb-elevated);
  border-radius: var(--cb-radius-md);
}
:deep(.q-field--outlined .q-field__control:before) {
  border-color: var(--cb-border);
}
:deep(.settings-toggle .q-toggle__label) {
  color: var(--cb-text);
}
:deep(.settings-toggle .q-toggle__track) {
  background: var(--cb-elevated);
  border: 1px solid var(--cb-border);
  opacity: 1;
}
:deep(.settings-toggle .q-toggle__inner--truthy .q-toggle__track) {
  background: var(--cb-primary);
  border-color: var(--cb-primary);
}
:deep(.settings-toggle .q-toggle__thumb:after) {
  background: var(--cb-toggle-thumb);
}
@media (max-width: 680px) {
  .slot-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 440px) {
  .slot-list {
    grid-template-columns: minmax(0, 1fr);
  }
  .settings-header,
  .settings-body {
    padding: var(--cb-space-3);
  }
  .settings-header p {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .saved-confirmation.visible {
    animation: none;
  }
}
</style>
