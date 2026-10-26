<template>
  <div class="passphrase-fields">
    <label :for="`${prefix}-passphrase`">{{ label }}</label>
    <div class="secret-row">
      <input
        :id="`${prefix}-passphrase`"
        :data-testid="`${prefix}-passphrase`"
        :value="modelValue"
        :type="visible ? 'text' : 'password'"
        autocomplete="new-password"
        :maxlength="PASSPHRASE_MAX_LENGTH * 2"
        :disabled="busy"
        :aria-describedby="`${prefix}-passphrase-issue`"
        @input="
          touched = true;
          $emit('update:modelValue', ($event.target as HTMLInputElement).value);
        "
        @blur="touched = true"
      />
      <button
        type="button"
        :data-testid="`${prefix}-toggle-visibility`"
        :aria-pressed="visible"
        :disabled="busy"
        @click="visible = !visible"
      >
        {{ visible ? "Nascondi" : "Mostra" }}
      </button>
    </div>
    <p
      v-if="issue && (touched || attempted)"
      :id="`${prefix}-passphrase-issue`"
      :data-testid="`${prefix}-passphrase-issue`"
      role="alert"
      aria-live="polite"
    >
      {{ PASSPHRASE_ISSUE_MESSAGES[issue] }}
    </p>
    <label :for="`${prefix}-repeat`">Ripeti la passphrase</label>
    <input
      :id="`${prefix}-repeat`"
      :data-testid="repeatTestId || `${prefix}-repeat`"
      :value="repeat"
      :type="visible ? 'text' : 'password'"
      autocomplete="new-password"
      :maxlength="PASSPHRASE_MAX_LENGTH * 2"
      :disabled="busy"
      :aria-describedby="`${prefix}-repeat-issue`"
      @input="
        repeatTouched = true;
        $emit('update:repeat', ($event.target as HTMLInputElement).value);
      "
      @blur="repeatTouched = true"
    />
    <p
      v-if="repeat !== modelValue && (repeatTouched || attempted)"
      :id="`${prefix}-repeat-issue`"
      :data-testid="`${prefix}-repeat-issue`"
      role="alert"
      aria-live="polite"
    >
      Le passphrase non corrispondono.
    </p>
  </div>
</template>
<script setup lang="ts">
import { computed, ref } from "vue";
import {
  PASSPHRASE_MAX_LENGTH,
  PASSPHRASE_ISSUE_MESSAGES,
  passphraseIssue,
} from "../shared/passphrase-policy";
const props = withDefaults(
  defineProps<{
    modelValue: string;
    repeat: string;
    prefix: string;
    label?: string;
    repeatTestId?: string;
    busy?: boolean;
    attempted?: boolean;
  }>(),
  { label: "Passphrase (almeno 8 caratteri)", busy: false, attempted: false },
);
defineEmits<{
  "update:modelValue": [value: string];
  "update:repeat": [value: string];
}>();
const visible = ref(false);
const touched = ref(false);
const repeatTouched = ref(false);
const issue = computed(() => passphraseIssue(props.modelValue));
</script>
<style scoped>
.passphrase-fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
}
label {
  font-size: 13px;
  font-weight: 600;
  margin-top: 6px;
  color: var(--cb-text);
}
input {
  width: 100%;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  color: var(--cb-text);
  font: inherit;
}
input:focus {
  outline: 2px solid var(--cb-primary);
  outline-offset: 2px;
}
.secret-row {
  display: flex;
  gap: 8px;
}
.passphrase-fields .secret-row > button {
  border: 0;
  background: transparent;
  color: var(--cb-primary);
  font: inherit;
  cursor: pointer;
  padding: 8px;
  margin: 0;
  border-radius: 0;
  box-shadow: none;
}
p {
  margin: 0;
  color: var(--cb-danger);
  background: var(--cb-elevated);
  padding: 8px 10px;
  border-radius: var(--cb-radius-sm);
  font-size: 13px;
}
</style>
