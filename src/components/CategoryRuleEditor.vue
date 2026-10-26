<template>
  <div class="rule-editor">
    <div class="editor-header row items-center">
      <span class="section-title">Regole personalizzate</span>
      <span v-if="rules.length > 0" class="rule-count">{{ rules.length }}</span>
      <q-space />
      <q-btn
        unelevated
        :color="rules.length === 0 ? 'primary' : undefined"
        :class="{
          'cta-button': rules.length === 0,
          'add-button': rules.length > 0,
        }"
        :icon="rules.length === 0 ? 'add_circle' : 'add'"
        :label="rules.length === 0 ? 'Crea la tua prima regola' : 'Aggiungi regola'"
        @click="openAddDialog"
      />
    </div>

    <div v-if="rules.length === 0" class="empty-state">
      <q-icon name="rule" size="56px" />
      <p class="empty-title">Nessuna regola personalizzata</p>
      <p class="empty-hint">
        Crea regole con espressioni regolari per organizzare automaticamente
        gli elementi degli appunti in schede personalizzate. Le regole vengono
        valutate dall’alto verso il basso. Si applica la prima corrispondenza.
      </p>
    </div>

    <div v-else class="rules-list">
      <div v-for="(rule, index) in rules" :key="rule.id" class="rule-card">
        <div class="rule-priority">
          <span class="priority-num">{{ index + 1 }}</span>
        </div>

        <div class="rule-body">
          <div class="rule-name">{{ rule.name }}</div>
          <div class="rule-meta">
            <code class="regex-code"
              >{{ rule.regex
              }}<span v-if="rule.flags" class="regex-flags"
                >/{{ rule.flags }}</span
              ></code
            >
            <span class="rule-arrow">&#8594;</span>
            <span
              class="target-label"
              :class="{ 'target-custom': rule.targetCategory === 'custom' }"
              >{{
                rule.targetCategory === "custom"
                  ? rule.customCategoryName
                  : categoryLabelMap[rule.targetCategory] || rule.targetCategory
              }}</span
            >
            <q-badge
              v-if="rule.exclusive"
              color="negative"
              class="exclusive-badge"
            >
              Esclusiva
            </q-badge>
          </div>
        </div>

        <div class="rule-actions">
          <q-btn
            flat
            round
            dense
            icon="arrow_upward"
            size="sm"
            @click="moveRule(index, -1)"
            :disable="index === 0"
          >
            <q-tooltip anchor="top middle" self="bottom middle"
              >Sposta in alto</q-tooltip
            >
          </q-btn>
          <q-btn
            flat
            round
            dense
            icon="arrow_downward"
            size="sm"
            @click="moveRule(index, 1)"
            :disable="index === rules.length - 1"
          >
            <q-tooltip anchor="top middle" self="bottom middle"
              >Sposta in basso</q-tooltip
            >
          </q-btn>
          <q-btn flat round dense icon="edit" size="sm" @click="editRule(rule)">
            <q-tooltip anchor="top middle" self="bottom middle"
              >Modifica regola</q-tooltip
            >
          </q-btn>
          <q-btn
            flat
            round
            dense
            icon="delete"
            size="sm"
            color="negative"
            @click="deleteRule(rule.id)"
          >
            <q-tooltip anchor="top middle" self="bottom middle"
              >Elimina regola</q-tooltip
            >
          </q-btn>
        </div>
      </div>
    </div>

    <q-dialog v-model="showDialog" persistent>
      <q-card class="dialog-card">
        <q-card-section class="dialog-header row items-center">
          <span class="dialog-title">{{
            editingRule ? "Modifica regola" : "Nuova regola"
          }}</span>
          <q-space />
          <q-btn
            flat
            round
            dense
            icon="close"
            v-close-popup
            @click="resetForm"
            size="sm"
          />
        </q-card-section>

        <q-separator />

        <q-card-section class="dialog-body">
          <div class="form-field">
            <q-input
              v-model="form.name"
              label="Nome della regola"
              placeholder="es. Messaggi di errore"
              dense
              outlined
              autofocus
            />
          </div>

          <div class="form-field">
            <q-input
              v-model="form.regex"
              label="Espressione regolare"
              placeholder="es. ^ERRORE:"
              dense
              outlined
              :error="regexError !== null"
              :error-message="regexError || ''"
            />
          </div>

          <div class="form-field">
            <q-input
              v-model="form.flags"
              label="Modificatori"
              placeholder="es. i (ignora maiuscole/minuscole), g (globale)"
              dense
              outlined
            />
          </div>

          <div class="form-field">
            <SettingsSelect
              v-model="form.targetCategory"
              :options="categoryOptions"
              label="Categoria di destinazione"
            />
          </div>

          <div v-if="form.targetCategory === 'custom'" class="form-field">
            <q-input
              v-model="form.customCategoryName"
              label="Nome della categoria personalizzata"
              placeholder="es. Transazioni"
              dense
              outlined
            />
          </div>

          <div class="form-field form-field-toggle">
            <q-toggle
              v-model="form.exclusive"
              label="Esclusiva: gli elementi corrispondenti non appariranno nella scheda «Tutte»"
              dense
            />
          </div>
        </q-card-section>

        <q-separator />

        <q-card-actions class="dialog-footer" align="right">
          <q-btn flat label="Annulla" v-close-popup @click="resetForm" />
          <q-btn
            unelevated
            label="Salva regola"
            color="primary"
            @click="saveRule"
            :disable="!isFormValid"
          />
        </q-card-actions>
      </q-card>
    </q-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed } from "vue";
