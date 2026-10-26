<template>
  <div class="shortcut-recorder">
    <div
      v-for="shortcut in shortcuts"
      :key="shortcut.name"
      class="shortcut-row row items-center"
      :data-shortcut-name="shortcut.name"
      role="group"
      :aria-label="labels.fieldLabel(shortcut.label)"
      tabindex="-1"
    >
      <span class="text-caption" style="color: var(--cb-text-muted)">
        {{ shortcut.label }}
      </span>
      <span v-if="unavailable?.includes(shortcut.name)" class="text-negative text-caption q-ml-sm" role="status">
        Non disponibile: combinazione già in uso.
      </span>
      <q-space />
      <div class="shortcut-input-wrapper">
        <template v-if="editingShortcut === shortcut.name">
          <input
            :ref="setShortcutInput"
            :value="pendingShortcut"
            :placeholder="recording ? labels.recordingPlaceholder : ''"
            :title="labels.recordingTitle"
            :aria-label="labels.fieldLabel(shortcut.label)"
            :aria-describedby="error ? errorId : undefined"
            :disabled="disabled || readonly"
            class="shortcut-input"
            :class="{ recording }"
            @keydown.stop="onKeydown"
            @blur="onBlur"
          />
        </template>
        <template v-else>
          <span class="shortcut-key">{{ shortcut.key }}</span>
        </template>
        <button
          v-if="!readonly"
          type="button"
          class="edit-btn cb-focus-ring"
          :aria-label="labels.editButton(shortcut.label)"
          :title="labels.editButton(shortcut.label)"
          :disabled="disabled"
          @click="startEditing(shortcut.name)"
        >
          <span aria-hidden="true">✏️</span>
        </button>
      </div>
    </div>

    <div v-if="error" :id="errorId" class="shortcut-error" role="alert">
      {{ error }}
    </div>

    <div v-if="readonly" class="shortcut-info">
      {{ labels.readonlyInfo }}
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, nextTick, watch } from "vue";

let recorderCount = 0;

interface ShortcutEntry {
  name: string;
  label: string;
  key: string;
}

interface ShortcutRecorderLabels {
  editButton: (label: string) => string;
  fieldLabel: (label: string) => string;
  recordingPlaceholder: string;
  recordingTitle: string;
  modifierRequired: string;
  duplicate: (shortcut: string, label: string) => string;
  readonlyInfo: string;
}

const defaultLabels: ShortcutRecorderLabels = {
  editButton: (label) => `Modifica scorciatoia: ${label}`,
  fieldLabel: (label) => `Scorciatoia per ${label}`,
  recordingPlaceholder: "Premi la scorciatoia…",
  recordingTitle: "Premi la nuova combinazione di tasti. Premi Esc per annullare.",
  modifierRequired: "Includi almeno un tasto modificatore (Ctrl, Alt o Maiusc).",
  duplicate: (shortcut, label) => `"${shortcut}" è già assegnata a "${label}".`,
  readonlyInfo:
    "Firefox gestisce le scorciatoie. Per configurarle, apri le impostazioni delle estensioni del browser.",
};

const props = defineProps<{
  shortcuts: ShortcutEntry[];
  readonly?: boolean;
  disabled?: boolean;
  mode?: "browser" | "desktop";
  labels?: Partial<ShortcutRecorderLabels>;
  unavailable?: readonly string[];
}>();

const emit = defineEmits<{
  (e: "update", name: string, shortcut: string): void;
}>();

const editingShortcut = ref<string | null>(null);
const pendingShortcut = ref("");
const recording = ref(false);
const error = ref("");
const labels = computed(() => ({ ...defaultLabels, ...props.labels }));
// A function ref: a string ref inside v-for would hold an array of inputs.
let shortcutInput: HTMLInputElement | null = null;
let pendingFocus: {
  row: HTMLElement;
  editButton: HTMLButtonElement;
  input: HTMLInputElement;
  allowDetachedInputFallback: boolean;
} | null = null;
function setShortcutInput(element: unknown) {
  shortcutInput = element instanceof HTMLInputElement ? element : null;
}
const errorId = `shortcut-recorder-error-${++recorderCount}`;

function startEditing(name: string) {
  if (props.disabled || props.readonly) return;
  pendingFocus = null;
  editingShortcut.value = name;
  pendingShortcut.value = "";
  recording.value = true;
  error.value = "";
  nextTick(() => {
    shortcutInput?.focus();
  });
}

