<template>
  <div ref="host" class="desktop-overlay-root" />
</template>

<script setup lang="ts">
/**
 * Electron `#/tooltip` overlay route. Mounts the Preact desktop Tooltip shell
 * (its own shadow root) instead of Vue UI. The route is lazy-loaded, so the
 * overlay renderer never enters the popup/SPA bundles.
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import { mountDesktopTooltip } from "../../src-electron/renderer/tooltip-entry";

const host = ref<HTMLElement | null>(null);
let unmount: (() => void) | undefined;

onMounted(() => {
  if (host.value) unmount = mountDesktopTooltip(host.value);
});

onBeforeUnmount(() => {
  unmount?.();
});
</script>
