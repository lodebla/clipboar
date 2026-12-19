import { h } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Button } from "../../src-bex/ui/controls";
import type { CryptoStatusSnapshot } from "../types/desktop-bridge";
import {
  passphraseIssue,
  PASSPHRASE_ISSUE_MESSAGES,
} from "../shared/passphrase-policy";
import PassphraseFields from "./PassphraseFields";
import RecoveryKeyActions from "./RecoveryKeyActions";
import SetupProgress from "./SetupProgress";
import "./DesktopSecurity.css";

export interface DesktopSecurityProps {
  status: CryptoStatusSnapshot | null;
  failed: boolean;
  onChanged?: () => void;
}

const MESSAGES: Record<string, string> = {
  WRONG_PASSPHRASE: "Passphrase non corretta.",
  WRONG_RECOVERY_KEY: "Chiave di recupero non corretta.",
  RECOVERY_MISMATCH:
    "La chiave riscritta non corrisponde: controllala e riprova.",
  BUSY: "Operazione già in corso.",
  FAILED: "Operazione non riuscita. Riprova.",
  ALREADY_ENCRYPTED: "Il profilo è già cifrato.",
  NO_PENDING_RECOVERY_KEY: "Genera una nuova chiave di recupero e riprova.",
  UNSUPPORTED_CRYPTO_MODE: "Operazione non disponibile per questo profilo.",
};

