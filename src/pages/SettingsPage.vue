<template>
  <q-page class="settings-page column no-wrap">
    <!-- Header -->
    <div class="settings-header row items-center q-px-md q-py-sm">
      <q-btn
        flat
        dense
        icon="arrow_back"
        aria-label="Torna alla cronologia"
        class="cb-focus-ring"
        style="color: var(--cb-text)"
        @click="router.push('/')"
      />
      <span class="text-weight-bold q-ml-sm" style="color: var(--cb-text)"
        >Impostazioni</span
      >
    </div>

    <div class="col scroll q-px-md q-py-sm">
      <!-- Appearance -->
      <div class="section-label">Aspetto</div>
      <q-card flat class="settings-card q-mb-md">
        <q-card-section>
          <div
            id="theme-group-label"
            class="text-caption q-mb-sm"
            style="color: var(--cb-text-muted)"
          >
            Tema
          </div>
          <div
            class="row q-col-gutter-sm"
            role="radiogroup"
            aria-labelledby="theme-group-label"
            @keydown="onThemeKeydown"
          >
            <div v-for="name in THEME_NAMES" :key="name" class="col-4">
              <button
                type="button"
                role="radio"
                class="theme-swatch"
                :class="{ active: store.settings.themeName === name }"
                :aria-checked="store.settings.themeName === name"
                :tabindex="name === focusableTheme ? 0 : -1"
                :data-theme-name="name"
                :style="{
                  borderRadius: themes[name]['--cb-radius-lg'],
                  '--swatch-accent': themes[name]['--cb-primary'],
                  '--swatch-glow': themes[name]['--cb-glow'],
                }"
                @click="selectTheme(name)"
              >
                <span
                  class="swatch-preview"
                  :style="{
                    background: themes[name]['--cb-bg'],
                    borderRadius: themes[name]['--cb-radius-md'],
                  }"
                >
                  <span
                    v-for="color in themePreviewColors"
                    :key="color"
                    :style="{
                      background: themes[name][color],
                      borderRadius: themes[name]['--cb-radius-sm'],
                    }"
                    class="swatch-bar"
                  />
                </span>
                <span
                  class="swatch-label"
                  :style="{
                    fontFamily: themes[name]['--cb-font-display'],
                    textTransform: themes[name]['--cb-label-transform'],
                    letterSpacing: themes[name]['--cb-label-tracking'],
                  }"
                  >{{ themes[name].label }}</span
                >
              </button>
            </div>
          </div>
        </q-card-section>

        <!-- Preview card -->
        <q-card-section class="q-pt-none">
          <div class="text-caption q-mb-sm" style="color: var(--cb-text-muted)">
            Anteprima
          </div>
          <div
            class="preview-card"
            :style="{
              background: previewTheme['--cb-surface'],
              borderColor: previewTheme['--cb-border'],
              borderRadius: previewTheme['--cb-radius-lg'],
            }"
          >
            <div
              class="preview-header"
              :style="{ color: previewTheme['--cb-text'] }"
            >
              Scheda di esempio
            </div>
            <div
              class="preview-text"
              :style="{ color: previewTheme['--cb-text-muted'] }"
            >
              Ecco come apparirà il contenuto.
            </div>
            <div class="preview-colors row q-gutter-xs q-mt-sm">
              <span
                v-for="color in themePreviewColors"
                :key="color"
                class="color-dot"
                :style="{ background: previewTheme[color] }"
              />
            </div>
          </div>
        </q-card-section>
      </q-card>

      <!-- Tooltip -->
      <div class="section-label">Tooltip</div>
      <q-card flat class="settings-card q-mb-md">
        <q-card-section>
          <q-toggle
            v-for="setting in tooltipToggleOptions"
            :key="setting.key"
            v-model="store.settings[setting.key]"
            class="settings-toggle"
            :label="setting.label"
            @update:model-value="saveSettingsWithFeedback"
          />
          <q-toggle
            v-model="store.settings.snippetsEnabled"
            class="settings-toggle"
            label="Espandi le clip con tag"
            data-testid="snippets-enabled"
            @update:model-value="saveSettingsWithFeedback"
          />
          <p class="settings-help q-mt-none">
            Scrivi ::tag in un campo della pagina e premi Spazio, Tab o Invio
            per inserire il testo della clip. Disponibile solo nel browser.
          </p>
          <SettingsSelect
            v-model="store.settings.tooltipPosition"
            :options="tooltipOptions"
            label="Posizione del Tooltip"
            class="q-mt-sm"
            @update:model-value="saveSettingsWithFeedback"
          />
          <SettingsSegmented
            v-model="store.settings.tooltipDensity"
            :options="densityOptions"
            label="Densità Tooltip"
            class="q-mt-sm"
            @update:model-value="saveSettingsWithFeedback"
          />
        </q-card-section>
        <q-separator />
        <q-card-section>
          <div class="text-caption q-mb-sm" style="color: var(--cb-text-muted)">
            Anteprima del Tooltip
          </div>
          <div
            class="tooltip-preview"
            :class="[
              `preview-position-${store.settings.tooltipPosition}`,
              { compact: store.settings.tooltipDensity === 'compact' },
            ]"
            :style="tooltipPreviewStyle"
          >
            <div class="tooltip-preview-header">
              <span>Cronologia appunti</span>
              <div class="row no-wrap q-gutter-xs">
                <q-btn
                  flat
                  dense
                  round
                  size="sm"
                  icon="push_pin"
                  aria-label="Fissa o rimuovi il fissaggio dell’anteprima"
                  :color="previewPinned ? 'primary' : undefined"
                  @click="previewPinned = !previewPinned"
                />
                <q-btn
                  flat
                  dense
                  round
                  size="sm"
                  :icon="previewOpen ? 'unfold_less' : 'unfold_more'"
                  aria-label="Mostra o nascondi il contenuto dell’anteprima"
                  @click="previewOpen = !previewOpen"
                />
              </div>
            </div>
            <div v-if="previewOpen" class="tooltip-preview-body">
              <div class="tooltip-preview-search">Cerca negli appunti</div>
              <div
                class="tooltip-preview-item"
                :class="{ pinned: previewPinned }"
              >
                <q-icon name="notes" size="16px" />
                <div class="ellipsis">
                  <div class="preview-item-title">
                    Nota di progetto · docs.local
                  </div>
                  <div class="preview-item-copy">
                    Anteprima compatta di una clip nel Tooltip
                  </div>
                </div>
                <q-icon v-if="previewPinned" name="push_pin" size="16px" />
              </div>
            </div>
          </div>
        </q-card-section>
      </q-card>

      <!-- Popup -->
      <div class="section-label">Finestra popup</div>
      <q-card flat class="settings-card q-mb-md">
        <q-card-section>
          <SettingsSegmented
            v-model="store.settings.popupDensity"
            :options="densityOptions"
            label="Densità finestra popup"
            @update:model-value="saveSettingsWithFeedback"
          />
          <SettingsSegmented
            v-model="store.settings.multiPasteSeparator"
            :options="multiPasteSeparatorOptions"
            label="Separatore incolla multiplo"
            class="q-mt-sm"
            @update:model-value="saveSettingsWithFeedback"
          />
        </q-card-section>
      </q-card>

      <!-- Custom Categorization Rules -->
      <div class="section-label">Categorie personalizzate</div>
      <q-card flat class="settings-card q-mb-md">
        <CategoryRuleEditor
          v-model="store.settings.categoryRules"
          @update:model-value="saveSettingsWithFeedback"
        />
      </q-card>

      <!-- History -->

      <div class="section-label">Cronologia</div>
      <q-card flat class="settings-card q-mb-md">
        <q-card-section>
          <SettingsSegmented
            v-model="store.settings.dateFormat"
            :options="dateFormatOptions"
            label="Formato data"
            data-testid="date-format"
            @update:model-value="saveSettingsWithFeedback"
          />
          <q-toggle
            v-model="store.settings.showAbsoluteDateInDetail"
            class="settings-toggle"
            label="Mostra anche la data assoluta nella vista dettagliata"
            data-testid="show-absolute-date-in-detail"
            :disable="store.settings.dateFormat === 'absolute'"
            @update:model-value="saveSettingsWithFeedback"
          />
          <q-toggle
            v-model="store.settings.linkPreviews"
            class="settings-toggle"
            label="Anteprime dei link"
            data-testid="link-previews"
            @update:model-value="saveSettingsWithFeedback"
          />
          <p class="settings-help q-mt-none" data-testid="link-previews-help">
            Le anteprime dei link alla pagina che stai visitando vengono
            salvate subito con la clip, senza altre richieste. Attiva questa
            opzione per scaricarle anche per gli altri link: l’estensione
            contatta il sito collegato una volta e salva il risultato.
          </p>
          <q-toggle
            v-model="store.settings.ocrEnabled"
            class="settings-toggle"
            label="Riconosci il testo nelle immagini"
            data-testid="ocr-enabled"
            @update:model-value="saveSettingsWithFeedback"
          />
          <p class="settings-help q-mt-none" data-testid="ocr-help">
            Riconoscimento italiano e inglese nelle nuove immagini copiate, senza servizi esterni.
            Il testo resta sul dispositivo e si sincronizza solo con i tuoi dispositivi associati.
          </p>
          <q-toggle
            v-model="store.settings.colorCategory"
            class="settings-toggle"
            label="Categoria Colori"
            data-testid="color-category"
            @update:model-value="saveSettingsWithFeedback"
          />
          <p class="settings-help q-mt-none">
            Mostra la scheda Colori, i campioni colore e la categoria in Quick Armory per le clip con valori HEX, RGB e HSL. Le clip restano anche in Testo.
          </p>
          <q-separator class="q-my-sm" />
          <div class="text-caption q-mb-xs" style="color: var(--cb-text-muted)">
            Limite cronologia:
            {{
              store.settings.historyLimit === 0
                ? "Nessun limite"
                : store.settings.historyLimit
            }}
          </div>
          <div class="settings-help q-mb-sm">
            Il limite si applica solo agli elementi non fissati. Imposta 0 per
            conservare tutta la cronologia.
          </div>
          <q-slider
            v-model="store.settings.historyLimit"
            :min="0"
            :max="500"
            :step="10"
            label
            :label-value="
              store.settings.historyLimit === 0
                ? 'Nessun limite'
                : String(store.settings.historyLimit)
            "
            @change="saveSettingsWithFeedback"
          />
        </q-card-section>
        <q-separator />
        <q-card-section>
          <div class="text-caption q-mb-xs" style="color: var(--cb-text-muted)">
            Elimina automaticamente dopo:
            {{
              store.settings.retentionDays === 0
                ? "Mai"
                : `${store.settings.retentionDays} giorni`
            }}
          </div>
          <div class="settings-help q-mb-sm">
            La conservazione automatica ignora gli elementi fissati. Imposta 0
            per disattivare l'eliminazione automatica.
          </div>
          <q-slider
            v-model="store.settings.retentionDays"
            :min="0"
            :max="90"
            :step="1"
            label
            :label-value="
              store.settings.retentionDays === 0
                ? 'Mai'
                : `${store.settings.retentionDays} giorni`
            "
            @change="saveSettingsWithFeedback"
          />
        </q-card-section>
        <q-separator />
        <q-card-section>
          <q-btn
            outline
            color="primary"
            label="Ripristina impostazioni predefinite"
            icon="restart_alt"
            class="q-mr-sm q-mb-sm"
            @click="confirmReset = true"
          />
          <q-btn
            color="negative"
            label="Elimina tutti i dati"
            icon="delete_forever"
            @click="confirmClear = true"
          />
        </q-card-section>
      </q-card>

      <!-- Quick Clips -->
      <div class="section-label">Quick Armory</div>
      <q-card flat class="settings-card q-mb-md">
        <q-card-section>
          <SettingsSelect
            v-model="store.settings.armoryMode"
            :options="armoryModeOptions"
            label="Ordine delle clip"
            aria-label="Modalità Quick Armory"
            data-testid="quick-clips-mode"
            @update:model-value="saveSettingsWithFeedback"
          />
          <SettingsSegmented
            v-model="store.settings.armorySize"
            :options="armorySizeOptions"
            label="Dimensione"
            aria-label="Dimensione Quick Armory"
            data-testid="armory-size"
            @update:model-value="saveSettingsWithFeedback"
          />
          <div
            class="text-caption q-mt-md q-mb-xs"
            style="color: var(--cb-text-muted)"
          >
            Clip cronologiche: {{ store.settings.armoryHistoryLimit }}
          </div>
          <div class="settings-help q-mb-sm">
            Limita da 1 a 20 le clip più recenti disponibili nel Quick Armory.
          </div>
          <q-slider
            v-model="store.settings.armoryHistoryLimit"
            aria-label="Limite cronologia Quick Armory"
            data-testid="quick-clips-history-limit"
            :min="1"
            :max="20"
            :step="1"
            label
            :label-value="String(store.settings.armoryHistoryLimit)"
            @change="saveSettingsWithFeedback"
          />
        </q-card-section>
        <q-separator />
        <q-card-section>
          <div class="row items-center q-mb-sm">
            <div class="text-caption" style="color: var(--cb-text-muted)">
              Slot rapidi 1–9
            </div>
            <span class="q-ml-auto quick-clips-slot-count">
              {{ store.quickSlots.length }}/9
            </span>
          </div>
          <div class="quick-clips-slot-grid" aria-label="Slot Quick Armory">
            <article
              v-for="slotNumber in quickSlotNumbers"
              :key="slotNumber"
              class="quick-clips-slot"
              :class="{
                'quick-clips-slot--occupied': quickSlotOccupant(slotNumber),
              }"
            >
              <div class="quick-clips-slot__header">
                <span>Slot {{ slotNumber }}</span>
                <q-icon
                  v-if="quickSlotOccupant(slotNumber)"
                  name="bookmark"
                  size="16px"
                />
              </div>
              <template v-if="quickSlotOccupant(slotNumber)">
                <p class="quick-clips-slot__summary">
                  {{ formatQuickSlotSummary(quickSlotOccupant(slotNumber)!) }}
                </p>
                <div class="quick-clips-slot__actions">
                  <q-btn
                    flat
                    dense
                    no-caps
                    size="sm"
                    color="primary"
                    label="Sostituisci"
                    :aria-label="`Sostituisci slot ${slotNumber}`"
                    :disable="quickSlotMutationPending"
                    @click="openQuickSlotReplacement(slotNumber)"
                  />
                  <q-btn
                    flat
                    dense
                    no-caps
                    size="sm"
                    color="negative"
                    label="Cancella"
                    :aria-label="`Cancella slot ${slotNumber}`"
                    :disable="quickSlotMutationPending"
                    @click="clearQuickSlot(slotNumber)"
                  />
                </div>
              </template>
              <p v-else class="quick-clips-slot__empty">Libero</p>
            </article>
          </div>
        </q-card-section>
      </q-card>

      <!-- Shortcuts -->
      <div class="section-label">Scorciatoie</div>
      <q-card flat class="settings-card q-mb-md">
        <q-card-section>
          <q-btn
            outline
            color="primary"
            label="Rivedi introduzione"
            icon="play_circle"
            class="q-mb-md"
            @click="showOnboarding = true"
          />
          <q-separator class="q-mb-sm" />
          <div
            v-if="isFirefox"
            class="text-caption q-mb-sm"
            style="color: var(--cb-text-muted)"
          >
            Firefox gestisce le scorciatoie. Per configurarle, apri le
            impostazioni delle estensioni del browser.
          </div>
          <ShortcutRecorder
            :shortcuts="shortcutList"
            :readonly="isFirefox"
            @update="onShortcutUpdate"
          />
          <p class="settings-help q-mt-md">
            Incolla rapido 1–9 usa gli slot Quick Armory assegnati oppure gli ultimi elementi copiati, senza priorità ai preferiti. Gli slot vuoti non eseguono azioni.
            Configura le nove scorciatoie in {{ isFirefox ? "Gestisci scorciatoie dell’estensione" : "chrome://extensions/shortcuts" }}.
          </p>
          <q-btn v-if="!isFirefox" flat color="primary" icon="content_copy" label="Copia indirizzo scorciatoie" @click="copyShortcutSettingsUrl" />
          <q-btn
            v-if="isFirefox"
            flat
            color="primary"
            label="Apri il gestore componenti aggiuntivi di Firefox"
            icon="open_in_new"
            class="q-mt-sm"
            @click="openShortcutSettings"
          />
        </q-card-section>
      </q-card>

      <DesktopPairingCard />

      <!-- About -->
      <div class="section-label">Informazioni</div>
      <q-card flat class="settings-card q-mb-md">
        <q-card-section>
          <div class="row items-center q-mb-sm">
            <span class="text-caption" style="color: var(--cb-text-muted)"
              >Versione</span
            >
            <span class="q-ml-auto" style="color: var(--cb-text)">{{
              APP_VERSION
            }}</span>
          </div>
          <q-separator />
          <div class="row items-center q-mt-sm q-mb-sm">
            <span class="text-caption" style="color: var(--cb-text-muted)"
              >Codice sorgente</span
            >
            <a
              class="q-ml-auto link"
              href="#"
              @click.prevent="
                openLink('https://github.com/lodebla/clipboar')
              "
              >GitHub</a
            >
          </div>
          <q-separator />
          <div class="row items-center q-mt-sm">
            <span class="text-caption" style="color: var(--cb-text-muted)"
              >Segnala un problema</span
            >
            <a
              class="q-ml-auto link"
              href="#"
              @click.prevent="
                openLink(
                  'https://github.com/lodebla/clipboar/issues',
                )
              "
              >Invia</a
            >
          </div>
        </q-card-section>
      </q-card>
    </div>

    <!-- Clear confirmation dialog -->
    <q-dialog v-model="confirmClear" persistent>
      <q-card>
        <q-card-section class="row items-center q-pb-none">
          <div class="text-h6">Elimina tutti i dati</div>
        </q-card-section>
        <q-card-section>
          L’intera cronologia degli appunti verrà eliminata definitivamente.
          Questa azione non può essere annullata.
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat label="Annulla" v-close-popup />
          <q-btn
            flat
            label="Elimina"
            color="negative"
            @click="onClearAllData"
            v-close-popup
          />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <q-dialog v-model="confirmReset" persistent>
      <q-card>
        <q-card-section class="row items-center q-pb-none">
          <div class="text-h6">Ripristina impostazioni</div>
        </q-card-section>
        <q-card-section>
          Ripristina tema, tooltip, regole, limiti e preferenze. La cronologia
          salvata non viene eliminata.
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat label="Annulla" v-close-popup />
          <q-btn
            flat
            label="Ripristina"
            color="primary"
            @click="onResetSettings"
            v-close-popup
          />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <q-dialog
      :model-value="quickSlotReplacementSlot !== null"
      @update:model-value="onQuickSlotReplacementVisibility"
    >
      <q-card class="quick-clips-replacement-dialog">
        <q-card-section class="q-pb-sm">
          <div class="text-h6">
            Assegna clip allo slot {{ quickSlotReplacementSlot }}
          </div>
          <div class="text-caption q-mt-xs" style="color: var(--cb-text-muted)">
            Scegli una clip dalla cronologia. Prima verifichiamo
            l'associazione; una sostituzione richiede una conferma separata.
          </div>
        </q-card-section>
        <q-card-section class="q-pt-none">
          <SettingsSelect
            :model-value="quickSlotReplacementItemId"
            :options="quickSlotReplacementOptions"
            label="Clip sostitutiva"
            aria-label="Clip sostitutiva"
            :disabled="
              quickSlotMutationPending ||
              quickSlotReplacementOptions.length === 0
            "
            @update:model-value="onQuickSlotReplacementItemChange"
          />
          <p
            v-if="quickSlotReplacementOptions.length === 0"
            class="settings-help q-mt-sm q-mb-none"
          >
            Non ci sono altre clip disponibili nella cronologia caricata.
          </p>
          <div
            v-if="quickSlotReplacementOccupant"
            class="quick-clips-replacement-conflict q-mt-md"
            role="status"
          >
            Lo slot {{ quickSlotReplacementSlot }} è occupato da
            <strong>{{
              formatQuickSlotSummary(quickSlotReplacementOccupant)
            }}</strong
            >. Conferma la sostituzione per continuare.
          </div>
        </q-card-section>
        <q-card-actions align="right">
          <q-btn flat label="Annulla" @click="closeQuickSlotReplacement" />
          <q-btn
            v-if="quickSlotReplacementOccupant"
            unelevated
            color="primary"
            label="Conferma sostituzione"
            :disable="quickSlotMutationPending"
            :loading="quickSlotMutationPending"
            @click="confirmQuickSlotReplacement"
          />
          <q-btn
            v-else
            unelevated
            color="primary"
            label="Assegna allo slot"
            :disable="!quickSlotReplacementItemId || quickSlotMutationPending"
            :loading="quickSlotMutationPending"
            @click="attemptQuickSlotAssignment"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>

    <onboarding-tour v-model="showOnboarding" @complete="completeOnboarding" />
  </q-page>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, onMounted } from "vue";
