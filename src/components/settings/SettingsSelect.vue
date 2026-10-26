<template>
  <div class="settings-control settings-select" :data-testid="dataTestid">
    <span :id="labelId" class="settings-control__label">{{ label }}</span>
    <button
      ref="trigger"
      type="button"
      class="settings-select__trigger"
      role="combobox"
      :aria-label="ariaLabel || undefined"
      :aria-labelledby="ariaLabel ? undefined : labelId"
      :aria-describedby="helper ? helperId : undefined"
      :aria-expanded="menuOpen"
      :aria-controls="listboxId"
      aria-haspopup="listbox"
      :disabled="disabled"
      @click="toggleMenu"
      @keydown="onTriggerKeydown"
    >
      <span class="settings-select__value">
        <q-icon
          v-if="selectedOption?.icon"
          :name="selectedOption.icon"
          class="settings-select__leading-icon"
          aria-hidden="true"
        />
        <span class="settings-select__value-label">
          {{ selectedOption?.label || "Seleziona un'opzione" }}
        </span>
      </span>
      <q-icon
        name="expand_more"
        class="settings-select__chevron"
        aria-hidden="true"
      />
    </button>
    <p v-if="helper" :id="helperId" class="settings-control__helper">
      {{ helper }}
    </p>
    <q-menu
      v-model="menuOpen"
      :target="trigger"
      no-parent-event
      anchor="bottom left"
      :offset="[0, 6]"
      fit
      transition-show="fade"
      transition-hide="fade"
      :transition-duration="140"
      content-class="settings-select__popup"
    >
      <div class="settings-select__panel">
        <label v-if="searchable" class="settings-select__search">
          <q-icon name="search" aria-hidden="true" />
          <input
            ref="searchInput"
            v-model="searchQuery"
            type="search"
            :aria-label="searchLabel"
            :placeholder="searchLabel"
            @input="scheduleSearch"
            @keydown="onSearchKeydown"
          />
        </label>
        <div
          v-if="options.length > 0"
          :id="listboxId"
          class="settings-select__menu"
          role="listbox"
          :aria-label="label"
          :aria-activedescendant="activeOptionId"
          @keydown="onListKeydown"
        >
          <button
            v-for="(option, index) in options"
            :id="optionId(index)"
            :key="option.value"
            type="button"
            class="settings-select__option"
            :class="{
              'is-active': activeIndex === index,
              'is-selected': modelValue === option.value,
            }"
            role="option"
            :aria-label="option.label"
            :aria-describedby="
              option.description ? optionDescriptionId(index) : undefined
            "
            :aria-selected="modelValue === option.value"
            tabindex="-1"
            @mouseenter="activeIndex = index"
            @click="selectOption(option.value)"
          >
            <q-icon
              v-if="option.icon"
              :name="option.icon"
              class="settings-select__option-icon"
              aria-hidden="true"
            />
            <span class="settings-select__option-copy">
              <span class="settings-select__option-label">{{ option.label }}</span>
              <span
                v-if="option.description"
                :id="optionDescriptionId(index)"
                class="settings-select__option-description"
              >
                {{ option.description }}
              </span>
            </span>
            <q-icon
              v-if="modelValue === option.value"
              name="check"
              class="settings-select__check"
              aria-hidden="true"
            />
          </button>
        </div>
        <p v-else class="settings-select__empty" role="status">
          Nessuna opzione disponibile
        </p>
      </div>
    </q-menu>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from "vue";

interface SettingsOption {
  label: string;
  value: string;
  description?: string;
  icon?: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: string | null;
    options: readonly SettingsOption[];
    label: string;
    helper?: string;
    ariaLabel?: string;
    disabled?: boolean;
    dataTestid?: string;
    searchable?: boolean;
    searchLabel?: string;
    searchDebounce?: number;
  }>(),
  {
    helper: "",
    ariaLabel: "",
    disabled: false,
    dataTestid: "",
    searchable: false,
    searchLabel: "Cerca opzioni",
    searchDebounce: 180,
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  search: [query: string];
}>();
const id = useId();
const labelId = `settings-select-label-${id}`;
const helperId = `settings-select-helper-${id}`;
const listboxId = `settings-select-listbox-${id}`;
const trigger = ref<HTMLButtonElement | null>(null);
const searchInput = ref<HTMLInputElement | null>(null);
const searchQuery = ref("");
const menuOpen = ref(false);
const selectedIndex = computed(() =>
  props.options.findIndex((option) => option.value === props.modelValue),
);
const activeIndex = ref(selectedIndex.value >= 0 ? selectedIndex.value : 0);
const selectedOption = computed(() =>
  props.options.find((option) => option.value === props.modelValue),
);
const activeOptionId = computed(() =>
  props.options[activeIndex.value] ? optionId(activeIndex.value) : undefined,
);
let restoreFocusOnClose = false;
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function optionId(index: number): string {
  return `${listboxId}-option-${index}`;
}
function optionDescriptionId(index: number): string {
  return `${optionId(index)}-description`;
}