/** Escape is the keyboard exit of the recording field, which swallows every other key. */
function cancelEditing(input: HTMLElement) {
  const editButton = input
    .closest(".shortcut-input-wrapper")
    ?.querySelector<HTMLButtonElement>(".edit-btn");
  pendingFocus = null;
  recording.value = false;
  editingShortcut.value = null;
  pendingShortcut.value = "";
  error.value = "";
  nextTick(() => {
    if (editButton && !editButton.disabled) editButton.focus();
  });
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && recording.value) {
    e.preventDefault();
    cancelEditing(e.currentTarget as HTMLElement);
    return;
  }
  e.preventDefault();
  if (!recording.value || props.disabled || props.readonly) return;

  const parts: string[] = [];
  if (e.ctrlKey)
    parts.push(props.mode === "desktop" ? "CommandOrControl" : "Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");

  const key = normalizeKey(e.key, e.code, props.mode === "desktop");
  if (["Control", "Alt", "Shift", "Meta", "OS"].includes(e.key)) {
    return;
  }

  if (parts.length === 0) {
    error.value = labels.value.modifierRequired;
    return;
  }

  parts.push(key);

  const combo = parts.join("+");
  pendingShortcut.value = combo;

  const duplicate = props.shortcuts.find(
    (s) => s.name !== editingShortcut.value && s.key === combo,
  );
  if (duplicate) {
    error.value = labels.value.duplicate(combo, duplicate.label);
    return;
  }

  const name = editingShortcut.value;
  if (!name) return;
  const input = e.currentTarget as HTMLInputElement;
  const row = input.closest<HTMLElement>(".shortcut-row");
  const editButton = input
    .closest(".shortcut-input-wrapper")
    ?.querySelector<HTMLButtonElement>(".edit-btn");
  pendingFocus =
    row && editButton
      ? { row, editButton, input, allowDetachedInputFallback: true }
      : null;
  recording.value = false;
  editingShortcut.value = null;
  pendingShortcut.value = "";
  error.value = "";
  emit("update", name, combo);
  nextTick(restoreFocusAfterSave);
}

function normalizeKey(key: string, code: string, desktop: boolean): string {
  if (desktop) {
    const numpadKeys: Record<string, string> = {
      NumpadDecimal: "numdec",
      NumpadAdd: "numadd",
      NumpadSubtract: "numsub",
      NumpadMultiply: "nummult",
      NumpadDivide: "numdiv",
    };
    if (/^Numpad[0-9]$/.test(code)) return `num${code.slice(-1)}`;
    if (numpadKeys[code]) return numpadKeys[code];
  }
  if (key === " " || code === "Space") return "Space";
  if (!desktop) return key.length === 1 ? key.toUpperCase() : key;

  const electronKeys: Record<string, string> = {
    ArrowUp: "Up",
    ArrowDown: "Down",
    ArrowLeft: "Left",
    ArrowRight: "Right",
    "+": "Plus",
  };
  return electronKeys[key] ?? (key.length === 1 ? key.toUpperCase() : key);
}

function restoreFocusAfterSave(): void {
  if (!pendingFocus) return;
  if (!pendingFocus.row.isConnected || !pendingFocus.editButton.isConnected) {
    pendingFocus = null;
    return;
  }
  const activeElement = document.activeElement;
  const focusStayedOnRow = activeElement === pendingFocus.row;
  const inputWasDetached =
    pendingFocus.allowDetachedInputFallback &&
    (activeElement === document.body ||
      (activeElement === pendingFocus.input &&
        !pendingFocus.input.isConnected));
  if (!focusStayedOnRow && !inputWasDetached) {
    pendingFocus = null;
    return;
  }
  if (focusStayedOnRow) pendingFocus.allowDetachedInputFallback = false;
  if (inputWasDetached) pendingFocus.allowDetachedInputFallback = false;
  if (props.disabled) {
    if (!focusStayedOnRow) pendingFocus.row.focus({ preventScroll: true });
    return;
  }
  pendingFocus.editButton.focus({ preventScroll: true });
  pendingFocus = null;
}

watch(
  () => props.disabled,
  (disabled) => {
    if (!disabled) nextTick(restoreFocusAfterSave);
  },
);

function onBlur() {
  if (recording.value) {
    recording.value = false;
    editingShortcut.value = null;
    pendingShortcut.value = "";
  }
}
</script>

<style lang="scss" scoped>
.shortcut-recorder {
  display: flex;
  flex-direction: column;
  gap: var(--cb-space-2);
}

.shortcut-row {
  padding: var(--cb-space-1) 0;
}

.shortcut-input-wrapper {
  display: flex;
  align-items: center;
  gap: var(--cb-space-1);
}

.shortcut-key,
.shortcut-input {
  font-size: var(--cb-font-sm);
  font-family: var(--cb-font-mono);
  background: var(--cb-elevated);
  color: var(--cb-text);
  padding: 2px var(--cb-space-2);
  border-radius: var(--cb-radius-sm);
  border: 1px solid var(--cb-border);
}

.shortcut-input {
  border: 1px solid var(--cb-primary);
  box-shadow: var(--cb-glow);
  outline: 2px solid transparent;
  outline-offset: 2px;
  width: 140px;
  box-sizing: border-box;

  &:focus-visible {
    box-shadow: var(--cb-focus-ring);
  }

  &.recording::placeholder {
    color: var(--cb-primary);
    font-style: italic;
  }
}

.edit-btn {
  background: none;
  border: none;
  cursor: pointer;
  font-size: var(--cb-font-md);
  padding: 2px;
  opacity: 0.6;
  transition: opacity var(--cb-motion-fast) var(--cb-ease);

  &:hover,
  &:focus-visible {
    opacity: 1;
  }

  &:disabled {
    cursor: not-allowed;
    opacity: 0.35;
  }
}

.shortcut-error {
  font-size: var(--cb-font-xs);
  color: var(--cb-danger);
  padding: var(--cb-space-1) 0;
}

.shortcut-info {
  font-size: var(--cb-font-sm);
  color: var(--cb-text-muted);
  padding: var(--cb-space-2) 0;
  font-style: italic;
}
</style>
