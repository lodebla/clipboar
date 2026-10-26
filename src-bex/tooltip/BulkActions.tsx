import { h } from "preact";
import { IconCopy, IconTrash, IconCheck, IconX } from "@tabler/icons-preact";

interface BulkActionsProps {
  selectedCount: number;
  onPasteAll: () => void;
  hasImages?: boolean;
  onCopyAll: () => void;
  onDeleteAll: () => void;
  onSelectAll: () => void;
  onExitSelectMode: () => void;
}

export function BulkActions(props: BulkActionsProps) {
  return (
    <div class="tooltip-bulk-actions">
      <span class="tooltip-bulk-actions__count">{props.selectedCount} selezionati</span>
      <button type="button" onClick={props.onPasteAll} disabled={props.selectedCount === 0} class="tooltip-bulk-actions__primary">
        Incolla {props.selectedCount} elementi
      </button>
      {props.hasImages && <span class="tooltip-bulk-actions__note">Le immagini non sono incluse</span>}
      <button
        type="button"
        onClick={props.onCopyAll}
        disabled={props.selectedCount === 0}
        class="tooltip-bulk-actions__secondary"
        aria-label="Copia tutto" title="Copia tutto"
      >
        <IconCopy size={16} stroke={1.75} />
      </button>
      <button
        type="button"
        onClick={props.onDeleteAll}
        disabled={props.selectedCount === 0}
        class="tooltip-bulk-actions__danger"
        aria-label="Elimina tutto" title="Elimina tutto"
      >
        <IconTrash size={16} stroke={1.75} />
      </button>
      <button
        type="button"
        onClick={props.onSelectAll}
        class="tooltip-bulk-actions__secondary"
        aria-label="Seleziona tutto" title="Seleziona tutto"
      >
        <IconCheck size={16} stroke={1.75} />
      </button>
      <button
        type="button"
        onClick={props.onExitSelectMode}
        class="tooltip-bulk-actions__secondary"
        aria-label="Esci" title="Esci"
      >
        <IconX size={16} stroke={1.75} />
      </button>
    </div>
  );
}