export default function DesktopSecurity({
  status,
  failed,
  onChanged,
}: DesktopSecurityProps) {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [attempted, setAttempted] = useState(false);
  const [flow, setFlow] = useState<"enable" | "forgot" | null>(null);
  const [enableStep, setEnableStep] = useState<"passphrase" | "recovery">("passphrase");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [repeat, setRepeat] = useState("");
  const [recovery, setRecovery] = useState("");
  const [preparedKey, setPreparedKey] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [formSession, setFormSession] = useState(0);
  const validNext = !passphraseIssue(next) && next === repeat;
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returnToStart = useRef(false);

  useLayoutEffect(() => {
    if (flow) heading.current?.focus();
    else if (returnToStart.current) section.current?.querySelector<HTMLButtonElement>(".security-start")?.focus();
    returnToStart.current = false;
  }, [flow, enableStep]);

  function dismiss(): void {
    returnToStart.current = true;
    cancel();
  }

  function cancel(): void {
    setFlow(null);
    setEnableStep("passphrase");
    setNext("");
    setRepeat("");
    setRecovery("");
    setConfirmation("");
    setPreparedKey("");
    setCurrent("");
    setError("");
    setAttempted(false);
  }

  function startForgot(): void {
    if (busyRef.current) return;
    cancel();
    setSuccess("");
    setFlow("forgot");
  }

  function startEnable(): void {
    if (busyRef.current) return;
    cancel();
    setSuccess("");
    setFlow("enable");
  }

  async function prepare(): Promise<void> {
    setAttempted(true);
    if (!validNext || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      setPreparedKey(await window.clipboardDesktop.prepareEncryption());
      setEnableStep("recovery");
    } catch {
      setError(MESSAGES.FAILED!);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function act(
    action: () => Promise<{ success: boolean; error?: string }>,
    message: string,
  ): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setSuccess("");
    try {
      const outcome = await action();
      if (!outcome.success) {
        const issue = passphraseIssue(next);
        setError(
          outcome.error === "PASSPHRASE_INVALID" && issue
            ? PASSPHRASE_ISSUE_MESSAGES[issue]
            : (MESSAGES[outcome.error ?? "FAILED"] ?? MESSAGES.FAILED!),
        );
        return;
      }
      cancel();
      setFormSession(session => session + 1);
      setSuccess(message);
      onChanged?.();
    } catch {
      setError(MESSAGES.FAILED!);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  async function enable(): Promise<void> {
    setAttempted(true);
    if (!validNext || !confirmation.trim() || !preparedKey) return;
    await act(
      () => window.clipboardDesktop.enableEncryption(next, confirmation),
      "Cifratura attivata. La cronologia è protetta. Associa di nuovo i browser dalla sezione Browser associati.",
    );
  }

  async function reset(): Promise<void> {
    setAttempted(true);
    if (!validNext || !recovery.trim()) return;
    await act(
      () => window.clipboardDesktop.resetPassphrase(recovery, next),
      "Passphrase reimpostata. Il profilo è sbloccato.",
    );
  }

  async function rotate(): Promise<void> {
    setAttempted(true);
    if (!validNext || !current) return;
    await act(
      () => window.clipboardDesktop.rotatePassphrase(current, next),
      "Passphrase aggiornata.",
    );
  }

  async function unlock(withRecovery: boolean): Promise<void> {
    await act(
      () => withRecovery
        ? window.clipboardDesktop.unlockWithRecoveryKey(recovery)
        : window.clipboardDesktop.unlockWithPassphrase(current),
      "Profilo sbloccato.",
    );
  }

  async function lock(): Promise<void> {
    await act(async () => {
      await window.clipboardDesktop.lock();
      return { success: true };
    }, "Profilo bloccato.");
  }

  return (
    <section ref={section} className="security" aria-labelledby="settings-security">
      <h2 id="settings-security">Sicurezza</h2>
      <p data-testid="crypto-status">
        {status
          ? status.mode === "encrypted"
            ? `Profilo cifrato (${status.locked ? "bloccato" : "sbloccato"}, chiave v${status.keyVersion})`
            : "Profilo non cifrato. Puoi attivare la cifratura senza perdere la cronologia."
          : failed
            ? "Stato del profilo non disponibile."
            : "Caricamento dello stato del profilo…"}
      </p>
      {success && (
        <p role="status" data-testid="crypto-action-success" className="success">
          {success}
        </p>
      )}
      {status?.mode === "plain" && (
        flow !== "enable" ? (
          <Button
            type="button"
            variant="primary"
            data-testid="crypto-enable-start"
            className="primary security-start"
            disabled={busy}
            onClick={startEnable}
          >
            Attiva cifratura
          </Button>
        ) : (
          <form key="enable" onSubmit={(event) => {
            event.preventDefault();
            void (enableStep === "passphrase" ? prepare() : enable());
          }}>
            <h3 ref={heading} tabIndex={-1}>
              {enableStep === "passphrase"
                ? "Proteggi la tua cronologia"
                : "Conserva la chiave di recupero"}
            </h3>
            <SetupProgress
              current={enableStep === "passphrase" ? 1 : 2}
              total={2}
              label="Attiva cifratura"
              testId="crypto-enable-step"
            />
            {enableStep === "passphrase" ? (
              <>
                <PassphraseFields
                  modelValue={next}
                  repeat={repeat}
                  onChange={setNext}
                  onRepeatChange={setRepeat}
                  prefix="crypto-enable"
                  busy={busy}
                  attempted={attempted}
                />
                <Button
                  type="submit"
                  variant="primary"
                  className="primary"
                  data-testid="crypto-enable-continue"
                  disabled={busy || !validNext}
                >
                  {busy ? "Preparazione…" : "Continua"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="text-action"
                  disabled={busy}
                  onClick={dismiss}
                >
                  Annulla
                </Button>
              </>
            ) : (
              <>
                <p>Salva la chiave prima di continuare. Non verrà mostrata di nuovo.</p>
                <pre data-testid="crypto-enable-recovery-key">{preparedKey}</pre>
                <RecoveryKeyActions recoveryKey={preparedKey} prefix="crypto-enable" busy={busy} />
                <label htmlFor="enable-confirmation">
                  Riscrivi la chiave di recupero per confermare
                </label>
                <input
                  id="enable-confirmation"
                  value={confirmation}
                  onInput={(event) => setConfirmation(event.currentTarget.value)}
                  data-testid="crypto-enable-confirmation"
                  maxLength={256}
                  disabled={busy}
                  autoComplete="off"
                />
                <p>
                  I browser associati verranno scollegati: dopo l'attivazione dovrai
                  associarli di nuovo.
                </p>
                <Button
                  type="submit"
                  variant="primary"
                  data-testid="crypto-enable-submit"
                  className="primary"
                  disabled={busy || !validNext || !confirmation.trim() || !preparedKey}
                >
                  {busy ? "Cifratura in corso…" : "Attiva cifratura"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="text-action"
                  data-testid="crypto-enable-back"
                  disabled={busy}
                  onClick={() => {
                    setPreparedKey("");
                    setConfirmation("");
                    setError("");
                    setEnableStep("passphrase");
                  }}
                >
                  Indietro
                </Button>
              </>
            )}
            {error && (
              <p role="alert" data-testid="crypto-enable-error" className="error">
                {error}
              </p>
            )}
          </form>
        )
      )}
      {status?.mode === "encrypted" && (
        <>
          {!status.locked ? (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void lock()}>
              Blocca ora
            </Button>
          ) : (
            <form key="unlock" onSubmit={(event) => {
              event.preventDefault();
              void unlock(false);
            }}>
              <label htmlFor="unlock-passphrase">Passphrase</label>
              <input
                id="unlock-passphrase"
                value={current}
                onInput={(event) => setCurrent(event.currentTarget.value)}
                type="password"
                autoComplete="current-password"
                disabled={busy}
              />
              <Button type="submit" variant="primary" className="primary" disabled={busy || !current}>
                Sblocca
              </Button>
              <label htmlFor="unlock-recovery">Chiave di recupero</label>
              <input
                id="unlock-recovery"
                value={recovery}
                onInput={(event) => setRecovery(event.currentTarget.value)}
                autoComplete="off"
                maxLength={256}
                disabled={busy}
              />
              <Button
                type="button"
                variant="outline"
                disabled={busy || !recovery}
                onClick={() => void unlock(true)}
              >
                Sblocca con chiave di recupero
              </Button>
            </form>
          )}
          <Button
            type="button"
            variant="outline"
            className="security-start"
            data-testid="crypto-forgot-start"
            disabled={busy}
            onClick={startForgot}
          >
            Ho dimenticato la passphrase
          </Button>
          {flow === "forgot" ? (
            <form key="forgot" onSubmit={(event) => {
              event.preventDefault();
              void reset();
            }}>
              <h3 ref={heading} tabIndex={-1}>Imposta una nuova passphrase</h3>
              <p>
                La chiave di recupero ti permette di ritrovare l'accesso alla
                cronologia.
              </p>
              <label htmlFor="forgot-recovery">Chiave di recupero</label>
              <input
                id="forgot-recovery"
                value={recovery}
                onInput={(event) => setRecovery(event.currentTarget.value)}
                data-testid="crypto-forgot-recovery"
                autoComplete="off"
                maxLength={256}
                disabled={busy}
              />
              <PassphraseFields
                modelValue={next}
                repeat={repeat}
                onChange={setNext}
                onRepeatChange={setRepeat}
                prefix="crypto-forgot"
                busy={busy}
                attempted={attempted}
              />
              {error && (
                <p className="error" role="alert" data-testid="crypto-forgot-error">
                  {error}
                </p>
              )}
              <Button
                type="submit"
                variant="primary"
                className="primary"
                data-testid="crypto-forgot-submit"
                disabled={busy || !validNext || !recovery.trim()}
              >
                {busy ? "Aggiornamento…" : "Reimposta passphrase"}
              </Button>
              <Button type="button" variant="outline" disabled={busy} onClick={dismiss}>
                Annulla
              </Button>
            </form>
          ) : !status.locked ? (
            <form key="rotate" onSubmit={(event) => {
              event.preventDefault();
              void rotate();
            }}>
              <h3>Cambia passphrase</h3>
              <label htmlFor="rotation-current">Passphrase attuale</label>
              <input
                id="rotation-current"
                value={current}
                onInput={(event) => setCurrent(event.currentTarget.value)}
                type="password"
                autoComplete="current-password"
                disabled={busy}
              />
              <PassphraseFields
                key={formSession}
                modelValue={next}
                repeat={repeat}
                onChange={setNext}
                onRepeatChange={setRepeat}
                prefix="crypto-rotate"
                label="Nuova passphrase"
                busy={busy}
                attempted={attempted}
              />
              <Button type="submit" variant="outline" disabled={busy || !current || !validNext}>
                Cambia passphrase
              </Button>
            </form>
          ) : null}
          {error && flow !== "forgot" && <p className="error" role="alert">{error}</p>}
        </>
      )}
    </section>
  );
}
