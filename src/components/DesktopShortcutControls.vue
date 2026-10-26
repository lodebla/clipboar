<template>
  <ShortcutRecorder
    :shortcuts="shortcuts"
    :labels="labels"
    mode="desktop"
    :disabled="disabled"
    @update="onUpdate"
  />
  <details class="q-mt-md">
    <summary>Incolla rapido</summary>
    <p class="text-caption q-my-sm" style="color: var(--cb-text-muted)">
      Slot assegnati Quick Armory oppure ultimi elementi copiati, senza priorità ai preferiti.
      Gli slot vuoti non eseguono azioni.
    </p>
    <ShortcutRecorder :shortcuts="quickShortcuts" :labels="labels" :unavailable="unavailable" mode="desktop" :disabled="disabled" @update="onUpdate" />
  </details>
</template>

<script setup lang="ts">
import { computed } from "vue";
import ShortcutRecorder from "./ShortcutRecorder.vue";
import type { DesktopSurfaceSettings } from "../shared/desktop-settings";
import { QUICK_PASTE_SHORTCUT_ACTIONS } from "../shared/quick-paste";

type ShortcutName = keyof DesktopSurfaceSettings["shortcuts"];

const props = withDefaults(
  defineProps<{
    bindings: DesktopSurfaceSettings["shortcuts"];
    disabled?: boolean;
    unavailable?: readonly string[];
  }>(),
  { disabled: false },
);

const emit = defineEmits<{
  (event: "update", name: ShortcutName, accelerator: string): void;
}>();

const shortcuts = computed(() => [
  {
    name: "toggleTooltip" as const,
    label: "Apri/chiudi Tooltip",
    key: props.bindings.toggleTooltip,
  },
  {
    name: "toggleArmory" as const,
    label: "Apri/chiudi Quick Armory",
    key: props.bindings.toggleArmory,
  },
  {
    name: "pauseWatcher" as const,
    label: "Pausa/riprendi cattura appunti",
    key: props.bindings.pauseWatcher,
  },
]);
const quickShortcuts = computed(() => QUICK_PASTE_SHORTCUT_ACTIONS.map((name, index) => ({
  name, label: `Incolla elemento ${index + 1}`, key: props.bindings[name],
})));

const labels = {
  editButton: (label: string) => `Modifica scorciatoia: ${label}`,
  fieldLabel: (label: string) => `Scorciatoia: ${label}`,
  recordingPlaceholder: "Premi i tasti…",
  recordingTitle: "Premi la nuova combinazione; Esc per annullare",
  modifierRequired:
    "Includi almeno un tasto modificatore (Ctrl, Alt o Maiusc).",
  duplicate: (accelerator: string, label: string) =>
    `“${accelerator}” è già usata da “${label}”.`,
  readonlyInfo:
    "Le scorciatoie si configurano nelle impostazioni dell'estensione del browser.",
};

function onUpdate(name: string, accelerator: string): void {
  if (
    name === "toggleTooltip" ||
    name === "toggleArmory" ||
    name === "pauseWatcher" ||
    QUICK_PASTE_SHORTCUT_ACTIONS.includes(name as typeof QUICK_PASTE_SHORTCUT_ACTIONS[number])
  ) {
    emit("update", name as ShortcutName, accelerator);
  }
}
</script>