import { useClipboardStore } from "../stores/clipboard";
import {
  THEME_NAMES,
  themes,
  applyTheme,
  isThemeName,
  type ThemeName,
} from "../themes";
import { useRouter } from "vue-router";
import { openURL } from "quasar";
import ShortcutRecorder from "../components/ShortcutRecorder.vue";
import { useFeedback } from "../composables/useFeedback";
import CategoryRuleEditor from "../components/CategoryRuleEditor.vue";
import OnboardingTour from "../components/OnboardingTour.vue";
import DesktopPairingCard from "../components/DesktopPairingCard.vue";
import SettingsSelect from "../components/settings/SettingsSelect.vue";
import SettingsSegmented from "../components/settings/SettingsSegmented.vue";
import { openBrowserShortcutSettings } from "../shared/browser-shortcut-settings";
import { createDefaultUserSettings } from "../shared/data-contracts";
import { ONBOARDING_VERSION } from "../shared/onboarding";
import { APP_VERSION } from "../shared/version";
import type { QuickSlotView } from "../shared/quick-armory";
import {
  QUICK_SLOT_NUMBERS,
  type QuickSlotNumber,
} from "../shared/quick-slots";
import browser from "webextension-polyfill";
import {
  formatAbsoluteDate,
  formatRelativeTime,
} from "../shared/history-date";

