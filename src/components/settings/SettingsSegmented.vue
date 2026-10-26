<template>
  <div class="settings-control settings-segmented" :data-testid="dataTestid">
    <span :id="labelId" class="settings-control__label">{{ label }}</span>
    <div
      class="settings-segmented__track"
      role="radiogroup"
      :aria-label="ariaLabel || undefined"
      :aria-labelledby="ariaLabel ? undefined : labelId"
      :aria-describedby="helperText ? helperId : undefined"
      :style="{ '--segment-count': options.length }"
    >
      <span
        v-if="options.length > 0"
        class="settings-segmented__thumb"
        aria-hidden="true"
        :style="{
          width: `${100 / options.length}%`,
          transform: `translateX(${Math.max(selectedIndex, 0) * 100}%)`,
        }"
      />
      <button
        v-for="(option, index) in options"
        :key="option.value"
        type="button"
        class="settings-segmented__option"
        role="radio"
        :aria-checked="modelValue === option.value"
        :aria-label="option.label"
        :tabindex="(selectedIndex >= 0 ? selectedIndex : 0) === index ? 0 : -1"
        :disabled="disabled"
        @click="selectOption(index)"
        @keydown="onOptionKeydown(index, $event)"
      >
        {{ option.label }}
      </button>
    </div>
    <p
      v-if="hasHelper"
      :id="helperId"
      class="settings-control__helper settings-segmented__helper"
      aria-live="polite"
    >
      {{ helperText }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, useId } from "vue";

interface SettingsSegmentedOption {
  label: string;
  value: string;
  description?: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: readonly SettingsSegmentedOption[];
    label: string;
    helper?: string;
    ariaLabel?: string;
    disabled?: boolean;
    dataTestid?: string;
  }>(),
  { helper: "", ariaLabel: "", disabled: false, dataTestid: "" },
);

const emit = defineEmits<{ "update:modelValue": [value: string] }>();
const id = useId();
const labelId = `settings-segmented-label-${id}`;
const helperId = `settings-segmented-helper-${id}`;
const selectedIndex = computed(() =>
  props.options.findIndex((option) => option.value === props.modelValue),
);
const selectedOption = computed(() =>
  props.options.find((option) => option.value === props.modelValue),
);
const helperText = computed(() => selectedOption.value?.description || props.helper);
const hasHelper = computed(
  () => Boolean(props.helper) || props.options.some((option) => option.description),
);

function selectOption(index: number): void {
  const option = props.options[index];
  if (!props.disabled && option) emit("update:modelValue", option.value);
}

function onOptionKeydown(index: number, event: KeyboardEvent): void {
  let targetIndex: number;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      targetIndex = (index + 1) % props.options.length;
      break;
    case "ArrowLeft":
    case "ArrowUp":
      targetIndex = (index - 1 + props.options.length) % props.options.length;
      break;
    case "Home":
      targetIndex = 0;
      break;
    case "End":
      targetIndex = props.options.length - 1;
      break;
    default:
      return;
  }

  event.preventDefault();
  selectOption(targetIndex);
  const group = (event.currentTarget as HTMLElement).closest('[role="radiogroup"]');
  void nextTick(() => {
    group?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[targetIndex]?.focus();
  });
}
</script>

<style lang="scss">
@use "./settings-controls.scss";
.settings-segmented__track {
  position: relative;
  display: grid;
  min-height: 42px;
  grid-template-columns: repeat(var(--segment-count), minmax(0, 1fr));
  padding: 3px;
  overflow: hidden;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
}

.settings-segmented__thumb {
  position: absolute;
  inset-block: 3px;
  left: 3px;
  border: 1px solid var(--cb-primary);
  border-radius: var(--cb-radius-sm);
  background: var(--cb-surface);
  box-shadow: var(--cb-shadow-sm);
  pointer-events: none;
  transition: transform var(--cb-motion-base) var(--cb-ease-in-out);
}

.settings-segmented__option {
  position: relative;
  z-index: 1;
  min-width: 0;
  padding: var(--cb-space-2);
  border: 0;
  border-radius: var(--cb-radius-sm);
  background: transparent;
  color: var(--cb-text-muted);
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-sm);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.settings-segmented__option[aria-checked="true"] {
  color: var(--cb-text);
}

.settings-segmented__option:focus-visible {
  outline: none;
  box-shadow: var(--cb-focus-ring);
}

.settings-segmented__option:disabled {
  cursor: not-allowed;
  opacity: 0.56;
}

.settings-segmented__helper {
  min-height: 2.8em;
}

@media (prefers-reduced-motion: reduce) {
  .settings-segmented__thumb {
    transition-duration: 0s;
  }
}
</style>
