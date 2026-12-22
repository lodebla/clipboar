import { h } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { IconCode, IconFileText, IconLink, IconPhoto } from "@tabler/icons-preact";
import {
  DEFAULT_HISTORY_DATE_DISPLAY,
  type HistoryDateDisplay,
} from "../../src/shared/history-date";
import type { LinkPreviewLoader } from "../../src/shared/link-preview";
import type { ArmorySize } from "../../src/shared/types";
import type { QuickArmoryEntry } from "../../src/shared/quick-armory";
import { HistoryTime } from "../ui/HistoryTime";
import { LinkVisual } from "../ui/LinkVisual";
import { detectColor } from "../../src/shared/color-detector";
import { CLIP_TYPE_LABELS, formatFileSize, hasHistoryThumbnail } from "../../src/shared/history-view";
import { ColorSwatch } from "../ui/ColorSwatch";

export interface QuickArmoryCardProps {
  entry: QuickArmoryEntry;
  offset: number;
  size?: ArmorySize;
  dateDisplay?: HistoryDateDisplay;
  colorCategory?: boolean;
  opacity?: number;
  scale?: number;
  enterFrom?: number;
  getThumbnail?(id: string): Promise<string | null>;
  getLinkPreview?: LinkPreviewLoader;
  getAppIcon?(executable: string): Promise<string | null>;
  getFileAvailability?(id: string): Promise<boolean>;
  onSelect?(entry: QuickArmoryEntry, offset: number): void;
  onConfirm?(entry: QuickArmoryEntry): void;
  visible?: boolean;
  interactive?: boolean;
}

export const QUICK_ARMORY_PREVIEW_MAX_LENGTH = 180;

const TYPE_ICONS = {
  text: IconFileText,
  code: IconCode,
  image: IconPhoto,
  link: IconLink,
  file: IconFileText,
} as const;