const store = useClipboardStore();
const router = useRouter();
const feedback = useFeedback();
const confirmClear = ref(false);
const confirmReset = ref(false);
const showOnboarding = ref(false);
const isFirefox = ref(false);
const shortcutList = ref<{ name: string; label: string; key: string }[]>([]);
const previewPinned = ref(true);
const previewOpen = ref(true);
const quickSlotReplacementSlot = ref<QuickSlotNumber | null>(null);
const quickSlotReplacementItemId = ref<string | null>(null);
const quickSlotReplacementOccupant = ref<QuickSlotView | null>(null);
const quickSlotMutationPending = ref(false);
let quickSlotRequestGeneration = 0;
let saveNoticeTimer: ReturnType<typeof setTimeout> | null = null;

const shortcutLabels: Record<string, string> = {
  _execute_action: "Apri la finestra popup",
  "toggle-tooltip": "Apri/chiudi Tooltip",
  "toggle-armory": "Apri/chiudi Quick Armory",
};

const quickSlotNumbers = QUICK_SLOT_NUMBERS;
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
const armoryModeOptions = [
  {
    label: "Cronologico",
    value: "chronological",
    description: "Mostra le clip recenti in ordine cronologico.",
  },
  {
    label: "Solo assegnate",
    value: "assigned",
    description: "Mostra solo le clip assegnate agli slot.",
  },
  {
    label: "Misto",
    value: "mixed",
    description: "Alterna gli slot assegnati e le clip recenti.",
  },
];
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
const tooltipToggleOptions = [
  { key: "tooltipShowIcon", label: "Mostra l’icona nei campi di testo" },
  {
    key: "tooltipOpenOnFocus",
    label: "Apri il Tooltip quando un campo di testo riceve il focus",
  },
] as const;
const themePreviewColors = [
  "--cb-primary",
  "--cb-secondary",
  "--cb-accent",
] as const;

