import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Button, Toggle } from "../../src-bex/ui/controls";
import { navigate } from "../router";
import DesktopBrowserPairing from "../components/DesktopBrowserPairing";
import SetupProgress from "../components/SetupProgress";
import ShortcutKeycaps from "../components/ShortcutKeycaps";
import { useDesktopTheme } from "../composables/useDesktopTheme";
import type { DesktopOnboardingState } from "../types/desktop-bridge";
import "../components/setup-flow.css";
import "./DesktopOnboardingPage.css";

const STEPS = ["login", "pairing", "shortcuts", "paste", "watcher"] as const;
const SHORTCUT_FIELDS = [
  { key: "toggleTooltip", label: "Apri/chiudi Tooltip" },
  { key: "toggleArmory", label: "Apri/chiudi Quick Armory" },
  { key: "pauseWatcher", label: "Pausa/riprendi cattura" },
] as const;

/** Phase B runs in Settings, and can be replayed from Settings after first run. */
export default function DesktopOnboardingPage() {
  const [state, setState] = useState<DesktopOnboardingState | null>(null);
  const [index, setIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [launchAtLogin, setLaunchAtLogin] = useState(true);
  const [paired, setPaired] = useState(false);
  const [postponed, setPostponed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  useDesktopTheme();

  const current = STEPS[index];
  // Pairing is a gate: paired, or explicitly postponed.
  const canContinue = current !== "pairing" || paired || postponed;

  function showNotice(message: string): void {
    setError(null);
    setNotice(message);
  }

  function showError(message: string): void {
    setNotice(null);
    setError(message);
  }

  async function next(): Promise<void> {
    if (!state || !canContinue || savingRef.current) return;
    setError(null);
    if (current !== "login") {
      setIndex(index + 1);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await window.clipboardDesktop.updateDesktopSettings({ launchAtLogin });
      setIndex(index + 1);
    } catch {
      showError("Impossibile salvare l'avvio automatico.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function finish(): Promise<void> {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await window.clipboardDesktop.completeOnboarding(paired ? "paired" : "postponed");
      navigate("/desktop-settings", { replace: true });
    } catch {
      showError("Impossibile completare la configurazione.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  useEffect(() => {
    let active = true;
    void window.clipboardDesktop.getOnboardingState().then(
      (loaded) => {
        if (!active) return;
        setState(loaded);
        // First run defaults to enabled; a replay shows the current choice.
        setLaunchAtLogin(loaded.active ? true : loaded.launchAtLogin);
        setPaired(loaded.browserPairing === "paired");
      },
      () => {
        if (active) showError("Impossibile caricare la configurazione iniziale.");
      },
    );
    return () => { active = false; };
  }, []);

  return (
    <div className="onboarding-surface">
      <main className="desktop-onboarding setup-flow">
        <header>
          <div className="eyebrow-row">
            <span className="eyebrow">BENVENUTO IN CLIPBOARD MANAGER</span>
            <span className="step-caption">Passo {index + 1} di {STEPS.length}</span>
          </div>
          <h1>Configurazione iniziale</h1>
          <p className="subtitle">Cinque piccoli passi per rendere tuoi gli appunti.</p>
          <SetupProgress
            current={index + 1}
            total={STEPS.length}
            label="Configurazione iniziale"
            testId="onboarding-stepper"
          />
        </header>
        {error && <p className="onboarding-error" role="alert">{error}</p>}
        {notice && <p className="onboarding-notice" role="status">{notice}</p>}
        {!state && <p>Caricamento…</p>}
        <div key={current} className="step-content">
          {state && current === "login" ? (
            <section className="setup-card" data-testid="onboarding-login">
              <h2>Avvio con Windows</h2>
              <p>
                ClipBoard Manager vive nell'area di notifica: per catturare gli
                appunti deve essere in esecuzione. Con l'avvio automatico parte
                all'accesso a Windows, senza finestre.
              </p>
              <Toggle
                checked={launchAtLogin}
                disabled={saving}
                onChange={setLaunchAtLogin}
                label="Avvia all'accesso a Windows"
                data-testid="onboarding-launch-at-login"
              />
            </section>
          ) : current === "pairing" ? (
            <section className="setup-card" data-testid="onboarding-pairing">
              <h2>Collega il browser</h2>
              <p>
                Associa l'estensione del browser per condividere cronologia, Quick
                Slot e impostazioni. Nel browser apri l'estensione, scegli "App
                desktop" e inserisci il codice.
              </p>
              <DesktopBrowserPairing
                revocable={false}
                onChange={(pairing) => setPaired(pairing.paired.length > 0)}
                onNotice={showNotice}
                onError={showError}
              />
              {paired ? (
                <p data-testid="onboarding-paired">Browser associato.</p>
              ) : postponed ? (
                <p data-testid="onboarding-postponed">
                  Associazione rimandata: la configurazione resterà incompleta
                  finché non associ un browser dalle Impostazioni.
                </p>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  className="pairing-postpone"
                  data-testid="onboarding-postpone"
                  onClick={() => setPostponed(true)}
                >
                  Rimanda
                </Button>
              )}
            </section>
          ) : state && current === "shortcuts" ? (
            <section className="setup-card" data-testid="onboarding-shortcuts">
              <h2>Scorciatoie da tastiera</h2>
              <ul>
                {SHORTCUT_FIELDS.map((field) => (
                  <li key={field.key}>
                    {field.label}:
                    <ShortcutKeycaps accelerator={state.shortcuts[field.key]} />
                    {state.shortcutConflicts.includes(field.key) && (
                      <span className="onboarding-error" data-testid="onboarding-shortcut-conflict">
                        non disponibile (usata da un'altra applicazione)
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              {state.shortcutConflicts.length > 0 ? (
                <p>
                  Puoi scegliere un'altra combinazione nelle Impostazioni, sezione
                  Scorciatoie.
                </p>
              ) : (
                <p data-testid="onboarding-shortcuts-ok">Tutte le scorciatoie sono attive.</p>
              )}
            </section>
          ) : state && current === "paste" ? (
            <section className="setup-card" data-testid="onboarding-paste">
              <h2>Incolla diretto</h2>
              {state.directPaste ? (
                <p data-testid="onboarding-paste-direct">
                  Incolla diretto disponibile: scegliendo una clip dal Tooltip o
                  dalla Quick Armory viene incollata nella finestra in cui stavi
                  scrivendo.
                </p>
              ) : (
                <p data-testid="onboarding-paste-copy-only">
                  Incolla diretto non disponibile su questo sistema: la clip scelta
                  viene copiata negli appunti e la incolli tu con Ctrl+V.
                </p>
              )}
            </section>
          ) : state && current === "watcher" ? (
            <section className="setup-card" data-testid="onboarding-watcher">
              <h2>Mettere in pausa la cattura</h2>
              <p>
                Tutto ciò che copi entra nella cronologia. Prima di copiare
                password o dati sensibili metti in pausa la cattura con{" "}
                <ShortcutKeycaps accelerator={state.shortcuts.pauseWatcher} /> o
                dal menu dell'area di notifica; la pausa resta attiva anche dopo
                un riavvio finché non la togli.
              </p>
            </section>
          ) : null}
        </div>
        <footer className="setup-actions">
          {index < STEPS.length - 1 ? (
            <Button
              type="button"
              variant="primary"
              className="setup-primary"
              disabled={!state || !canContinue}
              loading={saving}
              data-testid="onboarding-next"
              onClick={() => void next()}
            >
              Avanti
            </Button>
          ) : (
            <Button
              type="button"
              variant="primary"
              className="setup-primary"
              data-testid="onboarding-finish"
              loading={saving}
              onClick={() => void finish()}
            >
              Fine
            </Button>
          )}
          {index > 0 && (
            <Button
              type="button"
              variant="ghost"
              className="setup-secondary"
              disabled={saving}
              onClick={() => { if (!savingRef.current) setIndex(index - 1); }}
            >
              Indietro
            </Button>
          )}
        </footer>
      </main>
    </div>
  );
}
