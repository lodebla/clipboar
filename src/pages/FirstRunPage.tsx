import { h, type JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Button } from "../../src-bex/ui/controls";
import PassphraseFields from "../components/PassphraseFields";
import RecoveryKeyActions from "../components/RecoveryKeyActions";
import SetupProgress from "../components/SetupProgress";
import {
  passphraseIssue,
  PASSPHRASE_ISSUE_MESSAGES,
} from "../shared/passphrase-policy";
import { useDesktopTheme } from "../composables/useDesktopTheme";
import "../components/setup-flow.css";
import "./FirstRunPage.css";

type Mode = "encrypted" | "plain" | null;
const MODE_OPTIONS = [
  {
    value: "encrypted" as const,
    label: "Profilo cifrato (consigliato)",
    description: "Proteggi i tuoi appunti con una passphrase.",
  },
  {
    value: "plain" as const,
    label: "Profilo non cifrato",
    description: "Inizia subito. Puoi attivare la cifratura in seguito.",
  },
];
const CREATE_MESSAGES: Record<string, string> = {
  RECOVERY_KEY_MISMATCH:
    "La chiave riscritta non corrisponde: controllala e riprova.",
  RECOVERY_MISMATCH:
    "La chiave riscritta non corrisponde: controllala e riprova.",
  PROFILE_EXISTS: "Esiste già un profilo su questo computer.",
  PROFILE_SETUP_BUSY: "Operazione già in corso.",
  BUSY: "Operazione già in corso.",
};

