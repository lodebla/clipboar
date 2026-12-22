import { h, type ComponentChildren } from "preact";
import { memo } from "preact/compat";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  IconCheck,
  IconCopy,
  IconCornerDownLeft,
  IconDots,
  IconExternalLink,
  IconEye,
  IconFile,
  IconFileCode,
  IconFileText,
  IconPhoto,
  IconFileZip,
  IconPin,
  IconPinFilled,
  IconHistory,
  IconStack2,
  IconTrash,
} from "@tabler/icons-preact";
import type { ActionOutcome, TooltipItem } from "../history-panel/actions";
import type { HistoryViewDensity } from "./density";
import type { HistoryThumbnailLease } from "../../src/shared/history-thumbnail-client";
import type { HistoryDateDisplay } from "../../src/shared/history-date";
import type { LinkPreviewLoader } from "../../src/shared/link-preview";
import type { SurfaceClient } from "../../src/shared/surface-client";
import { DEFAULT_HISTORY_DATE_DISPLAY } from "../../src/shared/history-date";
import { HistoryTime } from "../ui/HistoryTime";
import { LinkVisual } from "../ui/LinkVisual";
import { Select } from "../ui/Select";
import {
  CLIP_TYPE_LABELS,
  createHighlightedTextParts,
  formatSourceContext,
  formatFileSize,
  hasHistoryThumbnail,
  HISTORY_ACTIONS,
  type HistoryItemHighlights,
} from "../../src/shared/history-view";
import { normalizeFileFormat } from "../../src/shared/executable-identity";
import { CODE_LANGUAGES } from "../../src/shared/code-detector";
import { detectColor } from "../../src/shared/color-detector";
import { ColorSwatch } from "../ui/ColorSwatch";

import { historyDragData } from "../../src/shared/history-drag";
import { HISTORY_CATALOG_PREVIEW_LENGTH } from "../../src/shared/history-repository";
type ItemActionResult = void | boolean | ActionOutcome | null;
type AsyncItemActionResult = ItemActionResult | Promise<ItemActionResult>;

const COMPACT_CATEGORY_LABELS: Record<TooltipItem["type"], string> = {
  text: "TXT",
  link: "URL",
  code: "COD",
  image: "IMG",
  file: "FILE",
};

/**
 * Image rows center-crop the thumbnail across the full row. A thumbnail that
 * would need more than this upscale to cover it (icons, narrow portraits) is
 * shown whole instead of blown up.
 */
const MAX_IMAGE_COVER_SCALE = 2.5;

/** DOM id of a result row, referenced by `aria-activedescendant` on the focused control. */
export const tooltipOptionId = (itemId: string): string => `cb-option-${itemId}`;

interface ItemCardProps {
  item: TooltipItem;
  density?: HistoryViewDensity;
  colorCategory?: boolean;
  dateDisplay?: HistoryDateDisplay;
  loadLinkPreview?: LinkPreviewLoader;
  getAppIcon?: SurfaceClient["getAppIcon"];
  getFileAvailability?: SurfaceClient["getFileAvailability"];
  highlights?: HistoryItemHighlights;
  searchQuery?: string;
  onPaste: (item: TooltipItem) => AsyncItemActionResult;
  onCopy: (item: TooltipItem) => AsyncItemActionResult;
  onTogglePin: (id: string) => void | boolean | Promise<void | boolean>;
  onDelete: (id: string) => void;
  onOpenLink: (item: TooltipItem) => unknown;
  onPreview?: (item: TooltipItem) => void;
  onAssignQuickSlot: (id: string, control?: HTMLElement) => void;
  onPointerHighlight?: (item: TooltipItem | null) => void;
  isInteractionVisible: boolean;
  isKeyboardSelected: boolean;
  isMultiSelected: boolean;
  selectMode: boolean;
  selectionOrder?: number;
  onImageDrag?: (id: string) => Promise<void>;
  onToggleSelect?: (id: string) => void;
  onLoadThumbnail?: (id: string) => Promise<string>;
  onRequestThumbnail?: (id: string) => HistoryThumbnailLease;
  onLoadContent?: (id: string) => Promise<string>;
  onUpdateLanguage?: (id: string, language: string) => void;
}

