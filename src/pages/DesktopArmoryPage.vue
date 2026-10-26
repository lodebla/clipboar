<template>
  <div ref="host" class="desktop-overlay-root" />
</template>

<script setup lang="ts">
/**
 * Electron `#/armory` overlay route. Mounts the Preact Quick Armory HUD in a
 * shadow root. Lazy-loaded, so it never enters the popup/SPA bundles.
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import { mountDesktopArmory } from "../../src-electron/renderer/armory-entry";

const host = ref<HTMLElement | null>(null);
let unmount: (() => void) | undefined;

onMounted(() => {
  if (host.value) unmount = mountDesktopArmory(host.value);
});

onBeforeUnmount(() => {
  unmount?.();
});
</script>

<style>
/* The Armory window is transparent: only the HUD is painted. */
html:has(.desktop-overlay-root),
body:has(.desktop-overlay-root) {
  background: transparent !important;
}
</style>
