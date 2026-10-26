<template>
  <div class="key-actions">
    <button
      type="button"
      :disabled="busy"
      :data-testid="`${prefix}-copy-key`"
      @click="copy"
    >
      {{ copied ? "Copiata" : "Copia" }}
    </button>
    <button
      type="button"
      :disabled="busy"
      :data-testid="`${prefix}-save-key`"
      @click="save"
    >
      Salva .txt
    </button>
    <span role="status">{{ error }}</span>
  </div>
</template>
<script setup lang="ts">
import { ref } from "vue";
const props = defineProps<{
  recoveryKey: string;
  prefix: string;
  busy?: boolean;
}>();
const copied = ref(false);
const error = ref("");
async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.recoveryKey);
    copied.value = true;
    error.value = "";
  } catch {
    error.value =
      "Impossibile copiare la chiave. Selezionala e copiala manualmente.";
  }
}
function save(): void {
  const url = URL.createObjectURL(
    new Blob([props.recoveryKey + "\n"], { type: "text/plain;charset=utf-8" }),
  );
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "clipboard-manager-chiave-di-recupero.txt";
  anchor.click();
  URL.revokeObjectURL(url);
}
</script>
<style scoped>
.key-actions {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
button {
  padding: 10px 20px;
  border: 1px solid var(--cb-border);
  border-radius: 999px;
  background: var(--cb-elevated);
  color: var(--cb-text);
  cursor: pointer;
  font: inherit;
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
span {
  color: var(--cb-danger);
  background: var(--cb-elevated);
}
</style>
