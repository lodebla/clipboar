<template>
  <div v-if="runtimeAvailable">
    <div class="section-label">App desktop</div>
    <q-card flat class="settings-card q-mb-md">
      <q-card-section>
        <p v-if="!pairingState" class="text-caption">Caricamento associazione…</p>
        <template v-else-if="canEnterCode">
          <p class="text-caption">
            Apri Impostazioni → Browser associati nell'app desktop per ottenere il codice.
          </p>
          <label for="desktop-pairing-code">Codice di associazione</label>
          <input
            id="desktop-pairing-code"
            v-model="code"
            data-testid="pairing-code-input"
            aria-label="Codice di associazione desktop"
            class="pairing-code-input"
            type="text"
            inputmode="text"
            autocomplete="off"
            maxlength="8"
            @input="normalizeCode"
          />
          <q-btn
            label="Associa"
            aria-label="Associa browser al desktop"
            color="primary"
            :disable="busy || !validCode"
            @click="act(CLIPBOARD_MESSAGES.nativePair, { code })"
          />
        </template>
        <template v-else-if="pairingState.status === 'awaiting-desktop'">
          <p>Approva nel desktop il browser con la stessa impronta digitale:</p>
          <p data-testid="browser-fingerprint" class="pairing-fingerprint">
            {{ pairingState.browserFingerprint || "Non disponibile" }}
          </p>
        </template>
        <template v-else-if="pairingState.status === 'awaiting-confirmation'">
          <p>Confronta questa impronta digitale con quella in Impostazioni nell'app desktop, poi conferma:</p>
          <p data-testid="desktop-fingerprint" class="pairing-fingerprint">
            {{ pairingState.desktopFingerprint || "Non disponibile" }}
          </p>
          <q-btn
            label="Conferma"
            aria-label="Conferma impronta desktop"
            color="primary"
            :disable="busy || !pairingState.desktopFingerprint"
            @click="act(CLIPBOARD_MESSAGES.nativePairConfirm)"
          />
          <q-btn
            label="Annulla"
            aria-label="Annulla associazione desktop"
            flat
            :disable="busy"
            @click="act(CLIPBOARD_MESSAGES.nativeUnpair)"
          />
        </template>
        <template v-else-if="pairingState.status === 'paired'">
          <p>Browser associato all'app desktop.</p>
          <p>Impronta browser: <strong data-testid="browser-fingerprint" class="pairing-fingerprint">{{ pairingState.browserFingerprint || "Non disponibile" }}</strong></p>
          <p>Impronta desktop: <strong data-testid="desktop-fingerprint" class="pairing-fingerprint">{{ pairingState.desktopFingerprint || "Non disponibile" }}</strong></p>
          <p>{{ pairingState.session === "open" ? "Sessione cifrata sbloccata" : "Sessione non attiva" }}</p>
          <q-btn
            label="Dissocia"
            aria-label="Dissocia browser dal desktop"
            outline
            :disable="busy"
            @click="confirmUnpair = true"
          />
        </template>
        <p v-if="errorMessage" role="alert" class="text-negative q-mt-sm">{{ errorMessage }}</p>
      </q-card-section>
    </q-card>
    <q-dialog v-model="confirmUnpair">
      <q-card>
        <q-card-section>
          <p>Vuoi dissociare questo browser dall'app desktop?</p>
          <p class="text-caption">
            L'associazione viene rimossa da questo browser. Per revocarla anche sul computer usa "Revoca" in
            Impostazioni → Browser associati; per associarlo di nuovo servirà un nuovo codice approvato sul desktop.
          </p>
          <q-btn label="Indietro" aria-label="Annulla dissociazione" flat @click="confirmUnpair = false" />
          <q-btn label="Dissocia" aria-label="Conferma dissociazione" color="negative" :disable="busy" @click="unpair" />
        </q-card-section>
      </q-card>
    </q-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { CLIPBOARD_MESSAGES } from "../shared/clipboard-messages";
import type { BrowserPairingState } from "../shared/pairing-contracts";

