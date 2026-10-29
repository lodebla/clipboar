import { h } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Button, Dialog } from "../../src-bex/ui/controls";
import { CLIPBOARD_MESSAGES } from "../shared/clipboard-messages";
import type { BrowserPairingState } from "../shared/pairing-contracts";
import "./DesktopPairingCard.css";

type PairingResponse = { success: boolean; state?: BrowserPairingState; error?: string };

function send(type: string, data?: { code: string }): Promise<PairingResponse> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(data ? { type, data } : { type }, (response: PairingResponse | undefined) => {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: "NOT_CONNECTED" });
          return;
        }
        resolve(response ?? { success: false });
      });
    } catch {
      resolve({ success: false, error: "NOT_CONNECTED" });
    }
  });
}

export default function DesktopPairingCard() {
  const [runtimeAvailable] = useState(() => typeof chrome !== "undefined" && typeof chrome.runtime?.sendMessage === "function");
  const [pairingState, setPairingState] = useState<BrowserPairingState | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const lifecycle = useRef({ mounted: false, fetching: false, busy: false, revision: 0 });
  const currentState = useRef<BrowserPairingState | null>(null);

  function updatePairing(state: BrowserPairingState) {
    currentState.current = state;
    setPairingState(state);
  }

  async function refresh() {
    const state = lifecycle.current;
    if (!state.mounted || state.fetching || state.busy) return;
    state.fetching = true;
    const revision = state.revision;
    try {
      const response = await send(CLIPBOARD_MESSAGES.nativePairingState);
      if (!state.mounted || state.busy || revision !== state.revision) return;
      if (response.state) updatePairing(response.state);
      setRequestError(response.success ? null : response.error || "UNKNOWN");
      if (!response.success && !response.state && !currentState.current) {
        updatePairing({ status: "error", browserFingerprint: null, session: "none" });
      }
    } finally {
      state.fetching = false;
    }
  }

  async function act(type: string, data?: { code: string }): Promise<boolean> {
    const state = lifecycle.current;
    if (!state.mounted || state.busy) return false;
    state.revision += 1;
    state.busy = true;
    setBusy(true);
    try {
      const response = await send(type, data);
      if (!state.mounted) return false;
      if (response.state) updatePairing(response.state);
      setRequestError(response.success ? null : response.error || "UNKNOWN");
      if (response.success && type === CLIPBOARD_MESSAGES.nativePair) setCode("");
      return response.success;
    } finally {
      state.busy = false;
      if (state.mounted) setBusy(false);
    }
  }

  async function unpair() {
    if (await act(CLIPBOARD_MESSAGES.nativeUnpair)) setConfirmUnpair(false);
  }

  useLayoutEffect(() => {
    if (!runtimeAvailable) return;
    lifecycle.current.mounted = true;
    void refresh();
    return () => {
      lifecycle.current.mounted = false;
      lifecycle.current.revision += 1;
    };
  }, [runtimeAvailable]);

  useLayoutEffect(() => {
    const status = pairingState?.status;
    if (!runtimeAvailable || (status !== "awaiting-desktop" && status !== "awaiting-confirmation")) return;
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [runtimeAvailable, pairingState?.status]);

  if (!runtimeAvailable) return null;

  const canEnterCode = pairingState && ["unpaired", "rejected", "error"].includes(pairingState.status);
  const validCode = /^[0-9A-Z]{8}$/.test(code);
  const error = requestError || pairingState?.error;
  let errorMessage = "";
  if (error || pairingState?.status === "rejected" || pairingState?.status === "error") {
    switch (error) {
      case "CODE_REJECTED": errorMessage = "Codice rifiutato. Verifica il codice nell'app desktop."; break;
      case "NOT_CONNECTED": errorMessage = "Nessuna connessione con l'app desktop."; break;
      case "EXPIRED": errorMessage = "Codice scaduto. Richiedine uno nuovo nell'app desktop."; break;
      default: errorMessage = "Impossibile completare l'associazione. Riprova.";
    }
  }

  return (
    <div className="desktop-pairing-card">
      <div className="section-label">App desktop</div>
      <section className="settings-card">
        {!pairingState ? <p className="pairing-caption">Caricamento associazione…</p> : canEnterCode ? (
          <div>
            <p className="pairing-caption">Apri Impostazioni → Browser associati nell'app desktop per ottenere il codice.</p>
            <label htmlFor="desktop-pairing-code">Codice di associazione</label>
            <input
              id="desktop-pairing-code"
              value={code}
              data-testid="pairing-code-input"
              aria-label="Codice di associazione desktop"
              className="pairing-code-input"
              type="text"
              inputMode="text"
              autoComplete="off"
              maxLength={8}
              onInput={(event) => {
                const value = event.currentTarget.value.toUpperCase().replace(/[^0-9A-Z]/g, "").slice(0, 8);
                event.currentTarget.value = value;
                setCode(value);
              }}
            />
            <Button type="button" aria-label="Associa browser al desktop" variant="primary" disabled={busy || !validCode} onClick={() => void act(CLIPBOARD_MESSAGES.nativePair, { code })}>Associa</Button>
          </div>
        ) : pairingState.status === "awaiting-desktop" ? (
          <div>
            <p>Approva nel desktop il browser con la stessa impronta digitale:</p>
            <p data-testid="browser-fingerprint" className="pairing-fingerprint">{pairingState.browserFingerprint || "Non disponibile"}</p>
          </div>
        ) : pairingState.status === "awaiting-confirmation" ? (
          <div>
            <p>Confronta questa impronta digitale con quella in Impostazioni nell'app desktop, poi conferma:</p>
            <p data-testid="desktop-fingerprint" className="pairing-fingerprint">{pairingState.desktopFingerprint || "Non disponibile"}</p>
            <div className="pairing-actions">
              <Button type="button" aria-label="Conferma impronta desktop" variant="primary" disabled={busy || !pairingState.desktopFingerprint} onClick={() => void act(CLIPBOARD_MESSAGES.nativePairConfirm)}>Conferma</Button>
              <Button type="button" aria-label="Annulla associazione desktop" variant="ghost" disabled={busy} onClick={() => void act(CLIPBOARD_MESSAGES.nativeUnpair)}>Annulla</Button>
            </div>
          </div>
        ) : pairingState.status === "paired" ? (
          <div>
            <p>Browser associato all'app desktop.</p>
            <p>Impronta browser: <strong data-testid="browser-fingerprint" className="pairing-fingerprint">{pairingState.browserFingerprint || "Non disponibile"}</strong></p>
            <p>Impronta desktop: <strong data-testid="desktop-fingerprint" className="pairing-fingerprint">{pairingState.desktopFingerprint || "Non disponibile"}</strong></p>
            <p>{pairingState.session === "open" ? "Sessione cifrata sbloccata" : "Sessione non attiva"}</p>
            <Button type="button" aria-label="Dissocia browser dal desktop" variant="outline" disabled={busy} onClick={() => setConfirmUnpair(true)}>Dissocia</Button>
          </div>
        ) : null}
        {errorMessage && <p role="alert" className="pairing-error">{errorMessage}</p>}
      </section>
      <Dialog open={confirmUnpair} onClose={() => setConfirmUnpair(false)} title="Vuoi dissociare questo browser dall'app desktop?" className="desktop-pairing-card__dialog">
        <div className="desktop-pairing-card__confirmation">
          <p className="pairing-caption">L'associazione viene rimossa da questo browser. Per revocarla anche sul computer usa "Revoca" in Impostazioni → Browser associati; per associarlo di nuovo servirà un nuovo codice approvato sul desktop.</p>
          <div className="pairing-actions">
            <Button type="button" aria-label="Annulla dissociazione" variant="ghost" onClick={() => setConfirmUnpair(false)}>Indietro</Button>
            <Button type="button" aria-label="Conferma dissociazione" variant="danger" disabled={busy} onClick={() => void unpair()}>Dissocia</Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