export default function FirstRunPage() {
  const [mode, setMode] = useState<Mode>(null);
  const [step, setStep] = useState<"choice" | "recovery">("choice");
  const [passphrase, setPassphrase] = useState("");
  const [passphraseRepeat, setPassphraseRepeat] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [recoveryConfirmation, setRecoveryConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [attempted, setAttempted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useDesktopTheme();

  useLayoutEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  const choiceReady =
    mode === "plain" ||
    (mode === "encrypted" &&
      !passphraseIssue(passphrase) &&
      passphrase === passphraseRepeat);

  function moveChoice(
    event: JSX.TargetedKeyboardEvent<HTMLButtonElement>,
    selected: Exclude<Mode, null>,
  ): void {
    if (
      !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(
        event.key,
      ) ||
      busyRef.current
    ) return;
    event.preventDefault();
    const nextMode =
      event.key === "Home"
        ? "encrypted"
        : event.key === "End"
          ? "plain"
          : selected === "encrypted"
            ? "plain"
            : "encrypted";
    setMode(nextMode);
    event.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-mode="${nextMode}"]`)
      ?.focus();
  }

  async function continueFromChoice(): Promise<void> {
    setAttempted(true);
    if (!choiceReady || busyRef.current) return;
    if (mode === "plain") {
      await create();
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      setRecoveryKey(await window.clipboardDesktop.generateRecoveryKey());
      setStep("recovery");
    } catch {
      setError("Impossibile generare la chiave di recupero. Riprova.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function create(): Promise<void> {
    if (busyRef.current || !choiceReady) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const outcome = await window.clipboardDesktop.createProfile(
        mode === "encrypted"
          ? { mode: "encrypted", passphrase, recoveryConfirmation }
          : { mode: "plain" },
      );
      if (!outcome.success) {
        const issue = passphraseIssue(passphrase);
        setError(
          outcome.error === "PASSPHRASE_INVALID" && issue
            ? PASSPHRASE_ISSUE_MESSAGES[issue]
            : (CREATE_MESSAGES[outcome.error ?? ""] ??
              "Operazione non riuscita. Riprova."),
        );
      }
    } catch {
      setError("Operazione non riuscita. Riprova.");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return (
    <main className="first-run setup-flow">
      <header>
        <h1 ref={headingRef} tabIndex={-1}>
          {step === "choice"
            ? "I tuoi appunti, al sicuro."
            : "La tua chiave di recupero."}
        </h1>
        <p className="subtitle">
          {step === "choice"
            ? "Scegli come proteggere la cronologia su questo computer."
            : "Conservala in un posto sicuro. Ti servirà se dimentichi la passphrase."}
        </p>
        <SetupProgress
          current={step === "choice" ? 1 : 2}
          total={2}
          label="Creazione del profilo"
          testId="first-run-step"
        />
      </header>
      {step === "choice" ? (
        <section key="choice" className="step-content">
          <div
            className="choices"
            role="radiogroup"
            aria-label="Protezione del profilo"
            data-testid="first-run-mode"
          >
            {MODE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                role="radio"
                data-mode={option.value}
                aria-checked={mode === option.value}
                aria-label={option.label}
                tabIndex={(mode ?? "encrypted") === option.value ? 0 : -1}
                className={mode === option.value ? "selected" : undefined}
                disabled={busy}
                onClick={() => setMode(option.value)}
                onKeyDown={(event) => moveChoice(event, option.value)}
              >
                <span className="choice-title">{option.label}</span>
                <span>{option.description}</span>
              </button>
            ))}
          </div>
          {mode === "encrypted" ? (
            <div className="secret-card setup-card">
              <PassphraseFields
                modelValue={passphrase}
                repeat={passphraseRepeat}
                onChange={setPassphrase}
                onRepeatChange={setPassphraseRepeat}
                prefix="first-run"
                repeatTestId="first-run-passphrase-repeat"
                busy={busy}
                attempted={attempted}
              />
              {(!passphrase || (!passphraseIssue(passphrase) && !passphraseRepeat)) && (
                <p className="help">
                  Usa almeno 8 caratteri, non solo spazi, e ripeti la stessa
                  passphrase per continuare.
                </p>
              )}
              <p className="help">
                La cronologia viene cifrata sul disco e durante la sincronizzazione.
                Nemmeno il componente di collegamento al browser può leggerla.
              </p>
            </div>
          ) : mode === "plain" ? (
            <p className="help">
              La cronologia resta in chiaro nel tuo profilo utente di Windows.
              Potrai attivare la cifratura in seguito da Impostazioni &gt;
              Sicurezza.
            </p>
          ) : null}
        </section>
      ) : (
        <section key="recovery" className="step-content recovery-card setup-card">
          <p>
            Questa chiave è l'unico modo per recuperare la cronologia se
            dimentichi la passphrase. Non verrà mostrata di nuovo.
          </p>
          <pre data-testid="first-run-recovery-key">{recoveryKey}</pre>
          <RecoveryKeyActions recoveryKey={recoveryKey} prefix="first-run" busy={busy} />
          <label htmlFor="recovery-confirm">
            Riscrivi la chiave di recupero per confermare
          </label>
          <input
            id="recovery-confirm"
            value={recoveryConfirmation}
            onInput={(event) => setRecoveryConfirmation(event.currentTarget.value)}
            data-testid="first-run-recovery-confirm"
            autoComplete="off"
            maxLength={256}
            disabled={busy}
          />
        </section>
      )}
      {error && (
        <p className="error" role="alert" data-testid="first-run-error">
          {error}
        </p>
      )}
      <footer className="setup-actions">
        {step === "choice" ? (
          <Button
            type="button"
            variant="primary"
            className="setup-primary"
            disabled={!choiceReady || busy}
            data-testid="first-run-continue"
            onClick={() => void continueFromChoice()}
          >
            {busy ? "Preparazione…" : "Continua"}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="primary"
              className="setup-primary"
              disabled={!recoveryConfirmation.trim() || busy}
              data-testid="first-run-create"
              onClick={() => void create()}
            >
              {busy ? "Creazione del profilo…" : "Crea il profilo cifrato"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="setup-secondary"
              disabled={busy}
              onClick={() => {
                setError(null);
                setRecoveryKey("");
                setRecoveryConfirmation("");
                setStep("choice");
              }}
            >
              Indietro
            </Button>
          </>
        )}
        {!mode && <p className="help">Scegli un profilo per continuare.</p>}
        {busy && <p role="status">Operazione in corso…</p>}
      </footer>
    </main>
  );
}