import { CategoryRule } from "../shared/types";
import { uid } from "quasar";
import SettingsSelect from "./settings/SettingsSelect.vue";

const props = defineProps<{
  modelValue: CategoryRule[];
}>();

const emit = defineEmits(["update:modelValue"]);

const rules = computed({
  get: () => props.modelValue,
  set: (val) => emit("update:modelValue", val),
});

const showDialog = ref(false);
const editingRule = ref<CategoryRule | null>(null);
const regexError = ref<string | null>(null);

const emptyForm = {
  name: "",
  regex: "",
  flags: "",
  targetCategory: "text" as "text" | "image" | "link" | "code" | "custom",
  customCategoryName: "",
  exclusive: false,
};

const form = ref({ ...emptyForm });

const categoryOptions = [
  {
    label: "Testo",
    value: "text",
    description: "Regola gli appunti di testo.",
  },
  {
    label: "Immagine",
    value: "image",
    description: "Regola gli appunti con immagini.",
  },
  {
    label: "Link",
    value: "link",
    description: "Regola gli appunti che contengono link.",
  },
  {
    label: "Codice",
    value: "code",
    description: "Regola gli appunti di codice.",
  },
  {
    label: "Personalizzata",
    value: "custom",
    description: "Usa un nome di categoria scelto da te.",
  },
];

const categoryLabelMap: Record<string, string> = {
  text: "Testo",
  image: "Immagine",
  link: "Link",
  code: "Codice",
};

const isFormValid = computed(() => {
  if (!form.value.name || !form.value.regex) return false;
  if (form.value.targetCategory === "custom" && !form.value.customCategoryName)
    return false;

  try {
    new RegExp(form.value.regex, form.value.flags);
    return true;
  } catch {
    return false;
  }
});

function openAddDialog() {
  resetForm();
  showDialog.value = true;
}

function resetForm() {
  form.value = { ...emptyForm };
  regexError.value = null;
  editingRule.value = null;
}

function editRule(rule: CategoryRule) {
  editingRule.value = rule;
  form.value = { ...rule };
  regexError.value = null;
  showDialog.value = true;
}

function saveRule() {
  try {
    new RegExp(form.value.regex, form.value.flags);
  } catch {
    regexError.value = "Espressione regolare non valida";
    return;
  }

  const currentRule = editingRule.value;
  const newRule = { ...form.value, id: currentRule?.id || uid() };
  if (currentRule) {
    rules.value = rules.value.map((r) =>
      r.id === currentRule.id ? newRule : r,
    );
  } else {
    rules.value = [...rules.value, newRule];
  }
  showDialog.value = false;
  resetForm();
}

function deleteRule(id: string) {
  rules.value = rules.value.filter((r) => r.id !== id);
}

function moveRule(index: number, direction: number) {
  const newIndex = index + direction;
  if (newIndex >= 0 && newIndex < rules.value.length) {
    const newRules = [...rules.value];
    const temp = newRules[index];
    newRules[index] = newRules[newIndex];
    newRules[newIndex] = temp;
    rules.value = newRules;
  }
}
</script>

<style lang="scss" scoped>
.rule-editor {
  padding: 0;
}

.editor-header {
  padding: 12px 16px;
}

.section-title {
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-sm);
  font-weight: 600;
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
  color: var(--cb-text);
}

.rule-count {
  font-size: var(--cb-font-xs);
  font-weight: 600;
  color: var(--cb-text-muted);
  background: var(--cb-elevated);
  padding: 2px 8px;
  border-radius: var(--cb-radius-sm);
  margin-left: 8px;
}

.cta-button {
  font-size: var(--cb-font-sm);
  font-weight: 600;
  padding: 8px 20px;
  border-radius: var(--cb-radius-sm);
}