const quickSlotReplacementOptions = computed(() => {
  const occupiedItemId = quickSlotReplacementSlot.value
    ? quickSlotOccupant(quickSlotReplacementSlot.value)?.item.id
    : undefined;
  return store.items
    .filter((item) => item.id !== occupiedItemId)
    .map((item) => ({
      value: item.id,
      label: formatHistoryItemSummary(item.type, item.content),
    }));
});

onMounted(async () => {
  isFirefox.value = navigator.userAgent.includes("Firefox");
  await store.loadSettings();
  try {
    const commands = await browser.commands.getAll();
    shortcutList.value = commands.filter((cmd) => !/^paste-item-[1-9]$/.test(cmd.name)).map((cmd) => ({
      name: cmd.name,
      label: shortcutLabels[cmd.name] || cmd.description || cmd.name,
      key: cmd.shortcut || "Non assegnata",
    }));
  } catch {
    shortcutList.value = [
      { name: "_execute_action", label: "Apri la finestra popup", key: "Ctrl+Shift+Y" },
      { name: "toggle-tooltip", label: "Apri/chiudi Tooltip", key: "Ctrl+Shift+V" },
      {
        name: "toggle-armory",
        label: "Apri/chiudi Quick Armory",
        key: "Ctrl+Shift+K",
      },
    ];
  }

  await Promise.allSettled([
    store.reloadHistorySnapshot(),
    store.loadQuickSlots(),
  ]);
});

