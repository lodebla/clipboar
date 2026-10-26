<template>
  <q-page class="history-page column no-wrap">
    <div class="page-header row items-center q-px-md q-py-sm">
      <span class="text-weight-bold" style="color: var(--cb-text)">Cronologia appunti</span>
      <q-space />
      <q-btn flat dense icon="settings" size="sm" aria-label="Impostazioni"
        style="color: var(--cb-text-muted)" @click="router.push('/settings')" />
    </div>
    <div id="clipboard-manager-tooltip" class="popup-history-panel">
      <component :is="'style'" v-text="panelStyles" />
      <div ref="panelRoot" class="popup-history-root" />
    </div>
    <onboarding-tour v-model="showOnboarding" @complete="completeOnboarding" />
  </q-page>
</template>

<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { h, render } from "preact";
import browser from "webextension-polyfill";
import { useClipboardStore } from "../stores/clipboard";
import { useFeedback } from "../composables/useFeedback";
import OnboardingTour from "../components/OnboardingTour.vue";
import { ONBOARDING_VERSION } from "../shared/onboarding";
import HistoryPanel from "../../src-bex/history-panel/HistoryPanel";
import type { HistoryActions, TooltipItem } from "../../src-bex/history-panel/actions";
import { createBexSurfaceClient } from "../../src-bex/tooltip/bex-surface-client";
import { generateTooltipCSS } from "../../src-bex/tooltip/styles";
import { copyPayload, IMAGE_NOT_INSERTABLE } from "../../src-bex/quick-armory/target-actions";
import { resolveMultiPasteText } from "../shared/multi-paste";

const router = useRouter();
const store = useClipboardStore();
const feedback = useFeedback();
const panelRoot = ref<HTMLElement | null>(null);
const showOnboarding = ref(false);
const linkPreviewEnablePending = ref(false);
const port = browser.runtime.connect({ name: "history-panel" });
const client = createBexSurfaceClient(browser.runtime, port);
const panelStyles = computed(() => generateTooltipCSS(store.settings.themeName) + `
  #clipboard-manager-tooltip.popup-history-panel {
    position: relative; display: flex; flex: 1 1 0; min-height: 0; overflow: hidden;
    width: 100%; border: 0; border-radius: 0; box-shadow: none; z-index: auto;
  }
  .popup-history-root { display: flex; flex: 1; min-height: 0; min-width: 0; }
  .popup-history-root > .history-panel { height: auto; flex: 1; min-height: 0; min-width: 0; }
`);

async function payload(item: TooltipItem) {
  const result = await client.getPayload(item.id);
  if (!result.payload) throw new Error("Clip unavailable");
  return result.payload;
}

const actions: HistoryActions = {
  async paste(item) {
    const resolved = await payload(item);
    const result = await browser.runtime.sendMessage({
      type: "paste-to-active", data: { content: resolved.content, type: resolved.type },
    }) as { success?: boolean; error?: string } | undefined;
    if (result?.success) return "done";
    // The field exists but cannot hold an image: copy it for a manual Ctrl+V.
    if (resolved.type === "image" && result?.error === IMAGE_NOT_INSERTABLE)
      return await copyPayload(resolved) ? "copied-only" : "failed";
    return "failed";
  },
  async copy(item) {
    return await copyPayload(await payload(item)) ? "done" : "failed";
  },
  async copyMany(items, separator) {
    const content = await resolveMultiPasteText(items.map(item => item.id), async id => (await client.getPayload(id)).payload, separator);
    if (!content) return "handled";
    return await copyPayload({ type: "text", content }) ? "done" : "failed";
  },
  async pasteMany(items, separator) {
    const content = await resolveMultiPasteText(items.map(item => item.id), async id => (await client.getPayload(id)).payload, separator);
    if (!content) return "handled";
    const result = await browser.runtime.sendMessage({
      type: "paste-to-active", data: { content, type: "text" },
    }) as { success?: boolean } | undefined;
    return result?.success ? "done" : "failed";
  },
  async openLink(item) {
    const resolved = await payload(item);
    await browser.tabs.create({ url: resolved.content });
    return "done";
  },
};

async function onDensityChange(density: typeof store.settings.popupDensity) {
  const previous = store.settings.popupDensity;
  store.settings.popupDensity = density;
  try {
    if (!(await store.saveSettings())) throw new Error("Save failed");
  } catch {
    store.settings.popupDensity = previous;
    feedback.error({ message: "Impossibile salvare la visualizzazione. Riprova.", timeout: 5000 });
  }
}

async function onEnableLinkPreviews() {
  if (store.settings.linkPreviews) return;
  const previous = store.settings.linkPreviews;
  linkPreviewEnablePending.value = true;
  store.settings.linkPreviews = true;
  try {
    if (!(await store.saveSettings())) throw new Error("Save failed");
  } catch (error) {
    store.settings.linkPreviews = previous;
    throw error;
  } finally {
    linkPreviewEnablePending.value = false;
    mountPanel();
  }
}

function mountPanel() {
  if (!panelRoot.value) return;
  render(h(HistoryPanel, {
    client, actions, density: store.settings.popupDensity,
    onDensityChange, categoryRules: store.settings.categoryRules,
    colorCategory: store.settings.colorCategory,
    multiPasteSeparator: store.settings.multiPasteSeparator,
    dateDisplay: {
      format: store.settings.dateFormat,
      showAbsoluteInDetail: store.settings.showAbsoluteDateInDetail,
    },
    linkPreviewsEnabled: linkPreviewEnablePending.value ? false : store.settings.linkPreviews,
    onEnableLinkPreviews,
    autoFocusSearch: false,
  }), panelRoot.value);
}

watch(() => [
  store.settings.popupDensity,
  store.settings.multiPasteSeparator,
  store.settings.categoryRules,
  store.settings.colorCategory,
  store.settings.dateFormat,
  store.settings.showAbsoluteDateInDetail,
  store.settings.linkPreviews,
], mountPanel, { deep: true });
onMounted(async () => {
  await store.loadSettings();
  mountPanel();
  showOnboarding.value = store.settings.onboardingVersion < ONBOARDING_VERSION;
});
onBeforeUnmount(() => {
  if (panelRoot.value) render(null, panelRoot.value);
  port.disconnect();
});

async function completeOnboarding() {
  if (store.settings.onboardingVersion >= ONBOARDING_VERSION) return;
  const previous = store.settings.onboardingVersion;
  store.settings.onboardingVersion = ONBOARDING_VERSION;
  try {
    if (!(await store.saveSettings())) throw new Error("Save failed");
    feedback.success({ message: "Configurazione completata", timeout: 1600 });
  } catch {
    store.settings.onboardingVersion = previous;
    feedback.error({ message: "Impossibile salvare la configurazione. Riprova.", timeout: 5000 });
  }
}
</script>

<style lang="scss" scoped>
.history-page { height: 100%; min-height: 0 !important; }
.page-header { flex: 0 0 auto; border-bottom: 1px solid var(--cb-border); }
</style>
