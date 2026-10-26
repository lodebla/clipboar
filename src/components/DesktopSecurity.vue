<template>
  <section class="security" aria-labelledby="settings-security">
    <h2 id="settings-security">Sicurezza</h2>
    <p data-testid="crypto-status">
      {{
        status
          ? status.mode === "encrypted"
            ? `Profilo cifrato (${status.locked ? "bloccato" : "sbloccato"}, chiave v${status.keyVersion})`
            : "Profilo non cifrato. Puoi attivare la cifratura senza perdere la cronologia."
          : failed
            ? "Stato del profilo non disponibile."
            : "Caricamento dello stato del profilo…"
      }}
    </p>
    <p
      v-if="success"
      role="status"
      data-testid="crypto-action-success"
      class="success"
    >
      {{ success }}
    </p>
    <template v-if="status?.mode === 'plain'">
      <button
        v-if="flow !== 'enable'"
        data-testid="crypto-enable-start"
        class="primary"
        :disabled="busy"
        @click="startEnable"
      >
        Attiva cifratura
      </button>
      <form
        v-else
        @submit.prevent="enableStep === 'passphrase' ? prepare() : enable()"
      >
        <h3>
          {{
            enableStep === "passphrase"
              ? "Proteggi la tua cronologia"
              : "Conserva la chiave di recupero"
          }}
        </h3>
        <SetupProgress
          :current="enableStep === 'passphrase' ? 1 : 2"
          :total="2"
          label="Attiva cifratura"
          test-id="crypto-enable-step"
        />
        <template v-if="enableStep === 'passphrase'">
          <PassphraseFields
            v-model="next"
            v-model:repeat="repeat"
            prefix="crypto-enable"
            :busy="busy"
            :attempted="attempted"
          />
          <button
            type="submit"
            class="primary"
            data-testid="crypto-enable-continue"
            :disabled="busy || !validNext"
          >
            {{ busy ? "Preparazione…" : "Continua" }}
          </button>
          <button
            type="button"
            class="text-action"
            :disabled="busy"
            @click="cancel"
          >
            Annulla
          </button>
        </template>
        <template v-else>
          <p>
            Salva la chiave prima di continuare. Non verrà mostrata di nuovo.
          </p>
          <pre data-testid="crypto-enable-recovery-key">{{ preparedKey }}</pre>
          <RecoveryKeyActions
            :recovery-key="preparedKey"
            prefix="crypto-enable"
            :busy="busy"
          />
          <label for="enable-confirmation"
            >Riscrivi la chiave di recupero per confermare</label
          >
          <input
            id="enable-confirmation"
            v-model="confirmation"
            data-testid="crypto-enable-confirmation"
            maxlength="256"
            :disabled="busy"
            autocomplete="off"
          />
          <p>
            I browser associati verranno scollegati: dopo l'attivazione dovrai
            associarli di nuovo.
          </p>
          <button
            type="submit"
            data-testid="crypto-enable-submit"
            class="primary"
            :disabled="
              busy || !validNext || !confirmation.trim() || !preparedKey
            "
          >
            {{ busy ? "Cifratura in corso…" : "Attiva cifratura" }}
          </button>
          <button
            type="button"
            class="text-action"
            data-testid="crypto-enable-back"
            :disabled="busy"
            @click="enableStep = 'passphrase'"
          >
            Indietro
          </button>
        </template>
        <p
          v-if="error"
          role="alert"
          data-testid="crypto-enable-error"
          class="error"
        >
          {{ error }}
        </p>
      </form>
    </template>
    <template v-if="status?.mode === 'encrypted'">
      <button v-if="!status.locked" :disabled="busy" @click="lock">
        Blocca ora
      </button>
      <form v-else @submit.prevent="unlock(false)">
        <label for="unlock-passphrase">Passphrase</label
        ><input
          id="unlock-passphrase"
          v-model="current"
          type="password"
          autocomplete="current-password"
          :disabled="busy"
        />
        <button type="submit" class="primary" :disabled="busy || !current">
          Sblocca
        </button>
        <label for="unlock-recovery">Chiave di recupero</label
        ><input
          id="unlock-recovery"
          v-model="recovery"
          autocomplete="off"
          maxlength="256"
          :disabled="busy"
        />
        <button
          type="button"
          :disabled="busy || !recovery"
          @click="unlock(true)"
        >
          Sblocca con chiave di recupero
        </button>
      </form>
      <button
        type="button"
        data-testid="crypto-forgot-start"
        :disabled="busy"
        @click="startForgot"
      >
        Ho dimenticato la passphrase
      </button>
      <form v-if="flow === 'forgot'" @submit.prevent="reset">
        <h3>Imposta una nuova passphrase</h3>
        <p>
          La chiave di recupero ti permette di ritrovare l'accesso alla
          cronologia.
        </p>
        <label for="forgot-recovery">Chiave di recupero</label
        ><input
          id="forgot-recovery"
          v-model="recovery"
          data-testid="crypto-forgot-recovery"
          autocomplete="off"
          maxlength="256"
          :disabled="busy"
        />
        <PassphraseFields
          v-model="next"
          v-model:repeat="repeat"
          prefix="crypto-forgot"
          :busy="busy"
          :attempted="attempted"
        />
        <p
          v-if="error"
          class="error"
          role="alert"
          data-testid="crypto-forgot-error"
        >
          {{ error }}
        </p>
        <button
          type="submit"
          class="primary"
          data-testid="crypto-forgot-submit"
          :disabled="busy || !validNext || !recovery.trim()"
        >
          {{ busy ? "Aggiornamento…" : "Reimposta passphrase" }}</button
        ><button type="button" :disabled="busy" @click="cancel">Annulla</button>
      </form>
      <form v-else-if="!status.locked" @submit.prevent="rotate">
        <h3>Cambia passphrase</h3>
        <label for="rotation-current">Passphrase attuale</label
        ><input
          id="rotation-current"
          v-model="current"
          type="password"
          autocomplete="current-password"
          :disabled="busy"
        />
        <PassphraseFields
          v-model="next"
          v-model:repeat="repeat"
          prefix="crypto-rotate"
          label="Nuova passphrase"
          :busy="busy"
          :attempted="attempted"
        />
        <button type="submit" :disabled="busy || !current || !validNext">
          Cambia passphrase
        </button>
      </form>
      <p v-if="error && flow !== 'forgot'" class="error" role="alert">
        {{ error }}
      </p>
    </template>
  </section>