function onShortcutUpdate(name: string, shortcut: string) {
  if (isFirefox.value) return;
  const cmd = chrome?.commands?.update;
  if (cmd) {
    cmd({ name, shortcut }, () => {
      if (chrome.runtime.lastError) {
        feedback.error({
          message: `Impossibile aggiornare la scorciatoia: ${chrome.runtime.lastError.message}`,
          position: "top",
          timeout: 3000,
        });
      } else {
        feedback.success({
          message:
            "Scorciatoia aggiornata. Le modifiche potrebbero essere applicate dopo aver ricaricato l'estensione.",
          position: "top",
          timeout: 3000,
        });
        const entry = shortcutList.value.find((s) => s.name === name);
        if (entry) entry.key = shortcut;
      }
    });
  } else {
    feedback.warning({
      message:
        "Per personalizzare le scorciatoie serve Chrome 108 o successivo. Aggiornale in chrome://extensions/shortcuts.",
      position: "top",
      timeout: 5000,
    });
  }
}

const tooltipOptions = [
  {
    label: "Sopra il campo",
    value: "above-input",
    description: "Mostra il Tooltip sopra il campo selezionato.",
  },
  {
    label: "Sotto il campo",
    value: "below-input",
    description: "Mostra il Tooltip sotto il campo selezionato.",
  },
  {
    label: "Angolo in alto a sinistra",
    value: "top-left",
    description: "Fissa il Tooltip nell'angolo in alto a sinistra.",
  },
  {
    label: "Angolo in alto a destra",
    value: "top-right",
    description: "Fissa il Tooltip nell'angolo in alto a destra.",
  },
  {
    label: "Angolo in basso a sinistra",
    value: "bottom-left",
    description: "Fissa il Tooltip nell'angolo in basso a sinistra.",
  },
  {
    label: "Angolo in basso a destra",
    value: "bottom-right",
    description: "Fissa il Tooltip nell'angolo in basso a destra.",
  },
  {
    label: "Centro dello schermo",
    value: "center",
    description: "Centra il Tooltip sullo schermo.",
  },
];

