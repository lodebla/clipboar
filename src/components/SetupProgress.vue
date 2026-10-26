<template>
  <div
    class="setup-progress"
    :data-testid="testId"
    role="progressbar"
    :aria-label="label"
    aria-valuemin="1"
    :aria-valuemax="total"
    :aria-valuenow="current"
  >
    <span
      v-for="position in total"
      :key="position"
      :class="{ active: position <= current }"
      :aria-current="position === current ? 'step' : undefined"
    />
  </div>
</template>
<script setup lang="ts">
defineProps<{
  current: number;
  total: number;
  label: string;
  testId: string;
}>();
</script>
<style scoped>
.setup-progress {
  display: flex;
  gap: 8px;
  margin-top: 20px;
}
span {
  flex: 1;
  height: 5px;
  border-radius: 999px;
  background: var(--cb-border);
}
.active {
  background: var(--cb-primary);
}
</style>
