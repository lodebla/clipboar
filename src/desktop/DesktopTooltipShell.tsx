import { h } from "preact";
import {
  IconCheck,
  IconArrowRight,
  IconCopy,
  IconLoader2,
  IconPin,
  IconPinFilled,
  IconSettings,
  IconX,
} from "@tabler/icons-preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import HistoryPanel from "../../src-bex/history-panel/HistoryPanel";
import type { HistoryActions } from "../../src-bex/history-panel/actions";
import type { HistoryViewDensity } from "../../src-bex/tooltip/density";
import type { HistoryDateDisplay } from "../shared/history-date";
import { generateTooltipCSS } from "../../src-bex/tooltip/styles";
import type {
  DesktopSurfaceSettings,
  SharedSettings,
} from "../shared/desktop-settings";
import type { OverlayState } from "../shared/desktop-overlay";
import type { PasteResult } from "../shared/paste-contracts";
import { PASTE_DIAGNOSTIC } from "../shared/paste-diagnostics";
import type { SurfaceSyncStatus } from "../shared/surface-client";
import type {
  ClipboardDesktopApi,
  CryptoStatusSnapshot,
} from "../types/desktop-bridge";
import { DEFAULT_THEME, motionDurationMs, resolveTheme } from "../themes";
import { createDesktopSurfaceClient } from "./desktop-surface-client";
import { QuickSettingsDrawer } from "./QuickSettingsDrawer";
import desktopOverlayCss from "./desktop-overlay.css?inline";

/**
 * Desktop Tooltip shell. Embeds the shared `HistoryPanel` over the desktop
 * `SurfaceClient` and adds the desktop-only chrome: captured target, lock,
 * sync, and watcher status, the pin toggle, and the quick-settings drawer.
 * Paste and copy are runtime-owned: the renderer names the item and the
 * native backend resolves the payload, stages it, and injects into the
 * captured target.
 */
export interface DesktopTooltipShellProps {
  desktop: ClipboardDesktopApi;
}

type Feedback = { tone: "info" | "error" | "success"; message: string };

const COPY_ONLY_HIDE_DELAY_MS = 1200;
const SUCCESS_DELAY_MS = 1500;
const ERROR_DELAY_MS = 5000;

const SYNC_LABELS: Record<SurfaceSyncStatus, string> = {
  offline: "Sync offline",
  connecting: "Sync in corso",
  live: "Sync attiva",
  error: "Errore sync",
};

export function describePasteResult(result: PasteResult): Feedback | null {
  switch (result.status) {
    case "confirmed":
    case "injected-unverified":
      return null;
    case "copied-only":
      if (result.diagnosticCode === PASTE_DIAGNOSTIC.fileUnavailable) {
        return { tone: "error", message: "File non più disponibile" };
      }
      if (result.diagnosticCode === PASTE_DIAGNOSTIC.targetMissing && !result.copied) {
        return { tone: "error", message: "Nessuna destinazione per incollare." };
      }
      return {
        tone: "info",
        message: "Copiato negli appunti: premi Ctrl+V nella destinazione.",
      };
    case "target-stale":
      return result.copied
        ? {
            tone: "error",
            message:
              "La destinazione non è più disponibile: la clip è negli appunti, incolla con Ctrl+V.",
          }
        : { tone: "error", message: "Nessuna destinazione per incollare." };
    case "permission-denied":
      return {
        tone: "error",
        message: result.copied
          ? "Incolla non consentito: la clip è negli appunti, incolla con Ctrl+V."
          : "Clip non disponibile: sblocca il profilo e riprova.",
      };
    case "unsupported":
      return {
        tone: "error",
        message: result.copied
          ? "Incolla automatico non disponibile: la clip è negli appunti."
          : "Impossibile incollare questa clip.",
      };
}
}