const previewTheme = computed(() => themes[store.settings.themeName]);
const tooltipPreviewStyle = computed(() => ({
  "--preview-bg": previewTheme.value["--cb-bg"],
  "--preview-surface": previewTheme.value["--cb-surface"],
  "--preview-elevated": previewTheme.value["--cb-elevated"],
  "--preview-primary": previewTheme.value["--cb-primary"],
  "--preview-text": previewTheme.value["--cb-text"],
  "--preview-muted": previewTheme.value["--cb-text-muted"],
  "--preview-border": previewTheme.value["--cb-border"],
}));

function selectTheme(name: ThemeName) {
  store.settings.themeName = name;
  applyTheme(name);
  void saveSettingsWithFeedback();
}

/** Roving tabindex: the checked theme (the first one for a legacy id) is the group's tab stop. */
const focusableTheme = computed<ThemeName>(() =>
  isThemeName(store.settings.themeName)
    ? store.settings.themeName
    : THEME_NAMES[0],
);

/** Radiogroup keys: arrows and Home/End move the choice together with focus. */
function onThemeKeydown(event: KeyboardEvent) {
  const group = event.currentTarget as HTMLElement;
  const current = (event.target as HTMLElement).closest<HTMLElement>(
    "[data-theme-name]",
  );
  if (!current) return;
  const count = THEME_NAMES.length;
  const index = THEME_NAMES.indexOf(current.dataset.themeName as ThemeName);
  let target: number;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      target = index + 1;
      break;
    case "ArrowLeft":
    case "ArrowUp":
      target = index - 1;
      break;
    case "Home":
      target = 0;
      break;
    case "End":
      target = count - 1;
      break;
    default:
      return;
  }
  event.preventDefault();
  const next = THEME_NAMES[(target + count) % count];
  selectTheme(next);
  void nextTick(() =>
    group.querySelector<HTMLElement>(`[data-theme-name="${next}"]`)?.focus(),
  );
}

async function saveSettingsWithFeedback() {
  const success = await store.saveSettings();
  if (success) {
    queueSavedNotification();
    return;
  }

  feedback.error({
    message: "Impossibile salvare le impostazioni.",
    position: "top",
    timeout: 0,
    actions: [
      {
        label: "Riprova",
        color: "primary",
        handler: () => void saveSettingsWithFeedback(),
      },
    ],
  });
}

function queueSavedNotification() {
  if (saveNoticeTimer) clearTimeout(saveNoticeTimer);
  saveNoticeTimer = setTimeout(() => {
    feedback.success({
      message: "Impostazioni salvate",
      position: "top",
      timeout: 1200,
    });
    saveNoticeTimer = null;
  }, 450);
}

function quickSlotOccupant(slot: QuickSlotNumber): QuickSlotView | undefined {
  return store.quickSlots.find((entry) => entry.slot === slot);
}

function formatQuickSlotSummary(slot: QuickSlotView): string {
  return formatHistoryItemSummary(slot.item.type, slot.item.preview);
}

const historyItemTypeLabels: Record<string, string> = {
  text: "Testo",
  link: "Link",
  code: "Codice",
  image: "Immagine",
  file: "File",
};

function formatHistoryItemSummary(type: string, preview: string): string {
  const typeLabel = historyItemTypeLabels[type] ?? type;
  if (type === "image") return typeLabel;
  const normalized = preview.replace(/\s+/g, " ").trim();
  if (!normalized) return typeLabel;
  const bounded =
    normalized.length > 120 ? `${normalized.slice(0, 119)}…` : normalized;
  return `${typeLabel}: ${bounded}`;
}

function openQuickSlotReplacement(slot: QuickSlotNumber) {
  quickSlotRequestGeneration += 1;
  quickSlotReplacementSlot.value = slot;
  quickSlotReplacementItemId.value = null;
  quickSlotReplacementOccupant.value = null;
  quickSlotMutationPending.value = false;
}

function onQuickSlotReplacementVisibility(open: boolean) {
  if (!open) closeQuickSlotReplacement();
}

function closeQuickSlotReplacement() {
  quickSlotRequestGeneration += 1;
  quickSlotReplacementSlot.value = null;
  quickSlotReplacementItemId.value = null;
  quickSlotReplacementOccupant.value = null;
  quickSlotMutationPending.value = false;
}

function onQuickSlotReplacementItemChange(itemId: string | null) {
  quickSlotRequestGeneration += 1;
  quickSlotReplacementItemId.value = itemId;
  quickSlotReplacementOccupant.value = null;
  quickSlotMutationPending.value = false;
}

async function attemptQuickSlotAssignment() {
  const slot = quickSlotReplacementSlot.value;
  const itemId = quickSlotReplacementItemId.value;
  if (
    !slot ||
    !itemId ||
    quickSlotReplacementOccupant.value ||
    quickSlotMutationPending.value
  )
    return;

  await saveQuickSlotAssignment(false);
}

async function confirmQuickSlotReplacement() {
  const slot = quickSlotReplacementSlot.value;
  const itemId = quickSlotReplacementItemId.value;
  if (
    !slot ||
    !itemId ||
    !quickSlotReplacementOccupant.value ||
    quickSlotMutationPending.value
  )
    return;

  await saveQuickSlotAssignment(true);
}