.add-button {
  font-size: var(--cb-font-sm);
  font-weight: 500;
  color: var(--cb-primary);
  background: transparent;
  padding: 4px 12px;
  border-radius: var(--cb-radius-sm);

  &:hover {
    background: var(--cb-elevated);
  }
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 36px 24px;
  text-align: center;

  .q-icon {
    color: var(--cb-text-muted);
    opacity: 0.4;
  }
}

.empty-title {
  font-size: var(--cb-font-md);
  font-weight: 600;
  color: var(--cb-text);
  margin: 12px 0 4px;
}

.empty-hint {
  font-size: var(--cb-font-sm);
  color: var(--cb-text-muted);
  line-height: 1.5;
  max-width: 300px;
  margin: 0;
}

.rules-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0 8px 8px;
}

.rule-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
  border: 1px solid transparent;
  transition:
    background var(--cb-motion-base) var(--cb-ease),
    border-color var(--cb-motion-base) var(--cb-ease),
    transform var(--cb-motion-fast) var(--cb-ease);

  &:hover {
    background: var(--cb-surface);
    border-color: var(--cb-border);
    transform: translateX(2px);

    .rule-actions {
      opacity: 1;
    }
  }
}

.rule-priority {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border-radius: var(--cb-radius-sm);
  background: var(--cb-surface);
  border: 1px solid var(--cb-border);
  display: flex;
  align-items: center;
  justify-content: center;
}

.priority-num {
  font-size: var(--cb-font-xs);
  font-weight: 700;
  color: var(--cb-text-muted);
  line-height: 1;
}

.rule-body {
  flex: 1;
  min-width: 0;
}

.rule-name {
  font-size: var(--cb-font-sm);
  font-weight: 600;
  color: var(--cb-text);
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.rule-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  flex-wrap: wrap;
}

.regex-code {
  font-family: var(--cb-font-mono);
  font-size: var(--cb-font-xs);
  background: var(--cb-surface);
  color: var(--cb-text);
  padding: 2px 7px;
  border-radius: var(--cb-radius-sm);
  border: 1px solid var(--cb-border);
  max-width: 220px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.regex-flags {
  font-size: var(--cb-font-xs);
  color: var(--cb-text-muted);
  font-weight: 500;
}

.rule-arrow {
  font-size: var(--cb-font-xs);
  color: var(--cb-text-muted);
  opacity: 0.5;
}

.target-label {
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-xs);
  font-weight: 600;
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
  color: var(--cb-primary);
  padding: 1px 6px;
  border-radius: var(--cb-radius-sm);
  background: rgba(var(--cb-primary-rgb), 0.12);
}

.target-custom {
  color: var(--cb-accent);
  background: rgba(var(--cb-accent-rgb), 0.12);
}

.exclusive-badge {
  font-family: var(--cb-font-display);
  font-size: var(--cb-font-xs);
  font-weight: 700;
  text-transform: var(--cb-label-transform);
  letter-spacing: var(--cb-label-tracking);
  padding: 2px 6px;
  border-radius: var(--cb-radius-sm);
}

.rule-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 2px;
  opacity: 0;
  transition: opacity var(--cb-motion-fast) var(--cb-ease);

  :deep(.q-btn) {
    color: var(--cb-text-muted);
    transition:
      color var(--cb-motion-fast) var(--cb-ease),
      background var(--cb-motion-fast) var(--cb-ease);

    &:hover {
      color: var(--cb-text);
      background: var(--cb-elevated);
    }

    &[color="negative"]:hover {
      color: var(--cb-danger);
      background: rgba(var(--cb-danger-rgb), 0.12);
    }
  }
}

.dialog-card {
  position: relative;
  background: var(--cb-surface) !important;
  color: var(--cb-text) !important;
  border: 1px solid var(--cb-border) !important;
  border-radius: var(--cb-radius-lg) !important;
  box-shadow: var(--cb-shadow-lg);
  overflow: hidden;
  min-width: 420px;
  max-width: 480px;
}

.dialog-card::before {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 2px;
  background: linear-gradient(90deg, var(--cb-primary), transparent 70%);
  opacity: var(--cb-hud-accent);
  pointer-events: none;
}

.dialog-header {
  padding: 14px 16px !important;
}

.dialog-title {
  font-size: var(--cb-font-lg);
  font-weight: 600;
  color: var(--cb-text);
}

.dialog-body {
  padding: 16px !important;
}

.form-field {
  margin-bottom: 16px;

  &:last-child {
    margin-bottom: 0;
  }
}

.form-field-toggle {
  padding-top: 4px;
}

