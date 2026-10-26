<template>
  <span class="keycaps" :aria-label="keys.join(' + ')"
    ><template v-for="(key, index) in keys" :key="index"
      ><span v-if="index" aria-hidden="true">+</span
      ><kbd>{{ key }}</kbd></template
    ></span
  >
</template>
<script setup lang="ts">
import { computed } from "vue";
import { acceleratorKeyLabels } from "./shortcut-labels";
const props = defineProps<{ accelerator: string }>();
const keys = computed(() => acceleratorKeyLabels(props.accelerator));
</script>
<style scoped>
.keycaps {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  color: var(--cb-text-muted);
}
kbd {
  padding: 4px 7px;
  border: 1px solid var(--cb-border);
  border-radius: var(--cb-radius-sm);
  background: var(--cb-elevated);
  color: var(--cb-text);
  font: 12px var(--cb-font-mono);
}
</style>