function languageOptions(current: string | undefined): readonly string[] {
  return current && !CODE_LANGUAGES.includes(current)
    ? [current, ...CODE_LANGUAGES]
    : CODE_LANGUAGES;
}

const ARCHIVE_EXTENSION = /^(zip|rar|7z|tar|gz)$/;
const CODE_EXTENSION = /^(js|ts|tsx|jsx|py|rs|go|cpp|c|h|java|html|css|json|sh)$/;

function ItemCardBase(props: ItemCardProps) {
  const { item, isKeyboardSelected, isMultiSelected, selectMode } = props;
  const density = props.density || "compact";
  const isCards = density === "cards";
  const draggedRef = useRef(false);
  const dragPayload = useRef<{ id: string; preview: string; content: string | null; loading: boolean } | null>(null);
  if (dragPayload.current?.id !== item.id || dragPayload.current.preview !== item.content) {
    dragPayload.current = { id: item.id, preview: item.content, content: null, loading: false };
  }
  useEffect(() => () => { dragPayload.current = null; }, []);
  // Catalog heads cap at 512; search context adds ellipses to a 510-char slice.
  // At the cap (or a 511-char edge context) completeness cannot be established.
  const needsOriginal = Boolean(props.onLoadContent) && (
    item.content.length >= HISTORY_CATALOG_PREVIEW_LENGTH ||
    (item.content.length === HISTORY_CATALOG_PREVIEW_LENGTH - 1 &&
      (item.content.startsWith("…") || item.content.endsWith("…")))
  );
  const prepareDrag = () => {
    const current = dragPayload.current;
    if (!needsOriginal || !current || current.content !== null || current.loading ||
      item.type === "image" || item.type === "file" || !props.onLoadContent) return;
    current.loading = true;
    void props.onLoadContent(item.id).then(content => {
      if (dragPayload.current === current) current.content = content;
    }, () => undefined).finally(() => { current.loading = false; });
  };
  const isCompact = density === "compact";
  const dateDisplay = props.dateDisplay ?? DEFAULT_HISTORY_DATE_DISPLAY;
  const color = props.colorCategory && item.type === "text" ? detectColor(item.content) : null;
  const categoryLabel = color ? "Colore" : CLIP_TYPE_LABELS[item.type];
  const sourceLabel = formatSourceContext(item);
  const firstFile = item.type === "file" ? item.files?.[0] : undefined;
  const hasThumbnail = hasHistoryThumbnail(item);
  const extension = normalizeFileFormat(firstFile?.extension || "");
  const FileIcon = firstFile?.preview?.kind === "image" ? IconPhoto
    : ARCHIVE_EXTENSION.test(extension) ? IconFileZip
    : CODE_EXTENSION.test(extension) ? IconFileCode
    : firstFile?.preview?.kind === "text" ? IconFileText : IconFile;
  const [appIcon, setAppIcon] = useState<string | null>(null);
  const [fileAvailable, setFileAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    setAppIcon(null);
    const executable = item.sourceApp?.executable;
    if (!isCompact && executable && props.getAppIcon) void props.getAppIcon(executable).then(
      (icon) => { if (active) setAppIcon(icon); },
      () => { if (active) setAppIcon(null); },
    );
    return () => { active = false; };
  }, [item.sourceApp?.executable, props.getAppIcon, isCompact]);
  useEffect(() => {
    let active = true;
    setFileAvailable(null);
    if (item.type === "file" && props.getFileAvailability) void props.getFileAvailability(item.id).then(
      (available) => { if (active) setFileAvailable(available); },
      () => { if (active) setFileAvailable(null); },
    );
    return () => { active = false; };
  }, [item.id, item.type, item.files, props.getFileAvailability]);
  const [imageSource, setImageSource] = useState("");
  const [imageFitsWhole, setImageFitsWhole] = useState(false);
  const [confirmation, setConfirmation] = useState<"pin" | "copy" | "paste" | null>(null);
  const confirm = (kind: "pin" | "copy" | "paste", result: AsyncItemActionResult) => {
    void Promise.resolve(result).then((outcome) => {
      if (
        outcome === false ||
        outcome === null ||
        outcome === "failed" ||
        outcome === "handled"
      )
        return;
      if (!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
        setConfirmation(kind);
    });
  };
  useEffect(() => {
    let active = true;
    setImageSource("");
    const lease =
      hasThumbnail ? props.onRequestThumbnail?.(item.id) : undefined;
    const thumbnail =
      lease?.promise ||
      (hasThumbnail ? props.onLoadThumbnail?.(item.id) : undefined);
    if (thumbnail)
      void thumbnail.then(
        (content) => { if (active) setImageSource(content); },
        () => { if (active) setImageSource(""); },
      );
    return () => {
      active = false;
      lease?.cancel();
    };
  }, [item.id, hasThumbnail, props.onLoadThumbnail, props.onRequestThumbnail]);
  const contentParts = createHighlightedTextParts(
    item.content,
    props.highlights?.content,
    props.searchQuery,
  );
  const sourceParts = createHighlightedTextParts(
    sourceLabel,
    props.highlights?.pageTitle || props.highlights?.domain,
    props.searchQuery,
  );
  const action = (
    definition: { label: string },
    icon: ComponentChildren,
    onClick: (control: HTMLElement) => void,
    active = false,
    confirmationKind?: "pin",
  ) => (
    <button
      type="button"
      tabIndex={props.isInteractionVisible ? 0 : -1}
      class={`item-action${active ? " active" : ""}${confirmation === confirmationKind ? " item-action--confirmed" : ""}`}
      onClick={(event) => {
        event.stopPropagation();
        const menu = event.currentTarget.closest<HTMLDetailsElement>("details.item-overflow");
        const opener = menu?.querySelector("summary");
        if (menu && opener) {
          menu.open = false;
          opener.focus({ preventScroll: true });
        }
        onClick(opener ?? event.currentTarget);
      }}
      title={definition.label}
      aria-label={definition.label}
      aria-pressed={confirmationKind === "pin" ? active : undefined}
    >
      {icon}
    </button>
  );

  // Code-language override: in the detailed header and the compact/cards overflow.
  const languageSelect =
    item.type === "code" && props.onUpdateLanguage ? (
      <Select
        className="item-language"
        aria-label="Linguaggio"
        tabIndex={props.isInteractionVisible ? 0 : -1}
        value={item.language || "text"}
        options={languageOptions(item.language).map((language) => ({
          value: language,
          label: language,
        }))}
        stopPropagation
        onChange={(language) => props.onUpdateLanguage?.(item.id, language)}
      />
    ) : null;

  const secondaryActions = (
    <div class="item-overflow-menu">
      {isCards && props.onPreview && action(
        { label: "Anteprima" },
        <IconEye aria-hidden="true" size={16} stroke={1.75} />,
        () => props.onPreview?.(item),
      )}
      {(isCompact || isCards) &&
        action(
          HISTORY_ACTIONS.armory,
          <IconStack2 aria-hidden="true" size={16} stroke={1.75} />,
          (control) => props.onAssignQuickSlot(item.id, control),
        )}
      {(isCompact || isCards) && languageSelect}
      {item.type === "link" &&
        action(
          HISTORY_ACTIONS.openLink,
          <IconExternalLink aria-hidden="true" size={16} stroke={1.75} />,
          () => props.onOpenLink(item),
        )}
      {action(
        HISTORY_ACTIONS.delete,
        <IconTrash aria-hidden="true" size={16} stroke={1.75} />,
        () => props.onDelete(item.id),
      )}
    </div>
  );

  const badgeLabel = item.isPinned ? `${categoryLabel} · Fissato`
    : item.suggested ? `${categoryLabel} · Suggerita per questa finestra` : categoryLabel;
  return (
    <div
      class={`clipboard-item density-${density}${hasThumbnail ? " is-image" : ""}${item.type === "file" && hasThumbnail ? " is-file-image" : ""}${selectMode ? " is-selecting" : ""}${isKeyboardSelected ? " keyboard-selected" : ""}${isMultiSelected ? " multi-selected" : ""}`}
      data-item-id={item.id}
      id={tooltipOptionId(item.id)}
      role="option"
      // Select mode checks rows; otherwise the keyboard highlight is the selection.
      aria-selected={selectMode ? isMultiSelected : isKeyboardSelected}
      aria-hidden={props.isInteractionVisible ? undefined : "true"}
      draggable={item.type === "text" || item.type === "link" || item.type === "code" ||
        Boolean(Object.keys(historyDragData(item.type, item.content)).length || (item.type === "image" && props.onImageDrag))}
      onDragStart={(event) => {
        draggedRef.current = true;
        event.stopPropagation();
        const content = dragPayload.current?.content ?? (needsOriginal ? null : item.content);
        if (item.type !== "image" && item.type !== "file" && content === null) {
          event.preventDefault();
          setTimeout(() => { draggedRef.current = false; }, 0);
          return;
        }
        event.currentTarget.dataset.clipDragActive = "true";
        if (item.type === "image" && props.onImageDrag) {
          event.preventDefault();
          const row = event.currentTarget;
          void props.onImageDrag(item.id).catch(() => undefined).finally(() => {
            delete row.dataset.clipDragActive;
            setTimeout(() => { draggedRef.current = false; }, 0);
          });
        } else {
          for (const [format, value] of Object.entries(historyDragData(item.type, content ?? item.content))) event.dataTransfer?.setData(format, value);
          if (event.dataTransfer) event.dataTransfer.effectAllowed = "copy";
        }
      }}
      onDragEnd={(event) => {
        // Cancelling DOM dragstart for native image export also fires dragend;
        // its IPC promise, not that event, owns the native drag lifetime.
        if (item.type === "image" && props.onImageDrag) return;
        delete event.currentTarget.dataset.clipDragActive;
        setTimeout(() => { draggedRef.current = false; }, 0);
      }}
      onMouseEnter={() => { prepareDrag(); props.onPointerHighlight?.(item); }}
      onPointerDown={prepareDrag}
      onFocus={(event) => { if (event.target === event.currentTarget) prepareDrag(); }}
      onAnimationEnd={() => setConfirmation(null)}
      onClick={() => {
        if (draggedRef.current) { draggedRef.current = false; return; }
        if (selectMode) props.onToggleSelect?.(item.id);
        else confirm("paste", props.onPaste(item));
      }}
    >
      {selectMode && (
        <input
          type="checkbox"
          aria-label={`Seleziona ${categoryLabel}: ${item.preview}`}
          tabIndex={props.isInteractionVisible ? 0 : -1}
          checked={isMultiSelected}
          onClick={(event) => event.stopPropagation()}
          onChange={() => props.onToggleSelect?.(item.id)}
          class="item-select-checkbox"
        />
      )}
      {props.selectionOrder && <span class="item-selection-order">{props.selectionOrder}</span>}
      <div class="item-header">
        <span
          class={`item-type ${item.type}`}
          title={badgeLabel}
          aria-label={badgeLabel}
        >
          <span class="item-type-label">
            {color ? (isCompact ? "COL" : "Colore") : isCompact
              ? COMPACT_CATEGORY_LABELS[item.type]
              : categoryLabel}
          </span>
          {isCompact && item.isPinned && (
            <IconPinFilled class="item-type-pin" aria-hidden="true" size={12} stroke={1.75} />
          )}
          {item.suggested && <IconHistory aria-hidden="true" size={12} stroke={2} />}
        </span>
        {isCards && item.type === "code" ? <span class="item-card-language">{item.language || "text"}</span> : !isCompact && languageSelect}
        {!isCompact && !isCards && item.sourceApp && (
          <span class="item-source-app" title={item.sourceApp.windowTitle ? `${item.sourceApp.name} · ${item.sourceApp.windowTitle}` : item.sourceApp.name}>
            {appIcon && <img class="item-app-icon" src={appIcon} alt="" width={16} height={16} />}
            <span class="item-app-name">{item.sourceApp.name}</span>
          </span>
        )}
        {!isCompact && item.sourceApp?.windowTitle && (
          <span class="item-source item-app-window-title" title={item.sourceApp.windowTitle}>
            {item.sourceApp.windowTitle}
          </span>
        )}
        {!isCompact && sourceLabel && (
          <span class="item-source" title={sourceLabel}>
            {sourceParts.map((part, index) =>
              part.highlighted ? (
                <mark key={index}>{part.text}</mark>
              ) : (
                <span key={index}>{part.text}</span>
              ),
            )}
          </span>
        )}
        {!isCompact && (
          <HistoryTime
            timestamp={item.timestamp}
            display={dateDisplay}
            variant="detailed"
            class="item-time"
          />
        )}
      </div>
      <div class="item-main-row">
        {color && <ColorSwatch color={color} />}
        {firstFile && (
          <div class="item-file">
            <span class="item-file-icon"><FileIcon aria-hidden="true" size={isCompact ? 20 : 32} stroke={1.75} /></span>
            <div class="item-file-details">
              <div class="item-file-summary">
                <span class="item-file-name" title={firstFile.name}>{firstFile.name}</span>
                <span class="item-file-size">{formatFileSize(firstFile.size)}</span>
                {(item.files?.length || 0) > 1 && <span class="item-file-count" title={`${item.files!.length} file`}>+{item.files!.length - 1}</span>}
              </div>
              {fileAvailable === false && <span class="item-file-missing">File non più disponibile</span>}
              {!isCompact && firstFile.preview?.kind === "text" && <div class="item-file-preview">{firstFile.preview.text}</div>}
            </div>
          </div>
        )}
        {hasThumbnail && (
          <img
            src={imageSource}
            class={`item-image${item.type === "file" ? " item-file-thumbnail" : ""}${imageFitsWhole ? " is-whole" : ""}`}
            alt={item.type === "file" ? "Anteprima file immagine" : "Immagine negli appunti"}
            loading="lazy"
            decoding="async"
            onLoad={(event) => {
              const image = event.currentTarget;
              if (!image.naturalWidth || !image.naturalHeight) return;
              const coverScale = Math.max(
                image.clientWidth / image.naturalWidth,
                image.clientHeight / image.naturalHeight,
              );
              setImageFitsWhole(coverScale > MAX_IMAGE_COVER_SCALE);
            }}
          />
        )}
        {item.type === "link" && (
          <LinkVisual
            itemId={item.id}
            url={item.content}
            variant={isCards ? "tile" : isCompact ? "icon" : "thumb"}
            loadPreview={props.loadLinkPreview}
          />
        )}
        {item.type !== "image" && item.type !== "file" && !(isCards && item.type === "link") && (
          <div class={`item-content${item.type === "code" ? " code" : ""}`}>
            {contentParts.map((part, index) =>
              part.highlighted ? (
                <mark key={index}>{part.text}</mark>
              ) : (
                <span key={index}>{part.text}</span>
              ),
            )}
          </div>
        )}
        {isCompact && (
          <HistoryTime
            timestamp={item.timestamp}
            display={dateDisplay}
            variant="compact"
            class="item-time item-time--compact"
          />
        )}
        {!selectMode && (
          <div class="item-actions">
            {!isCards && props.onPreview && action(
              { label: "Anteprima" },
              <IconEye aria-hidden="true" size={16} stroke={1.75} />,
              () => props.onPreview?.(item),
            )}
            {action(
              HISTORY_ACTIONS.copy,
              <IconCopy aria-hidden="true" size={16} stroke={1.75} />,
              () => confirm("copy", props.onCopy(item)),
            )}
            {action(
              HISTORY_ACTIONS.paste,
              <IconCornerDownLeft aria-hidden="true" size={16} stroke={1.75} />,
              () => confirm("paste", props.onPaste(item)),
            )}
            {action(
              {
                ...HISTORY_ACTIONS.pin,
                label: item.isPinned
                  ? HISTORY_ACTIONS.pin.activeLabel
                  : HISTORY_ACTIONS.pin.label,
              },
              item.isPinned
                ? <IconPinFilled aria-hidden="true" size={16} stroke={1.75} />
                : <IconPin aria-hidden="true" size={16} stroke={1.75} />,
              () => confirm("pin", props.onTogglePin(item.id)),
              item.isPinned,
              "pin",
            )}
            {!isCompact && !isCards &&
              action(
                HISTORY_ACTIONS.armory,
                <IconStack2 aria-hidden="true" size={16} stroke={1.75} />,
                (control) => props.onAssignQuickSlot(item.id, control),
              )}
            {isCompact || isCards ? (
              <details
                class="item-overflow"
                name="clip-actions"
                onKeyDown={(event) => {
                  if (event.key !== "Escape" || !event.currentTarget.open || event.defaultPrevented) return;
                  event.preventDefault();
                  event.stopPropagation();
                  event.currentTarget.open = false;
                  event.currentTarget.querySelector("summary")?.focus({ preventScroll: true });
                }}
                onClick={(event) => event.stopPropagation()}
              >
                <summary
                  tabIndex={props.isInteractionVisible ? 0 : -1}
                  title="Altre azioni"
                  aria-label="Altre azioni"
                >
                  <IconDots aria-hidden="true" size={16} stroke={1.75} />
                </summary>
                {secondaryActions}
              </details>
            ) : (
              secondaryActions
            )}
            {confirmation === "copy" || confirmation === "paste" ? (
              <span class="item-confirmation" aria-hidden="true">
                <IconCheck size={16} stroke={1.75} />
              </span>
            ) : null}
          </div>
        )}
      </div>
      {isCards && <footer class="item-card-footer">
        <span class="item-card-source" title={item.sourceApp ? [item.sourceApp.name, item.sourceApp.windowTitle].filter(Boolean).join(" · ") : sourceLabel}>
          {appIcon && <img src={appIcon} width={16} height={16} alt="" />}
          {!appIcon && item.type === "link" && <LinkVisual itemId={item.id} url={item.content} variant="icon" loadPreview={props.loadLinkPreview} />}
          {!appIcon && item.type !== "link" && <IconFileText aria-hidden="true" size={16} stroke={1.75} />}
          <span>{item.sourceApp?.name || sourceLabel || "Appunti"}</span>
        </span>
        <HistoryTime timestamp={item.timestamp} display={dateDisplay} variant="compact" />
        {item.isPinned && <IconPinFilled aria-label="Fissato" size={14} stroke={1.75} />}
      </footer>}
    </div>
  );
}

