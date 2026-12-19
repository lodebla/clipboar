import { h, render } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { IconArrowRight, IconCheck, IconCopy, IconLoader2 } from "@tabler/icons-preact";
import { QuickArmoryApp, type ArmoryFeedback } from "../../src-bex/quick-armory/App";
import { generateQuickArmoryCSS } from "../../src-bex/quick-armory/styles";
import {
  getSessionDefaultIndex,
  resolveRefreshedSelection,
  type QuickArmoryEntry,
  type QuickArmorySession,
} from "../shared/quick-armory";
import { prioritizeSuggestions } from "../shared/paste-suggestions";
import type { SharedSettings } from "../shared/desktop-settings";
import type { PasteResult } from "../shared/paste-contracts";
import type { OverlayState, OverlayTargetSummary } from "../shared/desktop-overlay";
import type { SurfaceSyncStatus } from "../shared/surface-client";
import type { ClipboardDesktopApi } from "../types/desktop-bridge";
import { DEFAULT_THEME, resolveTheme, themeVariablesRule } from "../themes";
import { PASTE_DIAGNOSTIC } from "../shared/paste-diagnostics";
import {
  createDesktopArmoryClient,
  type DesktopArmoryClient,
} from "./desktop-armory-client";

const COPY_ONLY_CLOSE_DELAY_MS = 1200;

type ArmorySharedSettings = Pick<
  SharedSettings,
  "themeName" | "armorySize" | "dateFormat" | "showAbsoluteDateInDetail" | "linkPreviews" | "colorCategory"
>;

const DEFAULT_ARMORY_SETTINGS: ArmorySharedSettings = {
  themeName: DEFAULT_THEME,
  armorySize: "standard",
  dateFormat: "relative",
  showAbsoluteDateInDetail: true,
  linkPreviews: false,
  colorCategory: false,
};

const DESKTOP_ARMORY_CSS = `
  :host { display: flex; position: fixed; inset: 0; align-items: center; justify-content: center; }
  .desktop-armory {
    display: flex; flex-direction: column; align-items: center; gap: var(--cb-space-2);
    max-width: 100%; font-family: var(--cb-font-body);
  }
  .desktop-armory-status {
    position: relative; overflow: hidden; margin: 0;
    font-size: var(--cb-font-md); color: var(--cb-text); background: var(--cb-surface);
    border: 1px solid var(--cb-border); padding: var(--cb-space-2) var(--cb-space-4);
    border-radius: var(--cb-radius-lg); box-shadow: var(--cb-shadow-md);
  }
  .desktop-armory-status[data-unavailable="true"] { color: var(--cb-danger); }
  .desktop-armory-target, .desktop-armory-sync {
    display: flex; align-items: center; justify-content: center; gap: var(--cb-space-1);
    max-width: 100%; min-width: 0; box-sizing: border-box;
    font-family: var(--cb-font-display); font-size: var(--cb-font-xs);
    text-transform: var(--cb-label-transform); letter-spacing: var(--cb-label-tracking);
    color: var(--cb-text-muted); background: var(--cb-surface);
    border: 1px solid var(--cb-border); padding: var(--cb-space-1) var(--cb-space-2);
    border-radius: var(--cb-radius-sm); margin: 0;
    overflow: hidden;
  }
  .desktop-armory-target[data-target="connected"],
  .desktop-armory-target[data-target="ready-next-open"] {
    color: var(--cb-success); border-color: var(--cb-success);
  }
  .desktop-armory-sync {
    transition: color var(--cb-motion-fast) var(--cb-ease-out),
      border-color var(--cb-motion-fast) var(--cb-ease-out);
  }
  .desktop-armory-target[data-target="starting"] {
    color: var(--cb-text); border-color: var(--cb-primary);
  }
  .desktop-armory-target svg { flex: 0 0 auto; }
  .desktop-target-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .desktop-sr-only {
    position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
    overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0;
  }
  .desktop-target-spinner { animation: desktop-target-spin 1s linear infinite; }
  @keyframes desktop-target-spin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .desktop-target-spinner { animation: none; }
  }
  .desktop-armory-sync[data-sync="error"] {
    color: var(--cb-danger); border-color: var(--cb-danger);
  }
`;