type PairingResponse = { success: boolean; state?: BrowserPairingState; error?: string };
const runtimeAvailable = typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function";
const pairingState = ref<BrowserPairingState | null>(null);
const code = ref("");
const busy = ref(false);
const confirmUnpair = ref(false);
const requestError = ref<string | null>(null);
const canEnterCode = computed(() => ["unpaired", "rejected", "error"].includes(pairingState.value?.status ?? ""));
const validCode = computed(() => /^[0-9A-Z]{8}$/.test(code.value));
const errorMessage = computed(() => {
  const error = requestError.value || pairingState.value?.error;
  if (!error && pairingState.value?.status !== "rejected" && pairingState.value?.status !== "error") return "";
  switch (error) {
    case "CODE_REJECTED": return "Codice rifiutato. Verifica il codice nell'app desktop.";
    case "NOT_CONNECTED": return "Nessuna connessione con l'app desktop.";
    case "EXPIRED": return "Codice scaduto. Richiedine uno nuovo nell'app desktop.";
    default: return "Impossibile completare l'associazione. Riprova.";
  }
});

function normalizeCode(event: Event) {
  const input = event.target;
  if (!(input instanceof HTMLInputElement)) return;
  code.value = input.value.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8);
  input.value = code.value;
}

function send(type: string, data?: { code: string }): Promise<PairingResponse> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(data ? { type, data } : { type }, (response: PairingResponse | undefined) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: "NOT_CONNECTED" });
          return;
        }
        resolve(response ?? { success: false });
      });
    } catch {
      resolve({ success: false, error: "NOT_CONNECTED" });
    }
  });
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
let mounted = false;
let fetching = false;
let requestRevision = 0;
async function refresh() {
  if (fetching || busy.value) return;
  fetching = true;
  const revision = requestRevision;
  try {
    const response = await send(CLIPBOARD_MESSAGES.nativePairingState);
    if (!mounted || busy.value || revision !== requestRevision) return;
    if (response.state) pairingState.value = response.state;
    requestError.value = response.success ? null : response.error || "UNKNOWN";
    if (!response.success && !response.state && !pairingState.value) {
      pairingState.value = { status: "error", browserFingerprint: null, session: "none" };
    }
  } finally {
    fetching = false;
  }
}
async function act(type: string, data?: { code: string }) {
  if (busy.value) return;
  requestRevision++;
  busy.value = true;
  try {
    const response = await send(type, data);
    if (!mounted) return;
    if (response.state) pairingState.value = response.state;
    requestError.value = response.success ? null : response.error || "UNKNOWN";
    if (response.success && type === CLIPBOARD_MESSAGES.nativePair) code.value = "";
  } finally {
    busy.value = false;
  }
}
async function unpair() {
  await act(CLIPBOARD_MESSAGES.nativeUnpair);
  if (!requestError.value) confirmUnpair.value = false;
}
watch(() => pairingState.value?.status, (status) => {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  if (mounted && (status === "awaiting-desktop" || status === "awaiting-confirmation")) {
    pollTimer = setInterval(() => void refresh(), 2000);
  }
});
onMounted(() => {
  if (!runtimeAvailable) return;
  mounted = true;
  void refresh();
});
onUnmounted(() => {
  mounted = false;
  if (pollTimer) clearInterval(pollTimer);
});
</script>

<style scoped>
.section-label {
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-xs);
  font-weight: 600;
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
  color: var(--cb-text-muted);
  margin-bottom: 8px;
}
.settings-card {
  position: relative;
  overflow: hidden;
  background: var(--cb-surface) !important;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  box-shadow: var(--cb-shadow-md);
}
.settings-card::before {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 2px;
  background: linear-gradient(90deg, var(--cb-primary), transparent 70%);
  opacity: var(--cb-hud-accent);
  pointer-events: none;
}
.pairing-code-input {
  display: block;
  width: 100%;
  max-width: 12rem;
  margin: 0.35rem 0 0.75rem;
  padding: 0.4rem 0.6rem;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-sm);
  color: var(--cb-text);
  font-family: var(--cb-font-mono);
  font-size: var(--cb-font-sm);
  background: var(--cb-surface);
  letter-spacing: 0.1em;
}
.pairing-fingerprint {
  overflow-wrap: anywhere;
  font-family: var(--cb-font-mono);
  letter-spacing: 0.04em;
}
</style>
