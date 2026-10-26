<template>
  <section ref="rootElement" class="theme-picker">
    <h3 :id="labelId" class="theme-picker__label">Tema</h3>
    <div
      class="theme-picker__grid"
      role="radiogroup"
      :aria-labelledby="labelId"
      :aria-disabled="disabled ? 'true' : undefined"
      @keydown="onKeydown"
    >
      <button
        v-for="name in THEME_NAMES"
        :key="name"
        type="button"
        role="radio"
        class="theme-picker__option"
        :class="{ 'theme-picker__option--selected': isSelected(name) }"
        :aria-label="`Tema ${themes[name].label}`"
        :aria-checked="isSelected(name)"
        :tabindex="name === focusableTheme ? 0 : -1"
        :disabled="disabled"
        :data-theme-name="name"
        :style="optionStyle(name)"
        @click="selectTheme(name)"
      >
        <span
          class="theme-picker__swatch"
          aria-hidden="true"
          :style="swatchStyle(name)"
        >
          <span
            v-for="color in PREVIEW_COLORS"
            :key="color"
            class="theme-picker__swatch-bar"
            :style="{ backgroundColor: themes[name][color] }"
          />
        </span>
        <span class="theme-picker__name" :style="nameStyle(name)">
          {{ themes[name].label }}
        </span>
      </button>
    </div>

    <div class="theme-picker__preview-label">Anteprima</div>
    <article
      class="theme-picker__preview"
      data-testid="theme-preview"
      :data-theme-name="previewTheme.name"
      :style="previewStyle"
      aria-label="Anteprima di una clip di testo"
    >
      <div class="theme-picker__preview-heading" :style="previewHeadingStyle">
        Esempio di clip
        <span class="theme-picker__category" :style="categoryStyle">Testo</span>
      </div>
      <p class="theme-picker__sample" :style="sampleStyle">
        Il testo copiato apparirà qui.
      </p>
      <div class="theme-picker__palette" aria-label="Colori del tema">
        <span
          v-for="color in PREVIEW_COLORS"
          :key="color"
          class="theme-picker__color"
          :style="{ backgroundColor: previewTheme[color] }"
          aria-hidden="true"
        />
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from "vue";
import {
  DEFAULT_THEME,
  isThemeName,
  THEME_NAMES,
  themes,
  type ThemeName,
} from "../themes";

const PREVIEW_COLORS = [
  "--cb-primary",
  "--cb-secondary",
  "--cb-accent",
] as const;
const labelId = useId();

const props = withDefaults(
  defineProps<{
    modelValue: string;
    disabled?: boolean;
  }>(),
  { disabled: false },
);
const emit = defineEmits<{
  "update:modelValue": [name: ThemeName];
}>();

const rootElement = ref<HTMLElement | null>(null);
const focusableTheme = ref<ThemeName>(
  isThemeName(props.modelValue) ? props.modelValue : DEFAULT_THEME,
);
let focusRestoreTarget: HTMLElement | null = null;
let focusMovedWhileDisabled = false;
let focusRestoreGeneration = 0;

function trackFocusWhileDisabled(event: FocusEvent) {
  const target = event.target;
  if (
    target === document.body ||
    target === document.documentElement ||
    !(target instanceof Node)
  ) {
    return;
  }
  if (!rootElement.value?.contains(target)) focusMovedWhileDisabled = true;
}

function stopTrackingDisabledFocus() {
  document.removeEventListener("focusin", trackFocusWhileDisabled, true);
}

function rememberFocusedRadio() {
  const active = document.activeElement;
  const activeTheme =
    active instanceof HTMLElement ? active.dataset.themeName : undefined;
  focusRestoreTarget =
    active instanceof HTMLElement &&
    rootElement.value?.contains(active) &&
    isThemeName(activeTheme)
      ? active
      : null;
  focusMovedWhileDisabled = false;
  document.addEventListener("focusin", trackFocusWhileDisabled, true);
}

watch(
  () => props.modelValue,
  (name) => {
    focusableTheme.value = isThemeName(name) ? name : DEFAULT_THEME;
  },
);

watch(
  () => props.disabled,
  (disabled) => {
    const generation = ++focusRestoreGeneration;
    if (disabled) {
      rememberFocusedRadio();
      return;
    }

    const target = focusRestoreTarget;
    if (!target) {
      stopTrackingDisabledFocus();
      return;
    }

    void nextTick().then(() => {
      if (generation !== focusRestoreGeneration) return;

      const active = document.activeElement;
      const focusWasReleased =
        active === document.body ||
        active === document.documentElement ||
        active === target;
      if (
        !focusMovedWhileDisabled &&
        focusWasReleased &&
        target.isConnected &&
        !target.hasAttribute("disabled")
      ) {
        target.focus();
      }

      focusRestoreTarget = null;
      stopTrackingDisabledFocus();
    });
  },
);

onBeforeUnmount(() => {
  focusRestoreGeneration += 1;
  focusRestoreTarget = null;
  stopTrackingDisabledFocus();
});

const previewTheme = computed(
  () =>
    themes[isThemeName(props.modelValue) ? props.modelValue : DEFAULT_THEME],
);

function isSelected(name: ThemeName): boolean {
  return isThemeName(props.modelValue) && props.modelValue === name;
}

