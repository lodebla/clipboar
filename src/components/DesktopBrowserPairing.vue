<template>
  <div class="desktop-browser-pairing">
    <template v-if="pairing">
      <p v-if="!pairing.available">
        Per associare un browser è necessario l'archivio chiavi di Windows.
      </p>
      <template v-else>
        <p>
          Impronta di questo computer:
          <strong class="pairing-fingerprint" data-testid="desktop-fingerprint">{{
            pairing.desktopFingerprint
          }}</strong>
        </p>
        <template v-if="pairing.code && pairing.code.expiresAt > now">
          <p>Inserisci questo codice nel browser:</p>
          <strong class="text-h4 pairing-code" data-testid="pairing-code">{{
            pairing.code.code
          }}</strong>
          <p>
            Scade tra
            {{ Math.ceil((pairing.code.expiresAt - now) / 60000) }} min.
          </p>
          <q-btn label="Annulla" outline :disable="busy" @click="cancel" />
        </template>
        <q-btn
          v-else
          label="Associa un browser"
          color="primary"
          :disable="busy"
          @click="start"
        />

        <template v-if="pairing.pending.length">
          <h3 class="text-subtitle1 q-mb-none pairing-heading">In attesa di approvazione</h3>
          <p>
            Approva solo se nel browser è mostrata la stessa impronta digitale.
          </p>
          <div v-for="browser in pairing.pending" :key="browser.pairingId">
            <strong>{{ browser.label }}</strong>
            <span data-testid="pairing-pending-fingerprint">
              — {{ browser.fingerprint }}</span
            >
            <div class="row q-gutter-sm">
              <q-btn
                :aria-label="`Approva ${browser.label}`"
                label="Approva"
                outline
                @click="approve(browser.pairingId)"
              />
              <q-btn
                :aria-label="`Rifiuta ${browser.label}`"
                label="Rifiuta"
                outline
                @click="reject(browser.pairingId)"
              />
            </div>
          </div>
        </template>
        <template v-if="pairing.paired.length">
          <h3 class="text-subtitle1 q-mb-none pairing-heading">Browser associati</h3>
          <div v-for="browser in pairing.paired" :key="browser.pairingId">
            <strong>{{ browser.label }}</strong>
            <span> — {{ browser.fingerprint }}</span>
            <p>
              Associato il
              {{ new Date(browser.pairedAt).toLocaleDateString("it-IT") }}
            </p>
            <q-btn
              v-if="revocable"
              :aria-label="`Revoca ${browser.label}`"
              label="Revoca"
              color="negative"
              outline
              @click="revoke(browser.pairingId, browser.label)"
            />
          </div>
        </template>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
/**
 * Browser pairing on the desktop: code, fingerprint check, approval, and
 * revocation. Shared by Settings and first-run onboarding; reports outcomes
 * through `notice`/`error` and every new state via `change`.
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import type { DesktopPairingState } from "../shared/pairing-contracts";

withDefaults(defineProps<{ revocable?: boolean }>(), { revocable: true });
const emit = defineEmits<{
  notice: [message: string];
  error: [message: string];
  change: [state: DesktopPairingState];
}>();

const pairing = ref<DesktopPairingState | null>(null);
const now = ref(Date.now());
const busy = ref(false);

function show(state: DesktopPairingState): void {
  pairing.value = state;
  emit("change", state);
}

async function load(): Promise<boolean> {
  try {
    show(await window.clipboardDesktop.getPairingState());
    return true;
  } catch {
    emit("error", "Impossibile caricare i browser associati.");
    return false;
  }
}

async function act(
  action: () => Promise<DesktopPairingState | void>,
  done?: string,
): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  try {
    const state = await action();
    if (state) show(state);
    else if (!(await load())) return;
    if (done) emit("notice", done);
  } catch (error) {
    emit("error", error instanceof Error ? error.message : "Operazione non riuscita. Riprova.");
  } finally {
    busy.value = false;
  }
}

const start = () =>
  act(async () => void (await window.clipboardDesktop.startPairing()), "Codice di associazione creato.");
const cancel = () => act(() => window.clipboardDesktop.cancelPairing(), "Associazione annullata.");
const approve = (pairingId: string) =>
  act(
    () => window.clipboardDesktop.approvePairing(pairingId),
    "Browser approvato.",
  );
const reject = (pairingId: string) =>
  act(
    () => window.clipboardDesktop.rejectPairing(pairingId),
    "Richiesta rifiutata.",
  );
function revoke(pairingId: string, label: string): Promise<void> {
  if (!window.confirm(`Revocare l'associazione di ${label}?`))
    return Promise.resolve();
  return act(
    () => window.clipboardDesktop.revokePairing(pairingId),
    "Browser revocato.",
  );
}

let clock: ReturnType<typeof setInterval> | undefined;
let unsubscribe: (() => void) | undefined;
onMounted(() => {
  void load();
  clock = setInterval(() => {
    now.value = Date.now();
  }, 1000);
  unsubscribe = window.clipboardDesktop.onPairingChanged(() => void load());
});
onBeforeUnmount(() => {
  if (clock !== undefined) clearInterval(clock);
  unsubscribe?.();
});
</script>

<style scoped>
.pairing-fingerprint,
.pairing-code {
  font-family: var(--cb-font-mono);
  overflow-wrap: anywhere;
}

.pairing-heading {
  font-family: var(--cb-font-display);
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
}
</style>