</template>
<script setup lang="ts">
import { computed, ref } from "vue";
import type { CryptoStatusSnapshot } from "../types/electron";
import {
  passphraseIssue,
  PASSPHRASE_ISSUE_MESSAGES,
} from "../shared/passphrase-policy";
import PassphraseFields from "./PassphraseFields.vue";
import RecoveryKeyActions from "./RecoveryKeyActions.vue";
import SetupProgress from "./SetupProgress.vue";
defineProps<{ status: CryptoStatusSnapshot | null; failed: boolean }>();
const emit = defineEmits<{ changed: [] }>();
const busy = ref(false);
const attempted = ref(false);
const flow = ref<"enable" | "forgot" | null>(null);
const enableStep = ref<"passphrase" | "recovery">("passphrase");
const current = ref("");
const next = ref("");
const repeat = ref("");
const recovery = ref("");
const preparedKey = ref("");
const confirmation = ref("");
const error = ref("");
const success = ref("");
const validNext = computed(
  () => !passphraseIssue(next.value) && next.value === repeat.value,
);
const messages: Record<string, string> = {
  WRONG_PASSPHRASE: "Passphrase non corretta.",
  WRONG_RECOVERY_KEY: "Chiave di recupero non corretta.",
  RECOVERY_MISMATCH:
    "La chiave riscritta non corrisponde: controllala e riprova.",
  BUSY: "Operazione già in corso.",
  FAILED: "Operazione non riuscita. Riprova.",
  ALREADY_ENCRYPTED: "Il profilo è già cifrato.",
  NO_PENDING_RECOVERY_KEY: "Genera una nuova chiave di recupero e riprova.",
  UNSUPPORTED_CRYPTO_MODE: "Operazione non disponibile per questo profilo.",
};
function cancel(): void {
  flow.value = null;
  enableStep.value = "passphrase";
  next.value = "";
  repeat.value = "";
  recovery.value = "";
  confirmation.value = "";
  preparedKey.value = "";
  current.value = "";
  error.value = "";
  attempted.value = false;
}
function startForgot(): void {
  cancel();
  success.value = "";
  flow.value = "forgot";
}
function startEnable(): void {
  if (busy.value) return;
  cancel();
  success.value = "";
  flow.value = "enable";
}
async function prepare(): Promise<void> {
  attempted.value = true;
  if (!validNext.value || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    preparedKey.value = await window.clipboardDesktop.prepareEncryption();
    enableStep.value = "recovery";
  } catch {
    error.value = messages.FAILED!;
  } finally {
    busy.value = false;
  }
}
async function act(
  action: () => Promise<{ success: boolean; error?: string }>,
  message: string,
): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  success.value = "";
  try {
    const outcome = await action();
    if (!outcome.success) {
      const issue = passphraseIssue(next.value);
      error.value =
        outcome.error === "PASSPHRASE_INVALID" && issue
          ? PASSPHRASE_ISSUE_MESSAGES[issue]
          : (messages[outcome.error ?? "FAILED"] ?? messages.FAILED!);
      return;
    }
    cancel();
    success.value = message;
    emit("changed");
  } catch {
    error.value = messages.FAILED!;
  } finally {
    busy.value = false;
  }
}
async function enable(): Promise<void> {
  attempted.value = true;
  if (!validNext.value || !confirmation.value.trim() || !preparedKey.value)
    return;
  await act(
    () =>
      window.clipboardDesktop.enableEncryption(next.value, confirmation.value),
    "Cifratura attivata. La cronologia è protetta. Associa di nuovo i browser dalla sezione Browser associati.",
  );
}
async function reset(): Promise<void> {
  attempted.value = true;
  if (!validNext.value || !recovery.value.trim()) return;
  await act(
    () => window.clipboardDesktop.resetPassphrase(recovery.value, next.value),
    "Passphrase reimpostata. Il profilo è sbloccato.",
  );
}
async function rotate(): Promise<void> {
  attempted.value = true;
  if (!validNext.value || !current.value) return;
  await act(
    () => window.clipboardDesktop.rotatePassphrase(current.value, next.value),
    "Passphrase aggiornata.",
  );
}
async function unlock(withRecovery: boolean): Promise<void> {
  await act(
    () =>
      withRecovery
        ? window.clipboardDesktop.unlockWithRecoveryKey(recovery.value)
        : window.clipboardDesktop.unlockWithPassphrase(current.value),
    "Profilo sbloccato.",
  );
}
async function lock(): Promise<void> {
  await act(async () => {
    await window.clipboardDesktop.lock();
    return { success: true };
  }, "Profilo bloccato.");
}
</script>
<style scoped>
.security {
  padding: 28px;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  background: var(--cb-surface);
  color: var(--cb-text);
  font-family: var(--cb-font-body);
}
h2 {
  margin: 0;
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-sm);
  font-weight: 600;
  color: var(--cb-text-muted);
  line-height: 1.4;
}
h3 {
  margin: 0;
  line-height: 1.4;
  font-size: 18px;
}
p {
  margin: 0;
  line-height: 1.5;
  color: var(--cb-text-muted);
}
form {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px;
  margin: 16px 0;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  background: var(--cb-bg);
}
input {
  padding: 12px 14px;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  color: var(--cb-text);
  font: inherit;
}
label {
  font-size: 13px;
  font-weight: 600;
}
button {
  padding: 12px 20px;
  border-radius: 999px;
  border: 1px solid var(--cb-border);
  background: var(--cb-elevated);
  color: var(--cb-text);
  font: inherit;
  cursor: pointer;
  margin: 4px 6px 4px 0;
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
.primary {
  background: var(--cb-primary);
  color: var(--cb-on-primary);
  border-color: var(--cb-primary);
}
.security button.text-action {
  background: transparent;
  border: 0;
  color: var(--cb-text-muted);
}
pre {
  padding: 20px;
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: all;
  font-family: var(--cb-font-mono);
  color: var(--cb-text);
}
.error {
  color: var(--cb-danger);
  background: var(--cb-elevated);
  border-radius: var(--cb-radius-sm);
  padding: 8px 10px;
}
.success {
  color: var(--cb-success);
}
</style>
