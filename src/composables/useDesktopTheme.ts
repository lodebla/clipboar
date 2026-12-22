import { useLayoutEffect } from "preact/hooks";
import type { SharedSettings } from "../shared/desktop-settings";
import { applyTheme } from "../themes";

/** Omit `shared` to subscribe to the bridge; null is a controlled system theme. */
export function useDesktopTheme(shared?: SharedSettings | null): void {
  const controlled = shared !== undefined;
  const themeName = shared?.themeName;

  useLayoutEffect(() => {
    const system = window.matchMedia?.("(prefers-color-scheme: dark)");
    const applySystemTheme = () =>
      applyTheme(system?.matches ? "midnight" : "light");
    let active = true;
    let request = 0;
    let usingSystem = !controlled || !themeName;
    const systemChanged = () => {
      if (usingSystem) applySystemTheme();
    };

    if (controlled && themeName) applyTheme(themeName);
    else applySystemTheme();
    system?.addEventListener("change", systemChanged);

    let unsubscribe: (() => void) | undefined;
    if (!controlled) {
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
      unsubscribe = window.clipboardDesktop.onSettingsInvalidated(
        () => void refresh(),
      );
      void refresh();
    }

    return () => {
      active = false;
      unsubscribe?.();
      system?.removeEventListener("change", systemChanged);
    };
  }, [controlled, themeName]);
}
