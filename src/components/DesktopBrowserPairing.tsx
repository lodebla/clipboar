import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Button } from "../../src-bex/ui/controls";
import { confirmAction } from "../desktop-bridge/confirm";
import type { DesktopPairingState } from "../shared/pairing-contracts";
import "./DesktopBrowserPairing.css";

interface DesktopBrowserPairingProps {
  revocable?: boolean;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
  onChange?: (state: DesktopPairingState) => void;
}

/** Browser pairing on desktop: code, fingerprint check, approval, and revocation. */
export default function DesktopBrowserPairing({
  revocable = true,
  onNotice,
  onError,
  onChange,
}: DesktopBrowserPairingProps) {
  const [pairing, setPairing] = useState<DesktopPairingState | null>(null);
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const callbacks = useRef({ onNotice, onError, onChange });
  callbacks.current = { onNotice, onError, onChange };

  function show(state: DesktopPairingState): void {
    if (!mounted.current) return;
    setPairing(state);
    callbacks.current.onChange?.(state);
  }

  async function load(): Promise<boolean> {
    if (!mounted.current) return false;
    try {
      show(await window.clipboardDesktop.getPairingState());
      return true;
    } catch {
      if (mounted.current)
        callbacks.current.onError?.("Impossibile caricare i browser associati.");
      return false;
    }
  }

  async function act(
    action: () => Promise<DesktopPairingState | void>,
    done?: string,
  ): Promise<void> {
    if (busyRef.current || !mounted.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const state = await action();
      if (state) show(state);
      else if (!(await load())) return;
      if (done && mounted.current) callbacks.current.onNotice?.(done);
    } catch (error) {
      if (mounted.current)
        callbacks.current.onError?.(
          error instanceof Error
            ? error.message
            : "Operazione non riuscita. Riprova.",
        );
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function revoke(pairingId: string, label: string): Promise<void> {
    if (!(await confirmAction(`Revocare l'associazione di ${label}?`))) return;
    return act(
      () => window.clipboardDesktop.revokePairing(pairingId),
      "Browser revocato.",
    );
  }

  useEffect(() => {
    mounted.current = true;
    void load();
    const clock = setInterval(() => setNow(Date.now()), 1000);
    const unsubscribe = window.clipboardDesktop.onPairingChanged(() => {
      void load();
    });
    return () => {
      mounted.current = false;
      clearInterval(clock);
      unsubscribe();
    };
  }, []);

  return (
    <div class="desktop-browser-pairing">
      {pairing && (
        <>
          {!pairing.available ? (
            <p>
              Per associare un browser è necessario l'archivio chiavi di Windows.
            </p>
          ) : (
            <>
              <p>
                Impronta di questo computer:{" "}
                <strong
                  class="pairing-fingerprint"
                  data-testid="desktop-fingerprint"
                >
                  {pairing.desktopFingerprint}
                </strong>
              </p>
              {pairing.code && pairing.code.expiresAt > now ? (
                <>
                  <p>Inserisci questo codice nel browser:</p>
                  <strong class="pairing-code" data-testid="pairing-code">
                    {pairing.code.code}
                  </strong>
                  <p>
                    Scade tra {Math.ceil((pairing.code.expiresAt - now) / 60000)} min.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void act(
                      () => window.clipboardDesktop.cancelPairing(),
                      "Associazione annullata.",
                    )}
                  >
                    Annulla
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  disabled={busy}
                  onClick={() => void act(
                    async () => {
                      await window.clipboardDesktop.startPairing();
                    },
                    "Codice di associazione creato.",
                  )}
                >
                  Associa un browser
                </Button>
              )}

              {pairing.pending.length > 0 && (
                <>
                  <h3 class="pairing-heading">In attesa di approvazione</h3>
                  <p>
                    Approva solo se nel browser è mostrata la stessa impronta digitale.
                  </p>
                  <div class="pairing-list">
                    {pairing.pending.map((browser) => (
                      <div class="pairing-entry" key={browser.pairingId}>
                        <strong>{browser.label}</strong>
                        <span data-testid="pairing-pending-fingerprint">
                          — {browser.fingerprint}
                        </span>
                        <div class="pairing-actions">
                          <Button
                            type="button"
                            variant="outline"
                            aria-label={`Approva ${browser.label}`}
                            onClick={() => void act(
                              () => window.clipboardDesktop.approvePairing(browser.pairingId),
                              "Browser approvato.",
                            )}
                          >
                            Approva
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            aria-label={`Rifiuta ${browser.label}`}
                            onClick={() => void act(
                              () => window.clipboardDesktop.rejectPairing(browser.pairingId),
                              "Richiesta rifiutata.",
                            )}
                          >
                            Rifiuta
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {pairing.paired.length > 0 && (
                <>
                  <h3 class="pairing-heading">Browser associati</h3>
                  <div class="pairing-list">
                    {pairing.paired.map((browser) => (
                      <div class="pairing-entry" key={browser.pairingId}>
                        <strong>{browser.label}</strong>
                        <span> — {browser.fingerprint}</span>
                        <p>
                          Associato il{" "}
                          {new Date(browser.pairedAt).toLocaleDateString("it-IT")}
                        </p>
                        {revocable && (
                          <Button
                            type="button"
                            variant="danger"
                            aria-label={`Revoca ${browser.label}`}
                            onClick={() =>
                              void revoke(browser.pairingId, browser.label)
                            }
                          >
                            Revoca
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