/** Feedback for an Armory confirmation. */
export function describeArmoryResult(result: PasteResult): string {
  switch (result.status) {
    case "confirmed":
      return "Inserito";
    case "injected-unverified":
      return "Comando di incolla inviato";
    case "copied-only":
      if (result.diagnosticCode === PASTE_DIAGNOSTIC.fileUnavailable) {
        return "File non più disponibile";
      }
      if (result.diagnosticCode === PASTE_DIAGNOSTIC.targetMissing && !result.copied) {
        return "Nessuna destinazione per incollare.";
      }
      return "Copiato negli appunti: premi Ctrl+V nella destinazione.";
    case "target-stale":
      return result.copied
        ? "Destinazione non disponibile: la clip è negli appunti."
        : "Nessuna destinazione per incollare.";
    case "permission-denied":
      return result.copied
        ? "Incolla non consentito: la clip è negli appunti."
        : "Clip non disponibile: sblocca il profilo e riprova.";
    case "unsupported":
      return result.copied
        ? "Incolla automatico non disponibile: la clip è negli appunti."
        : "Impossibile incollare questa clip.";
}
}

export function DesktopArmoryShell({
  client,
  getSettings,
}: {
  client: DesktopArmoryClient;
  getSettings(): Promise<ArmorySharedSettings>;
}) {
  const [catalog, setCatalog] = useState<QuickArmorySession | null>(null);
  const [selection, setSelection] = useState<{ id: string; index: number } | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [settings, setSettings] = useState<ArmorySharedSettings>(DEFAULT_ARMORY_SETTINGS);
  // The native backend sizes the window from `armorySize` when it shows the
  // HUD, so a size change that arrives while visible applies at the next opening.
  const [hudSize, setHudSize] = useState<ArmorySharedSettings["armorySize"]>(
    DEFAULT_ARMORY_SETTINGS.armorySize,
  );
  const settingsRef = useRef<ArmorySharedSettings>(DEFAULT_ARMORY_SETTINGS);
  const hudSizeLoadedRef = useRef(false);
  const [openings, setOpenings] = useState(0);
  const [target, setTarget] = useState<OverlayTargetSummary | null>(null);
  const [pasteWarmup, setPasteWarmup] = useState<OverlayState["pasteWarmup"]>(null);
  const [sync, setSync] = useState<SurfaceSyncStatus>("live");
  const [shellError, setShellError] = useState<string | null>(null);
  const session = useMemo(() => {
    if (catalog?.mode !== "chronological" || !target?.suggestedIds) return catalog;
    const entries = prioritizeSuggestions(catalog.entries, target.suggestedIds);
    return entries === catalog.entries ? catalog : { ...catalog, entries, selectedId: entries[0].id };
  }, [catalog, target?.suggestedIds]);
  const selectedIndex = !session ? -1 : selection
    ? resolveRefreshedSelection(session, selection.id, selection.index)
    : getSessionDefaultIndex(session);
  const selectedId = session?.entries[selectedIndex]?.id;
  const currentSelection = useRef(selection);
  useLayoutEffect(() => {
    currentSelection.current = selectedId ? { id: selectedId, index: selectedIndex } : null;
  }, [selectedId, selectedIndex]);
  const requestRef = useRef(0);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const shellErrorTimerRef = useRef<number | undefined>(undefined);
  const settingsRequestRef = useRef(0);
  // Selection is only preserved across refreshes while the HUD is on screen;
  // a hidden HUD always reopens on the session default.
  const visibleRef = useRef(false);

  const showShellError = useCallback((message: string) => {
    window.clearTimeout(shellErrorTimerRef.current);
    setShellError(message);
    shellErrorTimerRef.current = window.setTimeout(() => setShellError(null), 5000);

  }, []);
  const loadSettings = useCallback(async () => {
    const request = ++settingsRequestRef.current;
    try {
      const next = await getSettings();
      if (request !== settingsRequestRef.current) return;
      settingsRef.current = next;
      setSettings(next);
      // The first read always applies: the route may mount while already visible.
      if (!visibleRef.current || !hudSizeLoadedRef.current) setHudSize(next.armorySize);
      hudSizeLoadedRef.current = true;
    } catch {
      if (request === settingsRequestRef.current) {
        showShellError("Impossibile caricare le impostazioni: riapri Quick Armory.");
      }
    }
  }, [getSettings, showShellError]);

  /**
   * Loads the session. A fresh opening starts at the session default; a live
   * refresh keeps the same clip (or position) selected.
   */
  const load = useCallback(
    async (fresh: boolean) => {
      const request = ++requestRef.current;
      try {
        const next = await client.getSession();
        if (request !== requestRef.current) return;
        setCatalog(next);
        setSelection(fresh ? null : currentSelection.current);
        setUnavailable(false);
      } catch {
        if (request !== requestRef.current) return;
        // Never keep showing (or confirming) clips from a session that can
        // no longer be read, e.g. after the profile was locked.
        setCatalog(null);
        setSelection(null);
        setUnavailable(true);
      }
    },
    [client],
  );

  useEffect(() => {
    void load(true);
    let statusEventSeen = false;
    let active = true;
    void client.getSyncStatus?.().then(
      (status) => {
        if (active && !statusEventSeen) setSync(status);
      },
      () => {
        if (active && !statusEventSeen) setSync("error");
      },
    );
    const unsubscribeSync = client.onSyncStatusChanged?.((status) => {
      statusEventSeen = true;
      setSync(status);
    });
    void loadSettings();
    // The route may mount after the first opening was announced.
    let overlayEventSeen = false;
    void client.getOverlayState().then((state) => {
      if (!active || overlayEventSeen) return;
      visibleRef.current = state.visible;
      setTarget(state.visible ? state.target : null);
      setPasteWarmup(state.pasteWarmup);
    }, () => {
      if (active && !overlayEventSeen) showShellError("Impossibile leggere la destinazione: riapri Quick Armory.");
    });
    const unsubscribeLock = client.onLockChanged((locked) => {
      if (locked) {
        requestRef.current += 1;
        overlayEventSeen = true;
        setTarget(null);
        setCatalog(null);
        setSelection(null);
        setUnavailable(true);
      } else {
        void load(visibleRef.current === false);
      }
    });
    const unsubscribeSession = client.onSessionChanged(() => {
      void load(visibleRef.current === false);
      void loadSettings();
    });
    const unsubscribeVisibility = client.onOverlayState(({ visible, target: next, pasteWarmup: nextWarmup }) => {
      overlayEventSeen = true;
      setTarget(visible ? next : null);
      setPasteWarmup(nextWarmup);
      if (visible === visibleRef.current) return;
      window.clearTimeout(closeTimerRef.current);
      visibleRef.current = visible;
      if (!visible) {
        setSelection(null);
        // The next opening is a new session (default selection, fresh HUD);
        // it is prepared while hidden so the first key press is never lost.
        setOpenings((value) => value + 1);
        setHudSize(settingsRef.current.armorySize);
        void load(true);
        void loadSettings();
      }
    });
    return () => {
      active = false;
      unsubscribeSession();
      unsubscribeVisibility();
      unsubscribeLock();
      unsubscribeSync?.();
      settingsRequestRef.current += 1;
      window.clearTimeout(closeTimerRef.current);
      window.clearTimeout(shellErrorTimerRef.current);
    };
  }, [client, load, loadSettings, showShellError]);

  const selectIndex = useCallback((index: number) => {
    const entry = session?.entries[index];
    setSelection(entry ? { id: entry.id, index } : null);
  }, [session]);

  const close = useCallback(() => {
    void client.close().catch(() =>
      showShellError("Impossibile chiudere Quick Armory: premi Esc e riprova."),
    );
  }, [client, showShellError]);
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const clickedInside = event.composedPath().some(
        (target) => target instanceof Element && target.matches(".desktop-armory"),
      );
      if (!clickedInside) close();
    };
    window.addEventListener("pointerdown", handlePointerDown, true);
    return () => window.removeEventListener("pointerdown", handlePointerDown, true);
  }, [close]);

  const confirm = useCallback(
    async (entry: QuickArmoryEntry): Promise<ArmoryFeedback> => {
      let result: PasteResult;
      try {
        result = await client.confirm(entry.id);
      } catch {
        return { kind: "error", message: "Impossibile incollare questa clip." };
      }
      const feedback = describeArmoryResult(result);
      if (result.status === "copied-only" && result.copied) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = window.setTimeout(close, COPY_ONLY_CLOSE_DELAY_MS);
      }
      return {
        kind: result.injected || (result.status === "copied-only" && result.copied) ? "info" : "error",
        message: feedback,
      };
    },
    [client, close],
  );

  const themeName = resolveTheme(settings.themeName).name;
  const css = useMemo(
    () => `${generateQuickArmoryCSS(themeName)}\n${themeVariablesRule(".desktop-armory", themeName)}\n${DESKTOP_ARMORY_CSS}`,
    [themeName],
  );
  const targetState = target ? "connected" : pasteWarmup ?? "copy-only";
  const suggested = session?.mode === "chronological" && selectedId &&
    !session.entries[selectedIndex].isPinned && target?.suggestedIds?.includes(selectedId);
  const targetLabel = target ? `${target.label}${suggested ? " · Suggerita" : ""}`
    : targetState === "starting" ? "Avvio incolla diretto…"
    : targetState === "ready-next-open" ? "Incolla diretto pronto"
    : "Solo copia: nessuna destinazione catturata";
  const targetExplanation = target ? `Incolla in ${target.label}${suggested ? " · Suggerita per questa finestra" : ""}`
    : targetState === "starting" ? "Incolla diretto in avvio: per ora Invio copia la clip negli appunti, poi incolla tu con Ctrl+V."
    : targetState === "ready-next-open" ? "Pronto dalla prossima apertura: questa volta Invio copia negli appunti."
    : "Nessuna destinazione catturata";

  return (
    <div class="desktop-armory" data-theme={themeName}>
      <style>{css}</style>
      {session && (
        <p class="desktop-armory-target" data-testid="armory-target-status" data-target={targetState}
          role="status" aria-live="polite" title={targetExplanation}>
          {targetState === "starting"
            ? <IconLoader2 class="desktop-target-spinner" aria-hidden="true" size={14} stroke={1.75} />
            : targetState === "ready-next-open"
              ? <IconCheck aria-hidden="true" size={14} stroke={1.75} />
              : target
                ? <IconArrowRight aria-hidden="true" size={14} stroke={1.75} />
                : <IconCopy aria-hidden="true" size={14} stroke={1.75} />}
          <span class="desktop-target-label" aria-hidden="true">{targetLabel}</span>
          <span class="desktop-sr-only">{targetExplanation}</span>
        </p>
      )}
      {(sync === "offline" || sync === "error") && (
        <p class="desktop-armory-sync" data-testid="armory-sync-status" data-sync={sync} role="status">
          {sync === "error" ? "Errore di sincronizzazione" : "Sync offline"}
        </p>
      )}
      {shellError && <p class="desktop-armory-status" role="alert">{shellError}</p>}
      {session ? (
        <QuickArmoryApp
          key={openings}
          session={session}
          selectedIndex={selectedIndex}
          onSelectIndex={selectIndex}
          onConfirm={confirm}
          onClose={close}
          getThumbnail={client.getThumbnail}
          getAppIcon={client.getAppIcon}
          getFileAvailability={client.getFileAvailability}
          confirmActionLabel={target ? "Incolla" : "Copia"}
          getLinkPreview={client.getLinkPreview}
          size={hudSize}
          colorCategory={settings.colorCategory}
          dateDisplay={{
            format: settings.dateFormat,
            showAbsoluteInDetail: settings.showAbsoluteDateInDetail,
          }}
        />
      ) : (
        <p class="desktop-armory-status" data-unavailable={unavailable} role="status">
          {unavailable
            ? "Quick Armory non disponibile: il profilo è bloccato."
            : "Caricamento…"}
        </p>
      )}
    </div>
  );
}

/** Desktop Quick Armory renderer entry (`#/armory`), mounted in a shadow root. */
export function mountDesktopArmory(container: HTMLElement): () => void {
  const desktop: ClipboardDesktopApi | undefined = window.clipboardDesktop;
  if (!desktop) throw new Error("Desktop bridge unavailable");
  const host = document.createElement("div");
  host.id = "clipboard-manager-quick-armory-host";
  container.replaceChildren(host);
  const root = host.attachShadow({ mode: "open" });
  const client = createDesktopArmoryClient(desktop);
  const getSettings = () => desktop.getSharedSettings();
  render(<DesktopArmoryShell client={client} getSettings={getSettings} />, root);
  return () => render(null, root);
}