export function DesktopTooltipShell({ desktop }: DesktopTooltipShellProps) {
  const client = useMemo(() => createDesktopSurfaceClient(desktop), [desktop]);
  const [shared, setShared] = useState<SharedSettings | null>(null);
  const [surface, setSurface] = useState<DesktopSurfaceSettings | null>(null);
  const [crypto, setCrypto] = useState<CryptoStatusSnapshot | null>(null);
  const [sync, setSync] = useState<SurfaceSyncStatus>("offline");
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  const [drawer, setDrawer] = useState<"closed" | "open" | "closing">("closed");
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [feedbackLeaving, setFeedbackLeaving] = useState(false);
  const [pinSaved, setPinSaved] = useState(false);
  const [session, setSession] = useState(0);
  const [passphrase, setPassphrase] = useState("");
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const drawerOpenerRef = useRef<HTMLButtonElement>(null);
  const restoreDrawerFocus = useRef(false);
  const drawerAvailable = crypto?.locked === false && shared !== null && surface !== null;
  const drawerOpen = drawerAvailable && drawer === "open";
  const hideTimerRef = useRef<number | undefined>(undefined);
  const feedbackTimerRef = useRef<number | undefined>(undefined);
  const drawerTimerRef = useRef<number | undefined>(undefined);
  const hidePendingRef = useRef(false);
  const settingsOpeningRef = useRef(false);
  const pendingPinRef = useRef<boolean | null>(null);
  const surfaceReadRef = useRef(0);
  const feedbackExitTimerRef = useRef<number | undefined>(undefined);
  const visibleRef = useRef(false);
  const pinSavedTimerRef = useRef<number | undefined>(undefined);

  const [loadFailed, setLoadFailed] = useState(false);
  const dismissDrawer = useCallback(() => {
    window.clearTimeout(drawerTimerRef.current);
    restoreDrawerFocus.current = false;
    setDrawer("closed");
  }, []);

  const loadShared = useCallback(
    () =>
      desktop.getSharedSettings().then(
        (settings) => {
          setShared(settings);
          setLoadFailed(false);
        },
        () => setLoadFailed(true),
      ),
    [desktop],
  );
  const loadSurface = useCallback(async () => {
    const request = ++surfaceReadRef.current;
    try {
      const settings = await desktop.getDesktopSettings();
      if (request === surfaceReadRef.current) setSurface(settings);
    } catch {
      if (request === surfaceReadRef.current) {
        setFeedback({ tone: "error", message: "Impossibile caricare le impostazioni: riprova." });
      }
    }
  }, [desktop]);

  useEffect(() => {
    void loadShared();
    void loadSurface();
    let lockEvent: boolean | undefined;
    let cryptoRequest = 0;
    const refreshCrypto = () => {
      const request = ++cryptoRequest;
      lockEvent = undefined;
      void desktop.getCryptoStatus().then(
        (status) => {
          if (request === cryptoRequest) setCrypto(lockEvent === undefined ? status : { ...status, locked: lockEvent });
        },
        () => {
          if (request === cryptoRequest) setFeedback({ tone: "error", message: "Impossibile leggere lo stato del profilo: riprova." });
        },
      );
    };
    refreshCrypto();
    void desktop.getSyncStatus().then(setSync, () => setSync("error"));
    let overlayEventSeen = false;
    void desktop.getOverlayState("tooltip").then((state) => {
      if (overlayEventSeen) return;
      visibleRef.current = state.visible;
      setOverlay(state);
    }, () => {
      if (!overlayEventSeen) setFeedback({ tone: "error", message: "Impossibile leggere la finestra: riprova." });
    });
    const unsubscribers = [
      desktop.onSettingsInvalidated((event) => {
        void (event.namespace === "shared" ? loadShared() : loadSurface());
      }),
      desktop.onLockStateChanged((event) => {
        lockEvent = event.locked;
        setCrypto((current) =>
          current ? { ...current, locked: event.locked } : current,
        );
        // Shared settings are repository-owned and unreadable while locked.
        if (event.locked) {
          overlayEventSeen = true;
          setOverlay(null);
          dismissDrawer();
        } else void loadShared();
      }),
      desktop.onSyncStatusChanged((event) => setSync(event.status)),
      desktop.onOverlayStateChanged(({ state }) => {
        if (state.surface !== "tooltip") return;
        overlayEventSeen = true;
        // A timed copy-only hide belongs to the session that scheduled it.
        if (state.visible !== visibleRef.current) {
          window.clearTimeout(hideTimerRef.current);
          hideTimerRef.current = undefined;
        }
        // The next opening needs a fresh session (new query, cleared search,
        // focused search field). It is prepared when the overlay hides, so
        // it is already mounted and loaded when shown: keys typed right
        // after opening are never sent to a session about to be replaced.
        if (!state.visible && visibleRef.current) {
          setSession((value) => value + 1);
          setFeedback(null);
          window.clearTimeout(feedbackTimerRef.current);
          window.clearTimeout(feedbackExitTimerRef.current);
          setFeedbackLeaving(false);
          window.clearTimeout(pinSavedTimerRef.current);
          setPinSaved(false);
          dismissDrawer();
        }
        if (state.visible && !visibleRef.current) {
          // The profile may have been locked while the overlay was hidden.
          refreshCrypto();
        }
        visibleRef.current = state.visible;
        setOverlay(state);
      }),
    ];
    return () => {
      overlayEventSeen = true;
      cryptoRequest++;
      surfaceReadRef.current++;
      for (const unsubscribe of unsubscribers) unsubscribe();
      window.clearTimeout(hideTimerRef.current);
      window.clearTimeout(feedbackTimerRef.current);
      window.clearTimeout(drawerTimerRef.current);
      window.clearTimeout(feedbackExitTimerRef.current);
      window.clearTimeout(pinSavedTimerRef.current);
    };
  }, [desktop, dismissDrawer, loadShared, loadSurface]);

  const showFeedback = useCallback((next: Feedback | null, duration?: number) => {
    window.clearTimeout(feedbackTimerRef.current);
    window.clearTimeout(feedbackExitTimerRef.current);
    setFeedbackLeaving(false);
    setFeedback(next);
    if (next && duration !== undefined) {
      feedbackTimerRef.current = window.setTimeout(() => {
        feedbackTimerRef.current = undefined;
        if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
          setFeedback(null);
          return;
        }
        setFeedbackLeaving(true);
        feedbackExitTimerRef.current = window.setTimeout(() => {
          feedbackExitTimerRef.current = undefined;
          setFeedback(null);
          setFeedbackLeaving(false);
        }, motionDurationMs("fast"));
      }, duration);
    }
  }, []);

  const hide = useCallback(() => {
    if (hidePendingRef.current) return;
    hidePendingRef.current = true;
    void desktop.hideTooltip().catch(() =>
      showFeedback({ tone: "error", message: "Impossibile chiudere la finestra: riprova." }, ERROR_DELAY_MS),
    ).finally(() => { hidePendingRef.current = false; });
  }, [desktop, showFeedback]);

  const closeDrawer = useCallback(() => {
    restoreDrawerFocus.current = true;
    window.clearTimeout(drawerTimerRef.current);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      setDrawer("closed");
      return;
    }
    setDrawer("closing");
    drawerTimerRef.current = window.setTimeout(() => setDrawer("closed"), motionDurationMs("base"));
  }, []);

  useLayoutEffect(() => {
    if (!drawerOpen && restoreDrawerFocus.current) {
      restoreDrawerFocus.current = false;
      if (drawerAvailable) drawerOpenerRef.current?.focus({ preventScroll: true });
    }
  }, [drawerAvailable, drawerOpen]);

  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (drawerOpen) closeDrawer();
      else hide();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hide, closeDrawer, drawerOpen]);

  const showResult = useCallback(
    (result: PasteResult) => {
      const next = describePasteResult(result);
      showFeedback(
        next ?? (visibleRef.current && surface?.tooltipPinned
          ? { tone: "success", message: result.status === "confirmed" ? "Inserito" : "Comando di incolla inviato" }
          : null),
        next?.tone === "error" ? ERROR_DELAY_MS : next ? undefined : SUCCESS_DELAY_MS,
      );
      window.clearTimeout(hideTimerRef.current);
      if (result.status === "copied-only" && result.copied) {
        hideTimerRef.current = window.setTimeout(hide, COPY_ONLY_HIDE_DELAY_MS);
      }
    },
    [hide, showFeedback, surface?.tooltipPinned],
  );

  // Runtime-owned actions: the renderer names the item, the native backend
  // resolves the payload. Every outcome is "handled" because the shell
  // reports its own feedback (and closes the overlay after a copy).
  const historyActions = useMemo<HistoryActions>(
    () => ({
      paste: async (item) => {
        try {
          showResult(await desktop.paste({ itemId: item.id, source: "tooltip" }));
        } catch {
          showFeedback({ tone: "error", message: "Impossibile incollare questa clip. Riprova." }, ERROR_DELAY_MS);
        }
        return "handled";
      },
      copy: async (item) => {
        try {
          const result = await desktop.copyItem({ itemId: item.id, source: "tooltip" });
          if (!result.copied) throw new Error(result.diagnosticCode || "COPY_FAILED");
          if (result.diagnosticCode === PASTE_DIAGNOSTIC.fileUnavailable) {
            showFeedback({ tone: "error", message: "File non più disponibile" }, ERROR_DELAY_MS);
            return "handled";
          }
          hide();
        } catch {
          showFeedback({ tone: "error", message: "Impossibile copiare la clip: riprova." }, ERROR_DELAY_MS);
        }
        return "handled";
      },
      copyMany: async (items, separator) => {
        const itemIds = items.map((item) => item.id);
        if (itemIds.length === 0) return "handled";
        try {
          const result = await desktop.copyItems({ itemIds, source: "tooltip", ...(separator ? { separator } : {}) });
          if (!result.copied) throw new Error(result.diagnosticCode || "COPY_FAILED");
          hide();
        } catch {
          showFeedback({ tone: "error", message: "Impossibile copiare le clip: riprova." }, ERROR_DELAY_MS);
        }
        return "handled";
      },
      pasteMany: async (items, separator) => {
        const itemIds = items.map(item => item.id);
        if (!itemIds.length) return "handled";
        try {
          showResult(await desktop.pasteItems({ itemIds, source: "tooltip", ...(separator ? { separator } : {}) }));
        } catch {
          showFeedback({ tone: "error", message: "Impossibile incollare le clip. Riprova." }, ERROR_DELAY_MS);
        }
        return "handled";
      },
      openLink: async (item) => {
        const result = await desktop.openLink(item.id).catch(() => null);
        if (!result?.success)
          showFeedback({ tone: "error", message: "Impossibile aprire il link. Riprova." }, ERROR_DELAY_MS);
        return "handled";
      },
    }),
    [desktop, hide, showFeedback, showResult],
  );

  const updateShared = useCallback(
    async (patch: Partial<SharedSettings>) => {
      try {
        setShared(await desktop.updateSharedSettings(patch));
      } catch {
        showFeedback({ tone: "error", message: "Impossibile salvare le impostazioni: riprova." }, ERROR_DELAY_MS);
        throw new Error("SETTINGS_SAVE_FAILED");
      }
    },
    [desktop, showFeedback],
  );
  const changeDensity = useCallback(
    (density: HistoryViewDensity) => {
      void updateShared({ tooltipDensity: density }).catch(() => undefined);
    },
    [updateShared],
  );
  const updateSurface = useCallback(
    async (patch: Partial<DesktopSurfaceSettings>) => {
      try {
        const settings = await desktop.updateDesktopSettings(patch);
        surfaceReadRef.current++;
        setSurface(settings);
      } catch {
        showFeedback({ tone: "error", message: "Impossibile salvare le impostazioni: riprova." }, ERROR_DELAY_MS);
        throw new Error("SETTINGS_SAVE_FAILED");
      }
    },
    [desktop, showFeedback],
  );

  const unlock = useCallback(
    async (event: Event) => {
      event.preventDefault();
      if (!passphrase) return;
      let outcome;
      try {
        outcome = await desktop.unlockWithPassphrase(passphrase);
      } catch {
        showFeedback({ tone: "error", message: "Impossibile sbloccare il profilo: riprova." }, ERROR_DELAY_MS);
        return;
      }
      setPassphrase("");
      if (outcome?.success) {
        setUnlockError(null);
        try {
          setCrypto(await desktop.getCryptoStatus());
        } catch {
          showFeedback({ tone: "error", message: "Impossibile leggere lo stato del profilo: riprova." }, ERROR_DELAY_MS);
        }
      } else {
        setUnlockError("Passphrase non valida.");
      }
    },
    [desktop, passphrase, showFeedback],
  );

  const dateDisplay = useMemo<HistoryDateDisplay>(
    () => ({
      format: shared?.dateFormat ?? "relative",
      showAbsoluteInDetail: shared?.showAbsoluteDateInDetail ?? true,
    }),
    [shared?.dateFormat, shared?.showAbsoluteDateInDetail],
  );
  const themeName = resolveTheme(shared?.themeName ?? DEFAULT_THEME).name;
  const css = useMemo(
    () => `${generateTooltipCSS(themeName)}\n${desktopOverlayCss}`,
    [themeName],
  );
  const target = overlay?.target ?? null;
  const targetState = target ? "connected" : overlay?.pasteWarmup ?? "copy-only";
  const targetLabel = target ? target.label
    : targetState === "starting" ? "Avvio incolla diretto…"
    : targetState === "ready-next-open" ? "Incolla diretto pronto" : "Solo copia";
  const targetExplanation = target ? `Incolla in ${target.label}`
    : targetState === "starting" ? "Incolla diretto in avvio: per ora Invio copia la clip negli appunti, poi incolla tu con Ctrl+V."
    : targetState === "ready-next-open" ? "Pronto dalla prossima apertura: questa volta Invio copia negli appunti."
    : "Nessuna destinazione catturata";
  const warmingUp = targetState === "starting" || targetState === "ready-next-open";
  const locked = crypto?.locked === true;
  const pinned = surface?.tooltipPinned === true;
  const togglePinned = async () => {
    const pending = pendingPinRef.current;
    pendingPinRef.current = !(pending ?? pinned);
    if (pending !== null) return;

    window.clearTimeout(pinSavedTimerRef.current);
    setPinSaved(false);
    try {
      let requested: boolean;
      do {
        requested = pendingPinRef.current;
        const settings = await desktop.updateDesktopSettings({ tooltipPinned: requested });
        surfaceReadRef.current++;
        setSurface(settings);
      } while (requested !== pendingPinRef.current);
      setPinSaved(true);
      pinSavedTimerRef.current = window.setTimeout(() => setPinSaved(false), SUCCESS_DELAY_MS);
    } catch {
      showFeedback({ tone: "error", message: "Impossibile salvare il blocco della finestra: riprova." }, ERROR_DELAY_MS);
    } finally {
      pendingPinRef.current = null;
    }
  };

  return (
    <div id="clipboard-manager-tooltip" class="desktop-tooltip" data-theme={themeName}>
      <style>{css}</style>
      <header class="clipboard-tooltip-header desktop-tooltip-header" data-tauri-drag-region="deep"
        inert={drawerOpen} aria-hidden={drawerOpen || undefined}>
        <div class="desktop-tooltip-title">
          <span id="clipboard-manager-tooltip-title">Cronologia appunti</span>
        </div>
        <div class="desktop-tooltip-statuses">
          <span
            class={`desktop-status desktop-status--target${targetState === "copy-only" ? " is-muted" : ""}`}
            data-testid="tooltip-target-status"
            data-state={targetState}
            role={warmingUp ? undefined : "status"}
            aria-live={warmingUp ? undefined : "polite"}
            title={targetExplanation}
          >
            {targetState === "starting"
              ? <IconLoader2 class="desktop-target-spinner" aria-hidden="true" size={14} stroke={1.75} />
              : targetState === "ready-next-open"
                ? <IconCheck aria-hidden="true" size={14} stroke={1.75} />
                : target
                  ? <IconArrowRight aria-hidden="true" size={14} stroke={1.75} />
                  : <IconCopy aria-hidden="true" size={14} stroke={1.75} />}
            <span class="desktop-target-label" aria-hidden="true">{targetLabel}</span>
            <span class="desktop-sr-only">{targetExplanation}</span>
          </span>
          <span
            class={`desktop-status desktop-status--sync is-${sync}`}
            data-testid="tooltip-sync-status"
          >
            {SYNC_LABELS[sync]}
          </span>
          {surface && (
            <span
              class={`desktop-status desktop-status--watcher${surface.watcherPaused ? " is-paused" : ""}`}
              data-testid="tooltip-watcher-status"
            >
              {surface.watcherPaused ? "Cattura in pausa" : "Cattura attiva"}
            </span>
          )}
          {crypto?.mode === "encrypted" && (
            <span
              class={`desktop-status desktop-status--lock${locked ? " is-locked" : ""}`}
              data-testid="tooltip-lock-status"
            >
              {locked ? "Bloccato" : "Sbloccato"}
            </span>
          )}
        </div>
        <div class="header-actions desktop-no-drag" data-tauri-drag-region="false">
          <button
            type="button"
            class={`desktop-icon-button pin-btn${pinned ? " pinned" : ""}`}
            aria-label="Mantieni aperto"
            aria-pressed={pinned}
            data-saved={pinSaved || undefined}
            disabled={!surface}
            title="Mantieni aperto quando perde il focus"
            onClick={togglePinned}
          >
            {pinned
              ? <IconPinFilled aria-hidden="true" size={16} stroke={1.75} />
              : <IconPin aria-hidden="true" size={16} stroke={1.75} />}
          </button>
          <button
            type="button"
            class="desktop-icon-button"
            aria-label="Impostazioni rapide"
            title="Impostazioni rapide"
            ref={drawerOpenerRef}
            aria-haspopup="dialog"
            aria-expanded={drawerOpen}
            disabled={!drawerAvailable}
            onClick={() => {
              if (!drawerAvailable) return;
              window.clearTimeout(drawerTimerRef.current);
              setDrawer("open");
            }}
          >
            <IconSettings aria-hidden="true" size={16} stroke={1.75} />
          </button>
          <button
            type="button"
            class="desktop-icon-button close-btn"
            aria-label="Chiudi"
            title="Chiudi (Esc)"
            onClick={hide}
          >
            <IconX aria-hidden="true" size={16} stroke={1.75} />
          </button>
        </div>
      </header>
      {warmingUp && (
        <div class="desktop-paste-warmup-notice" data-testid="tooltip-paste-warmup-notice"
          data-state={targetState} role="status" aria-live="polite">
          {targetState === "starting"
            ? <IconLoader2 class="desktop-target-spinner" aria-hidden="true" size={14} stroke={1.75} />
            : <IconCheck aria-hidden="true" size={14} stroke={1.75} />}
          <span>{targetState === "starting"
            ? "Incolla diretto in avvio: per ora Invio copia la clip, poi incolli tu con Ctrl+V."
            : "Incolla diretto pronto dalla prossima apertura. Per questa volta Invio copia."}</span>
        </div>
      )}
      {feedback && (
        <div
          class={`desktop-feedback is-${feedback.tone}${feedbackLeaving ? " is-leaving" : ""}`}
          role={feedback.tone === "error" ? "alert" : "status"}
          data-testid="tooltip-feedback"
        >
          {feedback.tone === "success" && (
            <IconCheck
              class="desktop-feedback__check"
              aria-hidden="true"
              size={16}
              stroke={1.75}
            />
          )}
          <span class="desktop-feedback__message">{feedback.message}</span>
        </div>
      )}
      <div class="clipboard-tooltip-body">
        <div class="clipboard-tooltip-content" inert={drawerOpen} aria-hidden={drawerOpen || undefined}>
          {locked ? (
            <form class="desktop-unlock" onSubmit={unlock} aria-label="Sblocca profilo">
              <p>Il profilo cifrato è bloccato. Inserisci la passphrase per vedere la cronologia.</p>
              <input
                type="password"
                aria-label="Passphrase"
                placeholder="Passphrase"
                autoFocus
                value={passphrase}
                onInput={(event) => setPassphrase(event.currentTarget.value)}
              />
              <button type="submit">Sblocca</button>
              <button type="button" data-testid="tooltip-forgot-passphrase" style={{ background: "transparent", color: "var(--cb-primary)", border: "none", padding: 0 }} onClick={() => {
                settingsOpeningRef.current = true;
                void desktop.openSettings().catch(() =>
                  showFeedback({ tone: "error", message: "Impossibile aprire le impostazioni: riprova." }, ERROR_DELAY_MS),
                ).finally(() => { settingsOpeningRef.current = false; });
              }}>Ho dimenticato la passphrase</button>
              {unlockError && <p role="alert">{unlockError}</p>}
            </form>
          ) : crypto && shared && surface ? (
            <HistoryPanel
              key={session}
              inert={drawerOpen}
              client={client}
              actions={historyActions}
              suggestedIds={overlay?.visible && surface.contextualRanking && surface.autoPasteEnabled && !surface.watcherPaused
                ? target?.suggestedIds : undefined}
              density={shared.tooltipDensity}
              multiPasteSeparator={shared.multiPasteSeparator}
              dateDisplay={dateDisplay}
              onDensityChange={changeDensity}
              categoryRules={shared.categoryRules}
              colorCategory={shared.colorCategory}
              linkPreviewsEnabled={shared.linkPreviews}
              onEnableLinkPreviews={async () => {
                await updateShared({ linkPreviews: true });
              }}
              autoFocusSearch
            />
          ) : loadFailed && crypto?.locked === false ? (
            <div class="empty-state" role="alert">
              Il profilo non è disponibile. Riprova o apri le impostazioni complete.
            </div>
          ) : (
            <div class="loading">Caricamento…</div>
          )}
        </div>
        {drawerAvailable && drawer !== "closed" && shared && surface && (
          <QuickSettingsDrawer
            closing={drawer === "closing"}
            shared={shared}
            surface={surface}
            onUpdateShared={updateShared}
            onUpdateSurface={updateSurface}
            onOpenSettings={() => {
              if (settingsOpeningRef.current) return;
              settingsOpeningRef.current = true;
              void desktop.openSettings().catch(() =>
                showFeedback({ tone: "error", message: "Impossibile aprire le impostazioni: riprova." }, ERROR_DELAY_MS),
              ).finally(() => { settingsOpeningRef.current = false; });
            }}
            onClose={closeDrawer}
          />
        )}
      </div>
    </div>
  );
}