export function QuickArmoryCard({
  entry,
  offset,
  size = "standard",
  dateDisplay = DEFAULT_HISTORY_DATE_DISPLAY,
  colorCategory = false,
  opacity = offset === 0 ? 1 : 0.64,
  scale = offset === 0 ? 1 : 0.96,
  enterFrom,
  visible = true,
  interactive = true,
  getThumbnail,
  getLinkPreview,
  getAppIcon,
  getFileAvailability,
  onSelect,
  onConfirm,
}: QuickArmoryCardProps) {
  const preview = boundedPreview(entry.preview, entry.type === "code");
  const color = colorCategory && entry.type === "text" ? detectColor(entry.preview) : null;
  const firstFile = entry.type === "file" ? entry.files?.[0] : undefined;
  const hasThumbnail = hasHistoryThumbnail(entry);
  const [fileAvailable, setFileAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    let active = true;
    setFileAvailable(null);
    if (visible && firstFile && getFileAvailability) void getFileAvailability(entry.id).then(
      (available) => { if (active) setFileAvailable(available); },
      () => { if (active) setFileAvailable(null); },
    );
    return () => { active = false; };
  }, [entry.id, entry.files, getFileAvailability, visible]);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const [thumbnailLoaded, setThumbnailLoaded] = useState(false);
  const [thumbnailResolved, setThumbnailResolved] = useState(false);
  const requestedThumbnail = useRef<string | null>(null);
  const [appIcon, setAppIcon] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setAppIcon(null);
    if (visible && entry.sourceApp?.executable && getAppIcon) {
      void getAppIcon(entry.sourceApp.executable).then(
        (icon) => { if (active) setAppIcon(icon); },
        () => { if (active) setAppIcon(null); },
      );
    }
    return () => { active = false; };
  }, [entry.sourceApp?.executable, getAppIcon, visible]);

  useEffect(() => {
    if (!hasThumbnail || !getThumbnail) {
      requestedThumbnail.current = null;
      setThumbnail(null);
      setThumbnailResolved(true);
      return;
    }
    const key = `${entry.id}:${entry.mediaRevision ?? ""}`;
    // A card leaving the visible window keeps its image while it slides out;
    // only a new clip (or replaced image) drops it, and only visible cards ask.
    if (requestedThumbnail.current === key || !visible) {
      if (requestedThumbnail.current !== key) {
        requestedThumbnail.current = null;
        setThumbnail(null);
        setThumbnailLoaded(false);
        setThumbnailResolved(false);
      }
      return;
    }
    requestedThumbnail.current = key;
    setThumbnail(null);
    setThumbnailLoaded(false);
    setThumbnailResolved(false);
    // A late answer still applies while this card shows the same image.
    const apply = (url: string | null) => {
      if (requestedThumbnail.current !== key) return;
      setThumbnail(url);
      setThumbnailResolved(true);
    };
    void getThumbnail(entry.id).then(apply, () => apply(null));
  }, [entry.id, hasThumbnail, entry.mediaRevision, getThumbnail, visible]);

  const Icon = TYPE_ICONS[entry.type];
  const position = !visible ? "hidden" : offset === 0 ? "center" : offset < 0 ? "left" : "right";
  const secondaryLabel = entry.customCategory || (entry.type === "code" ? entry.language : undefined);
  const cardStyle = `--offset:${offset};--card-opacity:${opacity};--card-scale:${scale}` +
    (enterFrom === undefined ? "" : `;--enter-from:${enterFrom}`);
  const fileDetails = firstFile && (
    <div className="quick-armory-card__file-details">
      <div className="quick-armory-card__file-summary">
        <strong title={firstFile.name}>{firstFile.name}</strong>
        <span>{formatFileSize(firstFile.size)}</span>
        {(entry.files?.length || 0) > 1 && <span title={`${entry.files!.length} file`}>+{entry.files!.length - 1}</span>}
      </div>
      {fileAvailable === false && <span className="quick-armory-card__file-missing">File non più disponibile</span>}
      {firstFile.preview?.kind === "text" && <pre className="quick-armory-card__file-preview quick-armory-card__clamp">{firstFile.preview.text}</pre>}
    </div>
  );

  return (
    <article
      className={`quick-armory-card quick-armory-card--${size}`}
      data-testid="quick-armory-card"
      data-entry-id={entry.id}
      data-position={position}
      data-offset={offset}
      data-visible={visible ? "true" : "false"}
      data-entering={enterFrom === undefined ? undefined : enterFrom < 0 ? "left" : "right"}
      // Keyboard selection is global (arrows, numbers, Enter): cards are
      // options of the ring, never separate tab stops that Enter could misfire on.
      role="option"
      aria-selected={offset === 0 && visible}
      aria-hidden={visible ? undefined : "true"}
      tabIndex={-1}
      style={cardStyle}
      onClick={interactive && visible
        ? () => offset === 0 ? onConfirm?.(entry) : onSelect?.(entry, offset)
        : undefined}
    >
      <header className="quick-armory-card__header">
        <span className="quick-armory-card__type">
          {appIcon
            ? <img className="quick-armory-card__app-icon" src={appIcon} width={16} height={16} alt="" onError={() => setAppIcon(null)} />
            : <Icon size={16} stroke={1.75} aria-hidden="true" />}
          <span>{color ? "Colore" : CLIP_TYPE_LABELS[entry.type]}</span>
        </span>
        {secondaryLabel && (
          <span className="quick-armory-card__category" title={secondaryLabel}>
            {secondaryLabel}
          </span>
        )}
        {entry.slot === undefined ? null : (
          <kbd className="quick-armory-card__slot" aria-label={`Slot ${entry.slot}`}>
            {entry.slot}
          </kbd>
        )}
      </header>
      {hasThumbnail ? (
        <div className={`quick-armory-card__body quick-armory-card__body--image${firstFile ? " quick-armory-card__body--file-image" : ""}${thumbnailLoaded ? " is-loaded" : ""}`}>
          {!thumbnailResolved || (thumbnail && !thumbnailLoaded) ? (
            <span className="quick-armory-card__skeleton" aria-hidden="true" />
          ) : null}
          {thumbnail ? (
            <img
              className="quick-armory-card__thumbnail"
              src={thumbnail}
              alt={firstFile ? "Anteprima file immagine" : "Anteprima immagine"}
              decoding="async"
              onLoad={() => setThumbnailLoaded(true)}
              onError={() => {
                setThumbnail(null);
                setThumbnailLoaded(false);
                setThumbnailResolved(true);
              }}
            />
          ) : thumbnailResolved ? (
            <span className="quick-armory-card__image-empty">Anteprima non disponibile</span>
          ) : null}
          {fileDetails}
        </div>
      ) : firstFile ? (
        <div className="quick-armory-card__body quick-armory-card__body--file">
          {fileDetails}
        </div>
      ) : entry.type === "link" ? (
        <div className="quick-armory-card__body quick-armory-card__body--link">
          <LinkVisual
            itemId={entry.id}
            url={entry.preview}
            variant="tile"
            loadPreview={visible ? getLinkPreview : undefined}
          />
        </div>
      ) : entry.type === "code" ? (
        <pre className="quick-armory-card__body quick-armory-card__body--code">
          <code className="quick-armory-card__clamp">{preview}</code>
        </pre>
      ) : (
        <p className="quick-armory-card__body quick-armory-card__body--text">
          {color && <ColorSwatch color={color} />}
          <span className="quick-armory-card__clamp">{preview}</span>
        </p>
      )}
      <footer className="quick-armory-card__footer">
        <HistoryTime
          timestamp={entry.timestamp}
          display={dateDisplay}
          variant="compact"
          class="quick-armory-card__date"
        />
        {(entry.sourceDomain || entry.sourceApp?.name) && (
          <span className="quick-armory-card__domain" title={entry.sourceDomain || entry.sourceApp?.windowTitle || entry.sourceApp?.name}>
            {entry.sourceDomain || entry.sourceApp?.name}
          </span>
        )}
      </footer>
    </article>
  );
}

function boundedPreview(value: string, preserveLines: boolean): string {
  const normalized = preserveLines
    ? value.replace(/[\t ]+/g, " ").trim()
    : value.replace(/\s+/g, " ").trim();
  if (normalized.length <= QUICK_ARMORY_PREVIEW_MAX_LENGTH) {
    return normalized || "Nessuna anteprima";
  }
  return `${normalized.slice(0, QUICK_ARMORY_PREVIEW_MAX_LENGTH - 1)}…`;
}
