import { onBeforeUnmount, onMounted, watch, type Ref } from "vue";
import type { SharedSettings } from "../shared/desktop-settings";
import { applyTheme } from "../themes";

/** Keep each desktop window on the authoritative shared theme, not browser-local settings. */
export function useDesktopTheme(shared?: Ref<SharedSettings | null>): void {
  const system = window.matchMedia?.("(prefers-color-scheme: dark)");
  const applySystemTheme = () =>
    applyTheme(system?.matches ? "midnight" : "light");
  if (shared) {
    // Settings already reloads `shared` on invalidation; also covers local edits.
    watch(
      () => shared.value?.themeName,
      (name) => {
        if (name) applyTheme(name);
        else applySystemTheme();
      },
      { immediate: true },
    );
    return;
  }

  let active = true;
  let request = 0;
  let usingSystem = true;
  const systemChanged = () => {
    if (usingSystem) applySystemTheme();
  };
  let unsubscribe: (() => void) | undefined;
  const refresh = async () => {
    const current = ++request;
    try {
      const settings = await window.clipboardDesktop.getSharedSettings();
      if (active && current === request) {
        usingSystem = false;
        applyTheme(settings.themeName);
      }
    } catch {
      if (active && current === request) {
        usingSystem = true;
        applySystemTheme();
      }
    }
  };

  onMounted(() => {
    applySystemTheme();
    system?.addEventListener("change", systemChanged);
    unsubscribe = window.clipboardDesktop.onSettingsInvalidated(
      () => void refresh(),
    );
    void refresh();
  });
  onBeforeUnmount(() => {
    active = false;
    unsubscribe?.();
    system?.removeEventListener("change", systemChanged);
  });
}