async function saveQuickSlotAssignment(replace: boolean) {
  const slot = quickSlotReplacementSlot.value;
  const itemId = quickSlotReplacementItemId.value;
  if (!slot || !itemId) return;

  const requestGeneration = ++quickSlotRequestGeneration;
  quickSlotMutationPending.value = true;
  try {
    const response = await store.assignQuickSlot(slot, itemId, replace);
    if (!isCurrentQuickSlotRequest(requestGeneration, itemId, slot)) return;
    if (!response.success) {
      if (
        !replace &&
        response.error === "Quick slot is occupied" &&
        response.occupant
      ) {
        quickSlotReplacementOccupant.value = response.occupant;
        return;
      }
      feedback.error({
        message:
          response.error || "Impossibile sostituire lo slot Quick Armory",
        position: "top",
        timeout: 3000,
      });
      return;
    }
    feedback.success({
      message: `Slot ${slot} aggiornato`,
      position: "top",
      timeout: 2000,
    });
    closeQuickSlotReplacement();
  } catch {
    if (!isCurrentQuickSlotRequest(requestGeneration, itemId, slot)) return;
    feedback.error({
      message: "Impossibile sostituire lo slot Quick Armory",
      position: "top",
      timeout: 3000,
    });
  } finally {
    if (isCurrentQuickSlotRequest(requestGeneration, itemId, slot))
      quickSlotMutationPending.value = false;
  }
}

function isCurrentQuickSlotRequest(
  generation: number,
  itemId: string,
  slot: QuickSlotNumber,
): boolean {
  return (
    quickSlotRequestGeneration === generation &&
    quickSlotReplacementSlot.value === slot &&
    quickSlotReplacementItemId.value === itemId
  );
}

function isCurrentQuickSlotMutation(generation: number): boolean {
  return quickSlotRequestGeneration === generation;
}

async function clearQuickSlot(slot: QuickSlotNumber) {
  if (quickSlotMutationPending.value) return;

  const requestGeneration = ++quickSlotRequestGeneration;
  quickSlotMutationPending.value = true;
  try {
    const response = await store.removeQuickSlot(slot);
    if (!isCurrentQuickSlotMutation(requestGeneration)) return;
    if (!response.success) {
      feedback.error({
        message:
          response.error || "Impossibile cancellare lo slot Quick Armory",
        position: "top",
        timeout: 3000,
      });
      return;
    }
    feedback.success({
      message: `Slot ${slot} cancellato`,
      position: "top",
      timeout: 2000,
    });
  } catch {
    if (!isCurrentQuickSlotMutation(requestGeneration)) return;
    feedback.error({
      message: "Impossibile cancellare lo slot Quick Armory",
      position: "top",
      timeout: 3000,
    });
  } finally {
    if (isCurrentQuickSlotMutation(requestGeneration))
      quickSlotMutationPending.value = false;
  }
}

let clearingAllData = false;
async function onClearAllData() {
  if (clearingAllData) return;
  clearingAllData = true;
  const previous = store.items;
  store.items = [];
  try {
    await store.saveToStorage();
    feedback.success({ message: "Cronologia eliminata", timeout: 1600 });
  } catch {
    store.items = previous;
    feedback.error({ message: "Impossibile eliminare la cronologia. Riprova.", timeout: 5000 });
  } finally {
    clearingAllData = false;
  }
}

async function onResetSettings() {
  store.settings = createDefaultUserSettings();
  applyTheme(store.settings.themeName);
  await saveSettingsWithFeedback();
}

async function completeOnboarding() {
  store.settings.onboardingVersion = ONBOARDING_VERSION;
  await saveSettingsWithFeedback();
}

async function copyShortcutSettingsUrl() {
  try {
    await navigator.clipboard.writeText("chrome://extensions/shortcuts");
    feedback.success({ message: "Indirizzo copiato." });
  } catch {
    feedback.error({ message: "Impossibile copiare l'indirizzo." });
  }
}

async function openShortcutSettings() {
  const result = await openBrowserShortcutSettings(browser);
  if (result === "unsupported") {
    feedback.warning({
      message:
        "Apri il gestore componenti aggiuntivi di Firefox e scegli «Gestisci scorciatoie dell’estensione» per configurarle.",
      position: "top",
      timeout: 7000,
    });
  }
}

function openLink(url: string) {
  openURL(url);
}
</script>

<style lang="scss" scoped>
.settings-page {
  height: 100vh;
  background: var(--cb-bg);
}

.settings-header {
  background: var(--cb-surface);
  position: relative;
  border-bottom: 1px solid var(--cb-border);
  min-height: 48px;
}

.settings-header > span {
  font-family: var(--cb-font-display);
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
}

.section-label {
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-xs);
  font-weight: 600;
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
  color: var(--cb-text-muted);
  margin-bottom: var(--cb-space-2);
}

.settings-card {
  background: var(--cb-surface) !important;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  box-shadow: var(--cb-shadow-sm);
  position: relative;
  overflow: hidden;
}

.settings-card::before,
.settings-header::before {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 2px;
  background: linear-gradient(90deg, var(--cb-primary), transparent 70%);
  opacity: var(--cb-hud-accent);
  pointer-events: none;
}

.theme-swatch {
  display: block;
  width: 100%;
  border: 2px solid transparent;
  border-radius: var(--cb-radius-lg);
  padding: var(--cb-space-1);
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  appearance: none;
  // Invisible here, but kept visible in forced-colors mode.
  outline: 2px solid transparent;
  outline-offset: 2px;
  transition: border-color var(--cb-motion-base) var(--cb-ease);
  text-align: center;

  &.active {
    border-color: var(--swatch-accent);
    box-shadow: var(--swatch-glow);
  }

  &:focus-visible {
    box-shadow: var(--cb-focus-ring);
  }
}