function focusActiveOption(): void {
  document.getElementById(optionId(activeIndex.value))?.focus();
}

function openAt(index: number): void {
  if (props.disabled || (!props.searchable && props.options.length === 0)) return;
  activeIndex.value = Math.max(0, Math.min(index, props.options.length - 1));
  menuOpen.value = true;
}

function toggleMenu(): void {
  if (menuOpen.value) {
    menuOpen.value = false;
    return;
  }
  openAt(selectedIndex.value >= 0 ? selectedIndex.value : 0);
}

function moveActive(direction: number): void {
  if (props.options.length === 0) return;
  const current = activeIndex.value;
  activeIndex.value = (current + direction + props.options.length) % props.options.length;
  void nextTick(focusActiveOption);
}

function selectOption(value: string): void {
  emit("update:modelValue", value);
  restoreFocusOnClose = true;
  menuOpen.value = false;
}

function scheduleSearch(): void {
  if (searchTimer) clearTimeout(searchTimer);
  activeIndex.value = 0;
  searchTimer = setTimeout(() => {
    searchTimer = undefined;
    emit("search", searchQuery.value.trim());
  }, props.searchDebounce);
}

function onSearchKeydown(event: KeyboardEvent): void {
  if (event.key === "ArrowDown" && props.options.length > 0) {
    event.preventDefault();
    activeIndex.value = 0;
    void nextTick(focusActiveOption);
  } else if (event.key === "Escape") {
    event.preventDefault();
    restoreFocusOnClose = true;
    menuOpen.value = false;
  } else if (event.key === "Tab") {
    menuOpen.value = false;
  }
}

function onTriggerKeydown(event: KeyboardEvent): void {
  if (event.key === "ArrowDown") {
    event.preventDefault();
    openAt(selectedIndex.value >= 0 ? selectedIndex.value : 0);
  } else if (event.key === "ArrowUp") {
    event.preventDefault();
    openAt(selectedIndex.value >= 0 ? selectedIndex.value : props.options.length - 1);
  } else if (event.key === "Home") {
    event.preventDefault();
    openAt(0);
  } else if (event.key === "End") {
    event.preventDefault();
    openAt(props.options.length - 1);
  }
}

function onListKeydown(event: KeyboardEvent): void {
  switch (event.key) {
    case "ArrowDown":
      event.preventDefault();
      moveActive(1);
      break;
    case "ArrowUp":
      event.preventDefault();
      moveActive(-1);
      break;
    case "Home":
      event.preventDefault();
      activeIndex.value = 0;
      void nextTick(focusActiveOption);
      break;
    case "End":
      event.preventDefault();
      activeIndex.value = props.options.length - 1;
      void nextTick(focusActiveOption);
      break;
    case "Enter":
    case " ":
      event.preventDefault();
      if (props.options[activeIndex.value])
        selectOption(props.options[activeIndex.value].value);
      break;
    case "Escape":
      event.preventDefault();
      restoreFocusOnClose = true;
      menuOpen.value = false;
      break;
    case "Tab":
      menuOpen.value = false;
      break;
  }
}

watch(
  () => props.modelValue,
  () => {
    if (!menuOpen.value)
      activeIndex.value = selectedIndex.value >= 0 ? selectedIndex.value : 0;
  },
);

watch(
  () => props.options,
  () => {
    activeIndex.value = selectedIndex.value >= 0 ? selectedIndex.value : 0;
  },
);

