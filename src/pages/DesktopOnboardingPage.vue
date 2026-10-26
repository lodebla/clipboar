<template>
  <div class="onboarding-surface">
    <main class="desktop-onboarding setup-flow">
      <header>
        <div class="eyebrow-row">
          <span class="eyebrow">BENVENUTO IN CLIPBOARD MANAGER</span
          ><span class="step-caption"
            >Passo {{ index + 1 }} di {{ STEPS.length }}</span
          >
        </div>
        <h1>Configurazione iniziale</h1>
        <p class="subtitle">
          Cinque piccoli passi per rendere tuoi gli appunti.
        </p>
        <SetupProgress
          :current="index + 1"
          :total="STEPS.length"
          label="Configurazione iniziale"
          test-id="onboarding-stepper"
        />
      </header>
      <p v-if="error" class="text-negative" role="alert">{{ error }}</p>
      <p v-if="notice" class="text-positive" role="status">{{ notice }}</p>

      <template v-if="!state">
        <p>Caricamento…</p>
      </template>

      <Transition name="step" mode="out-in">
        <div :key="current" class="step-content">
          <section
            v-if="state && current === 'login'"
            class="setup-card"
            data-testid="onboarding-login"
          >
            <h2 class="text-h6">Avvio con Windows</h2>
            <p>
              ClipBoard Manager vive nell'area di notifica: per catturare gli
              appunti deve essere in esecuzione. Con l'avvio automatico parte
              all'accesso a Windows, senza finestre.
            </p>
            <q-toggle
              v-model="launchAtLogin"
              label="Avvia all'accesso a Windows"
              data-testid="onboarding-launch-at-login"
            />
          </section>

          <section
            v-else-if="current === 'pairing'"
            class="setup-card"
            data-testid="onboarding-pairing"
          >
            <h2 class="text-h6">Collega il browser</h2>
            <p>
              Associa l'estensione del browser per condividere cronologia, Quick
              Slot e impostazioni. Nel browser apri l'estensione, scegli "App
              desktop" e inserisci il codice.
            </p>
            <DesktopBrowserPairing
              :revocable="false"
              @change="onPairing"
              @notice="showNotice"
              @error="showError"
            />
            <p v-if="paired" data-testid="onboarding-paired">
              Browser associato.
            </p>
            <p v-else-if="postponed" data-testid="onboarding-postponed">
              Associazione rimandata: la configurazione resterà incompleta
              finché non associ un browser dalle Impostazioni.
            </p>
            <button
              v-if="!paired && !postponed"
              type="button"
              class="pairing-postpone"
              data-testid="onboarding-postpone"
              @click="postponed = true"
            >
              Rimanda
            </button>
          </section>

          <section
            v-else-if="current === 'shortcuts'"
            class="setup-card"
            data-testid="onboarding-shortcuts"
          >
            <h2 class="text-h6">Scorciatoie da tastiera</h2>
            <ul>
              <li v-for="field in SHORTCUT_FIELDS" :key="field.key">
                {{ field.label }}:
                <ShortcutKeycaps :accelerator="state.shortcuts[field.key]" />
                <span
                  v-if="state.shortcutConflicts.includes(field.key)"
                  class="text-negative"
                  data-testid="onboarding-shortcut-conflict"
                >
                  non disponibile (usata da un'altra applicazione)
                </span>
              </li>
            </ul>
            <p v-if="state.shortcutConflicts.length">
              Puoi scegliere un'altra combinazione nelle Impostazioni, sezione
              Scorciatoie.
            </p>
            <p v-else data-testid="onboarding-shortcuts-ok">
              Tutte le scorciatoie sono attive.
            </p>
          </section>

          <section
            v-else-if="current === 'paste'"
            class="setup-card"
            data-testid="onboarding-paste"
          >
            <h2 class="text-h6">Incolla diretto</h2>
            <p v-if="state.directPaste" data-testid="onboarding-paste-direct">
              Incolla diretto disponibile: scegliendo una clip dal Tooltip o
              dalla Quick Armory viene incollata nella finestra in cui stavi
              scrivendo.
            </p>
            <p v-else data-testid="onboarding-paste-copy-only">
              Incolla diretto non disponibile su questo sistema: la clip scelta
              viene copiata negli appunti e la incolli tu con Ctrl+V.
            </p>
          </section>

          <section
            v-else-if="current === 'watcher'"
            class="setup-card"
            data-testid="onboarding-watcher"
          >
            <h2 class="text-h6">Mettere in pausa la cattura</h2>
            <p>
              Tutto ciò che copi entra nella cronologia. Prima di copiare
              password o dati sensibili metti in pausa la cattura con
              <ShortcutKeycaps :accelerator="state.shortcuts.pauseWatcher" /> o
              dal menu dell'area di notifica; la pausa resta attiva anche dopo
              un riavvio finché non la togli.
            </p>
          </section>
        </div>
      </Transition>

      <footer class="setup-actions">
        <button
          v-if="index < STEPS.length - 1"
          type="button"
          class="setup-primary"
          :disabled="!canContinue"
          data-testid="onboarding-next"
          @click="next"
        >
          Avanti
        </button>
        <button
          v-else
          type="button"
          class="setup-primary"
          data-testid="onboarding-finish"
          @click="finish"
        >
          Fine
        </button>
        <button
          v-if="index > 0"
          type="button"
          class="setup-secondary"
          @click="index -= 1"
        >
          Indietro
        </button>
      </footer>
    </main>
  </div>
</template>

<script setup lang="ts">
/**
 * First run, Phase B, in the Settings window once the app runs: launch at login
 * (enabled by default), browser pairing or an explicit postpone, shortcut
 * conflict check, paste capability, watcher pause. Also reachable later from
 * Settings ("Rivedi configurazione iniziale").
 */
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import DesktopBrowserPairing from "../components/DesktopBrowserPairing.vue";
import SetupProgress from "../components/SetupProgress.vue";
import ShortcutKeycaps from "../components/ShortcutKeycaps.vue";
import { useDesktopTheme } from "../composables/useDesktopTheme";
import type { DesktopPairingState } from "../shared/pairing-contracts";
import type { DesktopOnboardingState } from "../types/electron";

const STEPS = ["login", "pairing", "shortcuts", "paste", "watcher"] as const;
const SHORTCUT_FIELDS = [
  { key: "toggleTooltip", label: "Apri/chiudi Tooltip" },
  { key: "toggleArmory", label: "Apri/chiudi Quick Armory" },
  { key: "pauseWatcher", label: "Pausa/riprendi cattura" },
] as const;

const router = useRouter();
const state = ref<DesktopOnboardingState | null>(null);
const index = ref(0);
const launchAtLogin = ref(true);
const paired = ref(false);
const postponed = ref(false);
const error = ref<string | null>(null);
const notice = ref<string | null>(null);
useDesktopTheme();

const current = computed(() => STEPS[index.value]);
// Pairing is a gate: paired, or explicitly postponed.
const canContinue = computed(
  () => current.value !== "pairing" || paired.value || postponed.value,
);

function showNotice(message: string): void {
  error.value = null;
  notice.value = message;
}

function showError(message: string): void {
  notice.value = null;
  error.value = message;
}

function onPairing(pairing: DesktopPairingState): void {
  paired.value = pairing.paired.length > 0;
}

async function next(): Promise<void> {
  error.value = null;
  if (current.value === "login") {
    try {
      await window.clipboardDesktop.updateDesktopSettings({
        launchAtLogin: launchAtLogin.value,
      });
    } catch {
      showError("Impossibile salvare l'avvio automatico.");
      return;
    }
  }
  index.value += 1;
}

async function finish(): Promise<void> {
  try {
    await window.clipboardDesktop.completeOnboarding(
      paired.value ? "paired" : "postponed",
    );
    await router.replace("/desktop-settings");
  } catch {
    showError("Impossibile completare la configurazione.");
  }
}

onMounted(async () => {
  try {
    state.value = await window.clipboardDesktop.getOnboardingState();
    // First run defaults to enabled; a replay shows the current choice.
    launchAtLogin.value = state.value.active ? true : state.value.launchAtLogin;
    paired.value = state.value.browserPairing === "paired";
  } catch {
    showError("Impossibile caricare la configurazione iniziale.");
  }
});
</script>
<style src="../components/setup-flow.css"></style>

<style scoped>
.onboarding-surface {
  min-height: 100vh;
  background: var(--cb-bg);
}
.eyebrow-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.step-caption {
  color: var(--cb-text-muted);
  font-size: 11px;
}
.step-content {
  flex: 1;
}
section h2 {
  margin: 0 0 12px;
  font-size: 26px;
  font-family: var(--cb-font-display);
}
section p {
  line-height: 1.6;
}
section ul {
  padding: 0;
  list-style: none;
}
section li {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 16px 0;
  border-bottom: 1px solid var(--cb-border);
}
.pairing-postpone {
  margin-top: 12px;
  padding: 8px 16px;
  min-height: 36px;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: transparent;
  color: var(--cb-text);
  font: inherit;
  cursor: pointer;
}
</style>