.swatch-preview {
  border-radius: var(--cb-radius-md);
  padding: var(--cb-space-2);
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.swatch-bar {
  display: block;
  height: 4px;
  border-radius: var(--cb-radius-sm);
}

.swatch-label {
  display: block;
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-xs);
  margin-top: var(--cb-space-1);
  color: var(--cb-text);
}

.preview-card {
  border-radius: var(--cb-radius-lg);
  border: 1px solid;
  padding: var(--cb-space-3);
}

.settings-help {
  color: var(--cb-text-muted);
  font-size: var(--cb-font-sm);
  line-height: 1.4;
}

.quick-clips-slot-count {
  color: var(--cb-text-muted);
  font-size: var(--cb-font-sm);
}

.quick-clips-slot-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--cb-space-2);
}

.quick-clips-slot {
  min-height: 112px;
  padding: var(--cb-space-2);
  border: 1px dashed var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  color: var(--cb-text-muted);

  &--occupied {
    border-style: solid;
    border-color: var(--cb-primary);
    box-shadow: var(--cb-glow);
    color: var(--cb-text);
  }
}

.quick-clips-slot__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: inherit;
  font-size: var(--cb-font-xs);
  font-weight: 600;
}

.quick-clips-slot__summary,
.quick-clips-slot__empty {
  min-height: 34px;
  margin: 7px 0;
  overflow: hidden;
  color: inherit;
  font-size: var(--cb-font-xs);
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.quick-clips-slot__empty {
  display: flex;
  align-items: center;
}

.quick-clips-slot__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
}

.tooltip-preview {
  width: 100%;
  min-height: 168px;
  padding: var(--cb-space-3);
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  display: flex;
  align-items: center;
  justify-content: center;

  &.preview-position-top-left {
    align-items: flex-start;
    justify-content: flex-start;
  }

  &.preview-position-top-right {
    align-items: flex-start;
    justify-content: flex-end;
  }

  &.preview-position-bottom-left,
  &.preview-position-above-input {
    align-items: flex-end;
    justify-content: flex-start;
  }

  &.preview-position-bottom-right,
  &.preview-position-below-input {
    align-items: flex-end;
    justify-content: flex-end;
  }

  &.compact {
    .tooltip-preview-body {
      gap: 6px;
      padding: 8px;
    }

    .preview-item-copy {
      display: none;
    }
  }
}

.tooltip-preview > .tooltip-preview-header,
.tooltip-preview-body {
  color: var(--preview-text);
}

.tooltip-preview-header {
  display: none;
}

.tooltip-preview::before {
  content: "";
}

.tooltip-preview {
  .tooltip-preview-header,
  .tooltip-preview-body {
    width: min(260px, 100%);
  }

  .tooltip-preview-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 10px;
    border: 1px solid var(--preview-border);
    border-bottom: 0;
    border-radius: var(--cb-radius-lg) var(--cb-radius-lg) 0 0;
    background: var(--preview-bg);
    color: var(--preview-text);
    font-size: var(--cb-font-sm);
    font-family: var(--cb-font-display);
    text-transform: var(--cb-label-transform);
    letter-spacing: var(--cb-label-tracking);
    font-weight: 600;
  }

  .tooltip-preview-body {
    border: 1px solid var(--preview-border);
    border-radius: 0 0 var(--cb-radius-lg) var(--cb-radius-lg);
    background: var(--preview-bg);
    padding: 10px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
}

.tooltip-preview-search {
  min-height: 30px;
  padding: 6px 8px;
  border: 1px solid var(--preview-border);
  border-radius: var(--cb-radius-md);
  color: var(--preview-muted);
  background: var(--preview-surface);
  font-size: var(--cb-font-sm);
}

.tooltip-preview-item {
  display: grid;
  grid-template-columns: 18px minmax(0, 1fr) 18px;
  align-items: center;
  gap: var(--cb-space-2);
  padding: var(--cb-space-2);
  border: 1px solid var(--preview-border);
  border-radius: var(--cb-radius-md);
  background: var(--preview-surface);
  color: var(--preview-text);

  &.pinned {
    border-color: var(--preview-primary);
    box-shadow: var(--cb-glow);
  }
}

.preview-item-title {
  font-size: var(--cb-font-sm);
  font-family: var(--cb-font-display);
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
  font-weight: 600;
}

.preview-item-copy {
  color: var(--preview-muted);
  font-size: var(--cb-font-xs);
}

.preview-header {
  font-weight: 600;
  font-size: var(--cb-font-lg);
  font-family: var(--cb-font-display);
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
}

.preview-text {
  font-size: var(--cb-font-sm);
  margin-top: 4px;
}

.color-dot {
  width: 12px;
  height: 12px;
  border-radius: var(--cb-radius-sm);
  display: inline-block;
}

.link {
  color: var(--cb-primary);
  text-decoration: none;
  font-size: var(--cb-font-md);

  &:hover {
    text-decoration: underline;
  }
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
  display: block;
  background: var(--cb-toggle-thumb);
  box-shadow: var(--cb-shadow-sm);
}

.q-toggle {
  color: var(--cb-text);
}

:deep(.q-field__label) {
  color: var(--cb-text-muted) !important;
}

:deep(.q-field__native) {
  color: var(--cb-text) !important;
}

:deep(.q-field--outlined .q-field__control) {
  background: var(--cb-elevated);
  border-color: var(--cb-border);
}
</style>