.dialog-footer {
  padding: 10px 16px !important;
  gap: 8px;
}
</style>

<style lang="scss">
.dialog-card {
  background: var(--cb-surface) !important;

  .q-separator {
    background: var(--cb-border) !important;
  }

  .q-field--outlined .q-field__control {
    background: var(--cb-elevated) !important;
    border-color: var(--cb-border) !important;
    border-radius: var(--cb-radius-sm) !important;
    transition:
      border-color var(--cb-motion-base) var(--cb-ease),
      background var(--cb-motion-base) var(--cb-ease);

    &:before {
      border-color: var(--cb-border) !important;
    }

    &:after {
      border-color: var(--cb-primary) !important;
    }

    &:hover {
      background: var(--cb-surface) !important;
      border-color: var(--cb-text-muted) !important;
    }
  }

  .q-field--error .q-field__control {
    border-color: var(--cb-danger) !important;

    &:after {
      border-color: var(--cb-danger) !important;
    }
  }

  .q-field__native,
  .q-field__prefix,
  .q-field__suffix {
    color: var(--cb-text) !important;
    caret-color: var(--cb-primary) !important;
  }

  .q-field__native::placeholder {
    color: var(--cb-text-muted) !important;
    opacity: 0.5 !important;
  }

  .q-field__label {
    color: var(--cb-text-muted) !important;
  }

  .q-field__messages {
    color: var(--cb-danger) !important;
    font-size: var(--cb-font-xs) !important;
  }

  .q-field--focused .q-field__control {
    border-color: var(--cb-primary) !important;
    box-shadow: var(--cb-glow) !important;
  }

  .q-btn[color="primary"] {
    background: var(--cb-primary) !important;
    color: var(--cb-on-primary) !important;
    font-weight: 600 !important;
    border-radius: var(--cb-radius-sm) !important;

    &:hover {
      filter: brightness(1.1);
    }

    &.disabled {
      opacity: 0.4 !important;
    }
  }

  .q-btn.flat {
    color: var(--cb-text-muted) !important;

    &:hover {
      color: var(--cb-text) !important;
      background: var(--cb-elevated) !important;
    }
  }

  .q-btn[flat][round][dense] {
    color: var(--cb-text-muted) !important;

    &:hover {
      color: var(--cb-text) !important;
      background: var(--cb-elevated) !important;
    }
  }

  .q-toggle__label {
    color: var(--cb-text) !important;
    font-size: var(--cb-font-sm) !important;
  }

  .q-toggle__inner--falsy .q-toggle__track {
    background: var(--cb-elevated) !important;
    border: none !important;
    opacity: 1 !important;
  }

  .q-toggle__inner--truthy .q-toggle__track {
    background: var(--cb-primary) !important;
    border: none !important;
    opacity: 1 !important;
  }

  .q-toggle__inner--falsy .q-toggle__thumb {
    background: var(--cb-text-muted) !important;
  }

  .q-toggle__inner--truthy .q-toggle__thumb {
    background: var(--cb-toggle-thumb) !important;
  }

  .q-toggle__thumb {
    box-shadow: none !important;
  }

  .q-toggle__thumb:after {
    display: block !important;
    background: var(--cb-toggle-thumb) !important;
    box-shadow: var(--cb-shadow-sm) !important;
  }
}

.q-dialog__backdrop {
  background: rgba(var(--cb-shadow-rgb), 0.6) !important;
}

.q-menu {
  background: var(--cb-surface) !important;
  color: var(--cb-text) !important;
  border: 1px solid var(--cb-border) !important;
  border-radius: var(--cb-radius-md) !important;
  box-shadow: var(--cb-shadow-md) !important;

  .q-item {
    color: var(--cb-text) !important;
    min-height: 36px !important;
    font-size: var(--cb-font-sm) !important;

    &:hover,
    &.q-item--active,
    &.q-manual-focusable--focused {
      background: var(--cb-elevated) !important;
      color: var(--cb-primary) !important;
    }
  }

  .q-virtual-scroll__content,
  .q-scrollarea__content {
    background: var(--cb-surface) !important;
  }
}

.q-field--outlined .q-field__control {
  background: var(--cb-elevated) !important;
  border-color: var(--cb-border) !important;
  border-radius: var(--cb-radius-sm) !important;
}

.q-field--outlined .q-field__control:before {
  border-color: var(--cb-border) !important;
}

.q-field--outlined .q-field__control:after {
  border-color: var(--cb-primary) !important;
}

.q-field__label {
  color: var(--cb-text-muted) !important;
}

.q-field__native,
.q-field__prefix,
.q-field__suffix {
  color: var(--cb-text) !important;
}
</style>
