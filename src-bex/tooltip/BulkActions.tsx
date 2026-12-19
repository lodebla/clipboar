import { h } from "preact";
import { IconCopy, IconTrash, IconCheck, IconX } from "@tabler/icons-preact";

interface BulkActionsProps {
  selectedCount: number;
  onPasteAll: () => void;
  transferableCount: number;
  canSelectAll: boolean;
  onCopyAll: () => void;
  onDeleteAll: () => void;
  onSelectAll: () => void;
  onExitSelectMode: () => void;
}

export function BulkActions(props: BulkActionsProps) {
  return (
    <div class="tooltip-bulk-actions">
      <span class="tooltip-bulk-actions__count" role="status">
        {props.selectedCount} {props.selectedCount === 1 ? "selezionato" : "selezionati"}
      </span>
      <button type="button" onClick={props.onPasteAll} disabled={!props.transferableCount} class="tooltip-bulk-actions__primary">
        {props.transferableCount ? `Incolla ${props.transferableCount} ${props.transferableCount === 1 ? "elemento" : "elementi"}` : "Incolla"}
      </button>
      <button
        type="button"
        onClick={props.onCopyAll}
        disabled={!props.transferableCount}
        class="tooltip-bulk-actions__secondary"
        aria-label="Copia tutto" title="Copia la selezione"
      >
        <IconCopy size={16} stroke={1.75} />
      </button>
      <button
        type="button"
        onClick={props.onDeleteAll}
        disabled={props.selectedCount === 0}
        class="tooltip-bulk-actions__danger"
        aria-label="Elimina tutto" title="Elimina la selezione"
      >
        <IconTrash size={16} stroke={1.75} />
      </button>
      <button
        type="button"
        onClick={props.onSelectAll}
        disabled={!props.canSelectAll}
        class="tooltip-bulk-actions__secondary"
        aria-label="Seleziona tutto" title="Seleziona tutte le clip caricate"
      >
        <IconCheck size={16} stroke={1.75} />
      </button>
      <button
        type="button"
        onClick={props.onExitSelectMode}
        class="tooltip-bulk-actions__secondary"
        aria-label="Esci" title="Esci dalla selezione multipla"
      >
        <IconX size={16} stroke={1.75} />
      </button>
      {props.transferableCount < props.selectedCount && (
        <span class="tooltip-bulk-actions__note">Copia e incolla escludono le immagini.</span>
      )}
    </div>
  );
}