export const ItemCard = memo(
  ItemCardBase,
  (previous, next) =>
    previous.item === next.item &&
    previous.density === next.density &&
    previous.colorCategory === next.colorCategory &&
    previous.dateDisplay === next.dateDisplay &&
    previous.loadLinkPreview === next.loadLinkPreview &&
    previous.getAppIcon === next.getAppIcon &&
    previous.getFileAvailability === next.getFileAvailability &&
    previous.highlights === next.highlights &&
    previous.searchQuery === next.searchQuery &&
    previous.isInteractionVisible === next.isInteractionVisible &&
    previous.isKeyboardSelected === next.isKeyboardSelected &&
    previous.isMultiSelected === next.isMultiSelected &&
    previous.selectMode === next.selectMode &&
    previous.selectionOrder === next.selectionOrder &&
    previous.onImageDrag === next.onImageDrag &&
    previous.onPaste === next.onPaste &&
    previous.onCopy === next.onCopy &&
    previous.onTogglePin === next.onTogglePin &&
    previous.onDelete === next.onDelete &&
    previous.onOpenLink === next.onOpenLink &&
    previous.onPreview === next.onPreview &&
    previous.onAssignQuickSlot === next.onAssignQuickSlot &&
    previous.onPointerHighlight === next.onPointerHighlight &&
    previous.onToggleSelect === next.onToggleSelect &&
    previous.onLoadThumbnail === next.onLoadThumbnail &&
    previous.onRequestThumbnail === next.onRequestThumbnail &&
    previous.onLoadContent === next.onLoadContent &&
    previous.onUpdateLanguage === next.onUpdateLanguage,
);