function optionStyle(name: ThemeName) {
  return {
    borderRadius: themes[name]["--cb-radius-lg"],
    "--theme-accent": themes[name]["--cb-primary"],
    "--theme-glow": themes[name]["--cb-glow"],
  };
}

function swatchStyle(name: ThemeName) {
  return {
    backgroundColor: themes[name]["--cb-bg"],
    borderRadius: themes[name]["--cb-radius-md"],
  };
}

function nameStyle(name: ThemeName) {
  return {
    fontFamily: themes[name]["--cb-font-display"],
    textTransform: themes[name]["--cb-label-transform"],
    letterSpacing: themes[name]["--cb-label-tracking"],
  };
}

const previewStyle = computed(() => {
  const theme = previewTheme.value;
  return {
    backgroundColor: theme["--cb-surface"],
    borderColor: theme["--cb-border"],
    borderRadius: theme["--cb-radius-lg"],
  };
});

const previewHeadingStyle = computed(() => ({
  color: previewTheme.value["--cb-text"],
  fontFamily: previewTheme.value["--cb-font-display"],
  textTransform: previewTheme.value["--cb-label-transform"],
  letterSpacing: previewTheme.value["--cb-label-tracking"],
}));

const sampleStyle = computed(() => ({
  color: previewTheme.value["--cb-text-muted"],
}));
const categoryStyle = computed(() => ({
  color: previewTheme.value["--cb-on-primary"],
  backgroundColor: previewTheme.value["--cb-primary"],
  borderRadius: previewTheme.value["--cb-radius-sm"],
}));

function selectTheme(name: ThemeName) {
  if (props.disabled) return;
  focusableTheme.value = name;
  emit("update:modelValue", name);
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled) return;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const currentName = target.dataset.themeName;
  if (!isThemeName(currentName)) return;

  const currentIndex = THEME_NAMES.indexOf(currentName);
  let nextIndex: number;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      nextIndex = (currentIndex + 1) % THEME_NAMES.length;
      break;
    case "ArrowLeft":
    case "ArrowUp":
      nextIndex = (currentIndex - 1 + THEME_NAMES.length) % THEME_NAMES.length;
      break;
    case "Home":
      nextIndex = 0;
      break;
    case "End":
      nextIndex = THEME_NAMES.length - 1;
      break;
    default:
      return;
  }

  event.preventDefault();
  const next = THEME_NAMES[nextIndex];
  selectTheme(next);
  (event.currentTarget as HTMLElement)
    .querySelector<HTMLElement>(`[data-theme-name="${next}"]`)
    ?.focus();
}
</script>

<style scoped>
.theme-picker {
  display: grid;
  gap: var(--cb-space-2, 8px);
  color: var(--cb-text, inherit);
}

.theme-picker__label,
.theme-picker__preview-label {
  line-height: 1.4;
  margin: 0;
  color: var(--cb-text-muted, currentColor);
  font-size: var(--cb-font-sm, 0.875rem);
  font-weight: 600;
}

.theme-picker__label {
  margin-bottom: 2px;
}

.theme-picker__grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--cb-space-2, 8px);
}

.theme-picker__option {
  min-width: 0;
  padding: var(--cb-space-1, 4px);
  border: 2px solid transparent;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: center;
  cursor: pointer;
  appearance: none;
  outline: 2px solid transparent;
  outline-offset: 2px;
  transition: border-color var(--cb-motion-base, 160ms) var(--cb-ease, ease);
}

.theme-picker__option--selected {
  border-color: var(--theme-accent);
  box-shadow: var(--theme-glow);
}

.theme-picker__option:focus-visible {
  outline-color: var(--cb-primary, currentColor);
}

.theme-picker__option:disabled {
  cursor: default;
}

.theme-picker__swatch {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: var(--cb-space-2, 8px);
}

.theme-picker__swatch-bar {
  display: block;
  height: 4px;
  border-radius: var(--cb-radius-sm, 4px);
}

.theme-picker__name {
  display: block;
  margin-top: var(--cb-space-1, 4px);
  font-size: var(--cb-font-xs, 0.75rem);
}

.theme-picker__preview-label {
  margin-top: var(--cb-space-2, 8px);
}

.theme-picker__preview {
  min-width: 0;
  padding: var(--cb-space-3, 12px);
  border: 1px solid;
  box-shadow: var(--cb-shadow-sm, none);
}

.theme-picker__preview-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--cb-space-2, 8px);
  font-size: var(--cb-font-md, 1rem);
  font-weight: 600;
}

.theme-picker__category {
  flex: 0 0 auto;
  padding: 2px 6px;
  font-size: var(--cb-font-xs, 0.75rem);
}

.theme-picker__sample {
  margin: var(--cb-space-1, 4px) 0 0;
  overflow-wrap: anywhere;
  font-size: var(--cb-font-sm, 0.875rem);
}

.theme-picker__palette {
  display: flex;
  gap: var(--cb-space-1, 4px);
  margin-top: var(--cb-space-2, 8px);
}

.theme-picker__color {
  width: 14px;
  height: 14px;
  border-radius: var(--cb-radius-sm, 4px);
}

@media (max-width: 600px) {
  .theme-picker__grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 360px) {
  .theme-picker__grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
