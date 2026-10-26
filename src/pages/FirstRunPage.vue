<template>
  <main class="first-run setup-flow">
    <header>
      <span class="eyebrow">BENVENUTO IN CLIPBOARD MANAGER</span>
      <h1>
        {{
          step === "choice"
            ? "I tuoi appunti, al sicuro."
            : "La tua chiave di recupero."
        }}
      </h1>
      <p class="subtitle">
        {{
          step === "choice"
            ? "Scegli come proteggere la cronologia su questo computer."
            : "Conservala in un posto sicuro. Ti servirà se dimentichi la passphrase."
        }}
      </p>
      <SetupProgress
        :current="step === 'choice' ? 1 : 2"
        :total="2"
        label="Creazione del profilo"
        test-id="first-run-step"
      />
    </header>
    <Transition name="step" mode="out-in">
      <section v-if="step === 'choice'" key="choice" class="step-content">
        <div
          class="choices"
          role="radiogroup"
          aria-label="Protezione del profilo"
          data-testid="first-run-mode"
        >
          <button
            v-for="option in modeOptions"
            :key="option.value"
            type="button"
            role="radio"
            :data-mode="option.value"
            :aria-checked="mode === option.value"
            :aria-label="option.label"
            :tabindex="(mode ?? 'encrypted') === option.value ? 0 : -1"
            :class="{ selected: mode === option.value }"
            :disabled="busy"
            @click="mode = option.value"
            @keydown="moveChoice($event, option.value)"
          >
            <span class="choice-title">{{ option.label }}</span
            ><span>{{ option.description }}</span>
          </button>
        </div>
        <div v-if="mode === 'encrypted'" class="secret-card setup-card">
          <PassphraseFields
            v-model="passphrase"
            v-model:repeat="passphraseRepeat"
            prefix="first-run"
            repeat-test-id="first-run-passphrase-repeat"
            :busy="busy"
            :attempted="attempted"
          />
          <p
            v-if="
              !passphrase || (!passphraseIssue(passphrase) && !passphraseRepeat)
            "
            class="help"
          >
            Usa almeno 8 caratteri, non solo spazi, e ripeti la stessa
            passphrase per continuare.
          </p>
          <p class="help">
            La cronologia viene cifrata sul disco e durante la sincronizzazione.
            Nemmeno il componente di collegamento al browser può leggerla.
          </p>
        </div>
        <p v-else-if="mode === 'plain'" class="help">
          La cronologia resta in chiaro nel tuo profilo utente di Windows.
          Potrai attivare la cifratura in seguito da Impostazioni &gt;
          Sicurezza.
        </p>
      </section>
      <section
        v-else
        key="recovery"
        class="step-content recovery-card setup-card"
      >
        <p>
          Questa chiave è l'unico modo per recuperare la cronologia se
          dimentichi la passphrase. Non verrà mostrata di nuovo.
        </p>
        <pre data-testid="first-run-recovery-key">{{ recoveryKey }}</pre>
        <RecoveryKeyActions
          :recovery-key="recoveryKey"
          prefix="first-run"
          :busy="busy"
        />
        <label for="recovery-confirm"
          >Riscrivi la chiave di recupero per confermare</label
        >
        <input
          id="recovery-confirm"
          v-model="recoveryConfirmation"
          data-testid="first-run-recovery-confirm"
          autocomplete="off"
          maxlength="256"
          :disabled="busy"
        />
      </section>
    </Transition>
    <p v-if="error" class="error" role="alert" data-testid="first-run-error">
      {{ error }}
    </p>
    <footer class="setup-actions">
      <button
        v-if="step === 'choice'"
        class="setup-primary"
        :disabled="!choiceReady || busy"
        data-testid="first-run-continue"
        @click="continueFromChoice"
      >
        {{ busy ? "Preparazione…" : "Continua" }}
      </button>
      <template v-else>
        <button
          class="setup-primary"
          :disabled="!recoveryConfirmation.trim() || busy"
          data-testid="first-run-create"
          @click="create"
        >
          {{ busy ? "Creazione del profilo…" : "Crea il profilo cifrato" }}
        </button>
        <button
          class="setup-secondary"
          :disabled="busy"
          @click="step = 'choice'"
        >
          Indietro
        </button>
      </template>
      <p v-if="!mode" class="help">Scegli un profilo per continuare.</p>
      <p v-if="busy" role="status">Operazione in corso…</p>
    </footer>
  </main>
