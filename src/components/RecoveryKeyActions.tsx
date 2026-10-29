import { h } from "preact";
import { useState } from "preact/hooks";
import { Button } from "../../src-bex/ui/controls";
import "./RecoveryKeyActions.css";

export interface RecoveryKeyActionsProps {
  recoveryKey: string;
  prefix: string;
  busy?: boolean;
}

export default function RecoveryKeyActions({
  recoveryKey,
  prefix,
  busy = false,
}: RecoveryKeyActionsProps) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  async function copy(): Promise<void> {
    if (busy) return;
    try {
      await navigator.clipboard.writeText(recoveryKey);
      setCopied(true);
      setError("");
    } catch {
      setError("Impossibile copiare la chiave. Selezionala e copiala manualmente.");
    }
  }

  function save(): void {
    if (busy) return;
    const url = URL.createObjectURL(
      new Blob([recoveryKey + "\n"], { type: "text/plain;charset=utf-8" }),
    );
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "clipboard-manager-chiave-di-recupero.txt";
    anchor.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="key-actions">
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        data-testid={`${prefix}-copy-key`}
        onClick={() => void copy()}
      >
        {copied ? "Copiata" : "Copia"}
      </Button>
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        data-testid={`${prefix}-save-key`}
        onClick={save}
      >
        Salva .txt
      </Button>
      <span role="status">{error}</span>
    </div>
  );
}
