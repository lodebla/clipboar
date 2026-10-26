<template>
  <q-dialog
    :model-value="modelValue"
    seamless
    position="bottom"
    @update:model-value="$emit('update:modelValue', $event)"
  >
    <q-card class="onboarding-card">
      <q-card-section class="row items-start no-wrap q-pb-none">
        <div>
          <div class="text-h6">Introduzione</div>
          <div class="text-caption onboarding-muted">
            {{ activeStep + 1 }} di {{ steps.length }}
          </div>
        </div>
        <q-space />
        <q-btn
          flat
          round
          dense
          icon="close"
          aria-label="Salta introduzione"
          @click="finish"
        />
      </q-card-section>

      <q-card-section>
        <div class="onboarding-visual">
          <q-icon :name="steps[activeStep].icon" size="44px" />
        </div>
        <div class="text-subtitle1 text-weight-medium q-mt-md">
          {{ steps[activeStep].title }}
        </div>
        <div class="text-body2 onboarding-copy q-mt-sm">
          {{ steps[activeStep].body }}
        </div>
      </q-card-section>

      <q-card-section class="row items-center q-pt-none">
        <div class="onboarding-dots" aria-hidden="true">
          <span
            v-for="(_, index) in steps"
            :key="index"
            :class="{ active: index === activeStep }"
          />
        </div>
        <q-space />
        <q-btn
          v-if="activeStep > 0"
          flat
          label="Indietro"
          @click="activeStep -= 1"
        />
        <q-btn
          color="primary"
          :label="activeStep === steps.length - 1 ? 'Fine' : 'Avanti'"
          @click="next"
        />
      </q-card-section>
    </q-card>
  </q-dialog>
</template>

<script setup lang="ts">
import { ref } from "vue";

defineProps<{
  modelValue: boolean;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: boolean];
  complete: [];
}>();

const activeStep = ref(0);

const steps = [
  {
    icon: "history",
    title: "Cronologia automatica",
    body: "Ogni copia viene salvata nella cronologia locale e sincronizzata tra popup, tooltip e background.",
  },
  {
    icon: "manage_search",
    title: "Ricerca, categorie e fissati",
    body: "Usa ricerca fuzzy, tab, filtri e pin per trovare velocemente gli elementi importanti.",
  },
  {
    icon: "keyboard_command_key",
    title: "Tooltip e shortcut",
    body: "Apri il tooltip sugli input, incolla dalla cronologia e personalizza scorciatoie e posizione dalle impostazioni.",
  },
];

function next() {
  if (activeStep.value < steps.length - 1) {
    activeStep.value += 1;
    return;
  }
  finish();
}

function finish() {
  activeStep.value = 0;
  emit("update:modelValue", false);
  emit("complete");
}
</script>

<style lang="scss" scoped>
.onboarding-card {
  position: relative;
  overflow: hidden;
  width: min(360px, calc(100vw - 32px));
  background: var(--cb-surface);
  color: var(--cb-text);
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-lg);
  box-shadow: var(--cb-shadow-lg);
}

.onboarding-card::before {
  content: "";
  position: absolute;
  inset: 0 0 auto;
  height: 2px;
  background: linear-gradient(90deg, var(--cb-primary), transparent 70%);
  opacity: var(--cb-hud-accent);
  pointer-events: none;
}

.onboarding-muted,
.onboarding-copy {
  color: var(--cb-text-muted);
}

.onboarding-visual {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 72px;
  height: 72px;
  color: var(--cb-primary);
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-md);
  background: var(--cb-elevated);
}

.onboarding-dots {
  display: flex;
  gap: 6px;

  span {
    width: 7px;
    height: 7px;
    border-radius: var(--cb-radius-sm);
    background: var(--cb-border);

    &.active {
      background: var(--cb-primary);
    }
  }
}
</style>