</template>
<script setup lang="ts">
import { computed, ref } from "vue";
import PassphraseFields from "../components/PassphraseFields.vue";
import RecoveryKeyActions from "../components/RecoveryKeyActions.vue";
import SetupProgress from "../components/SetupProgress.vue";
import {
  passphraseIssue,
  PASSPHRASE_ISSUE_MESSAGES,
} from "../shared/passphrase-policy";
import { useDesktopTheme } from "../composables/useDesktopTheme";
type Mode = "encrypted" | "plain" | null;
const mode = ref<Mode>(null);
const step = ref<"choice" | "recovery">("choice");
const passphrase = ref("");
const passphraseRepeat = ref("");
const recoveryKey = ref("");
const recoveryConfirmation = ref("");
const busy = ref(false);
const attempted = ref(false);
const error = ref<string | null>(null);
useDesktopTheme();
const modeOptions = [
  {
    value: "encrypted" as const,
    label: "Profilo cifrato (consigliato)",
    description: "Proteggi i tuoi appunti con una passphrase.",
  },
  {
    value: "plain" as const,
    label: "Profilo non cifrato",
    description: "Inizia subito. Puoi attivare la cifratura in seguito.",
  },
];
const choiceReady = computed(
  () =>
    mode.value === "plain" ||
    (mode.value === "encrypted" &&
      !passphraseIssue(passphrase.value) &&
      passphrase.value === passphraseRepeat.value),
);
function moveChoice(event: KeyboardEvent, selected: Exclude<Mode, null>): void {
  if (
    ![
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "Home",
      "End",
    ].includes(event.key) ||
    busy.value
  )
    return;
  event.preventDefault();
  mode.value =
    event.key === "Home"
      ? "encrypted"
      : event.key === "End"
        ? "plain"
        : selected === "encrypted"
          ? "plain"
          : "encrypted";
  const card = event.currentTarget as HTMLButtonElement;
  const nextCard = card.parentElement?.querySelector<HTMLButtonElement>(
    `[data-mode="${mode.value}"]`,
  );
  nextCard?.focus();
}
async function continueFromChoice(): Promise<void> {
  attempted.value = true;
  if (!choiceReady.value || busy.value) return;
  if (mode.value === "plain") {
    await create();
    return;
  }
  error.value = null;
  busy.value = true;
  try {
    recoveryKey.value = await window.clipboardDesktop.generateRecoveryKey();
    step.value = "recovery";
  } catch {
    error.value = "Impossibile generare la chiave di recupero. Riprova.";
  } finally {
    busy.value = false;
  }
}
async function create(): Promise<void> {
  if (busy.value || !choiceReady.value) return;
  busy.value = true;
  error.value = null;
  try {
    const outcome = await window.clipboardDesktop.createProfile(
      mode.value === "encrypted"
        ? {
            mode: "encrypted",
            passphrase: passphrase.value,
            recoveryConfirmation: recoveryConfirmation.value,
          }
        : { mode: "plain" },
    );
    if (!outcome.success) {
      const messages: Record<string, string> = {
        RECOVERY_KEY_MISMATCH:
          "La chiave riscritta non corrisponde: controllala e riprova.",
        RECOVERY_MISMATCH:
          "La chiave riscritta non corrisponde: controllala e riprova.",
        PROFILE_EXISTS: "Esiste già un profilo su questo computer.",
        PROFILE_SETUP_BUSY: "Operazione già in corso.",
        BUSY: "Operazione già in corso.",
      };
      const issue = passphraseIssue(passphrase.value);
      error.value =
        outcome.error === "PASSPHRASE_INVALID" && issue
          ? PASSPHRASE_ISSUE_MESSAGES[issue]
          : (messages[outcome.error ?? ""] ??
            "Operazione non riuscita. Riprova.");
    }
  } catch {
    error.value = "Operazione non riuscita. Riprova.";
  } finally {
    busy.value = false;
  }
}
</script>
<style src="../components/setup-flow.css"></style>
<style scoped>
.step-content {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.choices {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.choices button {
  display: flex;
  flex-direction: column;
  gap: 5px;
  text-align: left;
  padding: 16px 20px;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  background: var(--cb-surface);
  color: var(--cb-text-muted);
  cursor: pointer;
  font: inherit;
  font-size: 13px;
}
.choices button.selected {
  border-color: var(--cb-primary);
  background: var(--cb-elevated);
  outline: 1px solid var(--cb-primary);
}
.choice-title {
  color: var(--cb-text);
  font-size: 15px;
  font-weight: 700;
}
pre {
  margin: 0;
  padding: 20px;
  background: var(--cb-elevated);
  border-radius: var(--cb-radius-md);
  font-family: var(--cb-font-mono);
  font-size: 20px;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  user-select: all;
}
label {
  font-size: 13px;
  font-weight: 600;
}
input {
  padding: 13px;
  border-radius: var(--cb-radius-md);
  border: 1px solid var(--cb-border);
  background: var(--cb-elevated);
  color: var(--cb-text);
  font: inherit;
}
.error {
  color: var(--cb-danger);
  margin: 0;
}
@media (max-width: 480px) {
  .choices {
    grid-template-columns: 1fr;
  }
}
</style>