watch(menuOpen, async (isOpen) => {
  if (isOpen) {
    activeIndex.value = selectedIndex.value >= 0 ? selectedIndex.value : 0;
    if (props.searchable) {
      searchQuery.value = "";
      emit("search", "");
    }
    await nextTick();
    if (props.searchable) searchInput.value?.focus();
    else focusActiveOption();
  } else if (restoreFocusOnClose) {
    restoreFocusOnClose = false;
    await nextTick();
    trigger.value?.focus();
  }
});

onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer);
});
</script>

<style lang="scss">
@use "./settings-controls.scss";

.settings-select__trigger {
  display: flex;
  width: 100%;
  min-height: 44px;
  align-items: center;
  justify-content: space-between;
  gap: var(--cb-space-2);
  padding: var(--cb-space-2) var(--cb-space-3);
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  color: var(--cb-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.settings-select__trigger:hover:not(:disabled),
.settings-select__trigger[aria-expanded="true"] {
  border-color: var(--cb-primary);
  background: var(--cb-surface);
}

.settings-select__trigger:focus-visible {
  outline: none;
  box-shadow: var(--cb-focus-ring);
}

.settings-select__trigger:disabled {
  cursor: not-allowed;
  opacity: 0.56;
}

.settings-select__value {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--cb-space-2);
}

.settings-select__value-label {
  overflow: hidden;
  font-size: var(--cb-font-md);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.settings-select__leading-icon,
.settings-select__chevron {
  flex: none;
  color: var(--cb-text-muted);
  font-size: 20px;
}

.settings-select__chevron {
  transition: transform var(--cb-motion-fast) var(--cb-ease-in-out);
}

.settings-select__trigger[aria-expanded="true"] .settings-select__chevron {
  transform: rotate(180deg);
}

.settings-select__popup {
  overflow: visible !important;
  border: 0 !important;
  background: transparent !important;
  box-shadow: none !important;
}
.settings-select__panel {
  width: 100%;
  min-width: 220px;
  overflow: hidden;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  background: var(--cb-elevated);
  box-shadow: var(--cb-shadow-md);
  animation: settings-select-enter var(--cb-motion-fast) var(--cb-ease-out) both;
}

.settings-select__search {
  display: flex;
  min-height: 40px;
  align-items: center;
  gap: var(--cb-space-2);
  margin: var(--cb-space-2) var(--cb-space-2) 0;
  padding: 0 var(--cb-space-2);
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-surface);
  color: var(--cb-text-muted);
}

.settings-select__search:focus-within {
  box-shadow: var(--cb-focus-ring);
}

.settings-select__search input {
  width: 100%;
  min-width: 0;
  padding: var(--cb-space-2) 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--cb-text);
  font: inherit;
}

.settings-select__search input::placeholder {
  color: var(--cb-text-muted);
}

.settings-select__menu {
  width: 100%;
  max-height: min(320px, 55vh);
  overflow-y: auto;
  padding: var(--cb-space-1);
  scrollbar-width: thin;
  scrollbar-color: var(--cb-border) transparent;
}

.settings-select__option {
  display: grid;
  width: 100%;
  min-height: 42px;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--cb-space-2);
  padding: var(--cb-space-2);
  border: 0;
  border-radius: var(--cb-radius-md);
  background: transparent;
  color: var(--cb-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.settings-select__option:hover,
.settings-select__option.is-active {
  background: var(--cb-surface);
}

.settings-select__option:focus-visible {
  outline: none;
  box-shadow: var(--cb-focus-ring);
}

.settings-select__option.is-selected .settings-select__option-label,
.settings-select__check {
  color: var(--cb-primary);
}

.settings-select__option-icon,
.settings-select__check {
  flex: none;
  font-size: 18px;
}

.settings-select__option-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.settings-select__option-label {
  overflow: hidden;
  font-size: var(--cb-font-md);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.settings-select__option-description {
  color: var(--cb-text-muted);
  font-size: var(--cb-font-xs);
  line-height: 1.35;
  white-space: normal;
}

.settings-select__empty {
  margin: 0;
  padding: var(--cb-space-3);
  color: var(--cb-text-muted);
  font-size: var(--cb-font-sm);
}

@keyframes settings-select-enter {
  from {
    opacity: 0;
    transform: translateY(-4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@keyframes settings-select-fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .settings-select__chevron {
    transition-duration: 0s;
  }

  .settings-select__panel {
    animation-name: settings-select-fade;
    animation-duration: var(--cb-motion-fast);
  }
}
</style>
