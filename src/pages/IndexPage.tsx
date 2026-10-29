import { IconSettings } from "@tabler/icons-preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import browser from "webextension-polyfill";
import { useClipboardStore } from "../stores/clipboard";
import { useFeedback } from "../composables/useFeedback";
import { navigate } from "../router";
import OnboardingTour from "../components/OnboardingTour";
import { Button } from "../../src-bex/ui/controls";
import { ONBOARDING_VERSION } from "../shared/onboarding";
import HistoryPanel from "../../src-bex/history-panel/HistoryPanel";
import type { HistoryActions, TooltipItem } from "../../src-bex/history-panel/actions";
import { createBexSurfaceClient } from "../../src-bex/tooltip/bex-surface-client";
import { generateTooltipCSS } from "../../src-bex/tooltip/styles";
import { copyPayload, IMAGE_NOT_INSERTABLE } from "../../src-bex/quick-armory/target-actions";
import { resolveMultiPasteText } from "../shared/multi-paste";
import "./IndexPage.css";

export default function IndexPage() {
  const store = useClipboardStore();
  const feedback = useFeedback();
  const [ready, setReady] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [linkPreviewEnablePending, setLinkPreviewEnablePending] = useState(false);
  const { port, client } = useMemo(() => {
    const port = browser.runtime.connect({ name: "history-panel" });
    return { port, client: createBexSurfaceClient(browser.runtime, port) };
  }, []);
  useEffect(() => {
    let active = true;
    void store.loadSettings().then(() => {
      if (!active) return;
      setReady(true);
      setShowOnboarding(store.settings.onboardingVersion < ONBOARDING_VERSION);
    });
    return () => { active = false; port.disconnect(); };
  }, [store, port]);
  const actions = useMemo<HistoryActions>(() => {
    async function payload(item: TooltipItem) {
      const result = await client.getPayload(item.id);
      if (!result.payload) throw new Error("Clip unavailable");
      return result.payload;
    }
    return {
      async paste(item) {
        const resolved = await payload(item);
        const result = await browser.runtime.sendMessage({ type: "paste-to-active", data: { content: resolved.content, type: resolved.type } }) as { success?: boolean; error?: string } | undefined;
        if (result?.success) return "done";
        if (resolved.type === "image" && result?.error === IMAGE_NOT_INSERTABLE) return await copyPayload(resolved) ? "copied-only" : "failed";
        return "failed";
      },
      async copy(item) { return await copyPayload(await payload(item)) ? "done" : "failed"; },
      async copyMany(items, separator) {
        const content = await resolveMultiPasteText(items.map(item => item.id), async id => (await client.getPayload(id)).payload, separator);
        if (!content) return "handled";
        return await copyPayload({ type: "text", content }) ? "done" : "failed";
      },
      async pasteMany(items, separator) {
        const content = await resolveMultiPasteText(items.map(item => item.id), async id => (await client.getPayload(id)).payload, separator);
        if (!content) return "handled";
        const result = await browser.runtime.sendMessage({ type: "paste-to-active", data: { content, type: "text" } }) as { success?: boolean } | undefined;
        return result?.success ? "done" : "failed";
      },
      async openLink(item) {
        const resolved = await payload(item);
        await browser.tabs.create({ url: resolved.content });
        return "done";
      },
    };
  }, [client]);
  async function onDensityChange(density: typeof store.settings.popupDensity) {
    const previous = store.settings.popupDensity;
    store.updateSettings({ popupDensity: density });
    try { if (!(await store.saveSettings())) throw new Error("Save failed"); }
    catch {
      store.updateSettings({ popupDensity: previous });
      feedback.error({ message: "Impossibile salvare la visualizzazione. Riprova.", timeout: 5000 });
    }
  }
  async function onEnableLinkPreviews() {
    if (store.settings.linkPreviews) return;
    const previous = store.settings.linkPreviews;
    setLinkPreviewEnablePending(true);
    store.updateSettings({ linkPreviews: true });
    try { if (!(await store.saveSettings())) throw new Error("Save failed"); }
    catch (error) { store.updateSettings({ linkPreviews: previous }); throw error; }
    finally { setLinkPreviewEnablePending(false); }
  }
  async function completeOnboarding() {
    if (store.settings.onboardingVersion >= ONBOARDING_VERSION) return;
    const previous = store.settings.onboardingVersion;
    store.updateSettings({ onboardingVersion: ONBOARDING_VERSION });
    try {
      if (!(await store.saveSettings())) throw new Error("Save failed");
      feedback.success({ message: "Configurazione completata", timeout: 1600 });
    } catch {
      store.updateSettings({ onboardingVersion: previous });
      feedback.error({ message: "Impossibile salvare la configurazione. Riprova.", timeout: 5000 });
    }
  }
  const settings = store.settings;
  return <main class="history-page">
    <header class="page-header"><strong>Cronologia appunti</strong><Button aria-label="Impostazioni" onClick={() => navigate("/settings")}><IconSettings size={18} stroke={1.75} aria-hidden="true" /></Button></header>
    <div id="clipboard-manager-tooltip" class="popup-history-panel">
      <style>{generateTooltipCSS(settings.themeName)}</style>
      <div class="popup-history-root">{ready && <HistoryPanel client={client} actions={actions} density={settings.popupDensity} onDensityChange={onDensityChange} categoryRules={settings.categoryRules} colorCategory={settings.colorCategory} multiPasteSeparator={settings.multiPasteSeparator} dateDisplay={{ format: settings.dateFormat, showAbsoluteInDetail: settings.showAbsoluteDateInDetail }} linkPreviewsEnabled={linkPreviewEnablePending ? false : settings.linkPreviews} onEnableLinkPreviews={onEnableLinkPreviews} autoFocusSearch={false} />}</div>
    </div>
    <OnboardingTour modelValue={showOnboarding} onChange={setShowOnboarding} onComplete={() => void completeOnboarding()} />
  </main>;
}
