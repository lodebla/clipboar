<template>
  <section aria-labelledby="settings-ignored-apps">
    <h2 id="settings-ignored-apps" class="text-h6">App ignorate</h2>
    <p class="settings-help">Gli appunti copiati da queste applicazioni non vengono salvati nella cronologia.</p>
    <ul v-if="apps.length" class="ignored-apps">
      <li v-for="executable in apps" :key="executable">
        <img v-if="icons[executable]" :src="icons[executable]" width="32" height="32" alt="" />
        <q-icon v-else name="apps" size="32px" aria-hidden="true" />
        <div class="ignored-app-label">
          <strong>{{ executable.split(/[\\/]/).pop() }}</strong>
          <span>{{ executable }}</span>
        </div>
        <q-btn flat round icon="close" :disable="busy"
          :aria-label="`Rimuovi ${executable.split(/[\\/]/).pop()}`"
          @click="remove(executable)" />
      </li>
    </ul>
    <p v-else class="settings-help">Nessuna app ignorata.</p>
    <q-btn outline icon="add" label="Scegli eseguibile" data-testid="pick-ignored-app"
      :disable="busy || apps.length >= 100" :loading="busy" @click="pick" />
    <p v-if="apps.length >= 100" class="settings-help">Hai raggiunto il limite di 100 app ignorate.</p>
    <p v-if="error" class="settings-error" role="alert">{{ error }}</p>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from "vue";
import { normalizeIgnoredApps, type DesktopSurfaceSettings } from "../shared/desktop-settings";

const props = defineProps<{ apps: string[] }>();
const emit = defineEmits<{ updated: [settings: DesktopSurfaceSettings] }>();
const busy = ref(false);
const error = ref<string | null>(null);
const icons = ref<Record<string, string>>({});
let iconRequest = 0;
watch(() => [...props.apps], async (apps) => {
  const request = ++iconRequest;
  icons.value = {};
  const results = await Promise.all(apps.map(async (executable) => {
    const icon = await window.clipboardDesktop.getIgnoredAppIcon(executable).catch(() => null);
    return [executable, icon] as const;
  }));
  if (request !== iconRequest) return;
  icons.value = Object.fromEntries(results.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}, { immediate: true });
onBeforeUnmount(() => { iconRequest++; });

async function save(apps: string[]): Promise<void> {
  const settings = await window.clipboardDesktop.updateDesktopSettings({ ignoredApps: apps });
  emit("updated", settings);
}

async function pick(): Promise<void> {
  if (busy.value || props.apps.length >= 100) return;
  busy.value = true;
  error.value = null;
  try {
    const executable = await window.clipboardDesktop.pickIgnoredAppExecutable();
    if (executable === null) return;
    const apps = normalizeIgnoredApps([...props.apps, executable]);
    if (!apps) throw new Error("INVALID_EXECUTABLE");
    if (apps.length !== props.apps.length) await save(apps);
  } catch {
    error.value = "Impossibile aggiornare le app ignorate.";
  } finally {
    busy.value = false;
  }
}

async function remove(executable: string): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    await save(props.apps.filter((app) => app !== executable));
  } catch {
    error.value = "Impossibile aggiornare le app ignorate.";
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
section > p { margin: 0; }
.settings-help {
  color: var(--cb-text-muted);
  font-size: var(--cb-font-sm);
  line-height: 1.5;
}
.settings-error { color: var(--cb-danger); }
.ignored-apps {
  list-style: none;
  margin: 0;
  padding: 0;
}
.ignored-apps li {
  display: flex;
  align-items: center;
  gap: var(--cb-space-3);
  padding: var(--cb-space-2) 0;
}
.ignored-app-label {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
}
.ignored-app-label span {
  overflow-wrap: anywhere;
  color: var(--cb-text-muted);
  font-size: var(--cb-font-sm);
}
</style>
