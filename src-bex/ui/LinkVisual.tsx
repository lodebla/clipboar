import { h } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  describeLinkTarget,
  type LinkPreview,
  type LinkPreviewLoader,
} from "../../src/shared/link-preview";

/**
 * Visual reference for a link clip. Without an available saved or fetched
 * preview it falls back to a local tile, tinted by the host hue and showing
 * the host and path. A preview can show the page image, favicon, title and
 * site name.
 *
 * - `tile`: fills its container (Armory card body, preview strip).
 * - `thumb`: square thumbnail for detailed rows.
 * - `icon`: inline glyph for compact rows.
 */
export type LinkVisualVariant = "tile" | "thumb" | "icon";

export interface LinkVisualProps {
  /** History clip id; previews are requested by id, never by URL. */
  itemId: string;
  /** The link text, used for the local fallback tile. */
  url: string;
  variant: LinkVisualVariant;
  loadPreview?: LinkPreviewLoader;
}

export function LinkVisual({ itemId, url, variant, loadPreview }: LinkVisualProps) {
  const target = useMemo(() => describeLinkTarget(url), [url]);
  const [preview, setPreview] = useState<LinkPreview | null>(null);
  // A new link drops the old preview; a loader that goes away (card sliding
  // out of view) keeps what is already shown.
  useEffect(() => setPreview(null), [itemId, url]);
  useEffect(() => {
    if (!loadPreview) return;
    let active = true;
    void loadPreview(itemId).then(
      (result) => {
        if (active) setPreview(result);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [itemId, loadPreview]);

  const style = { "--link-hue": String(target.hue) };
  const glyph = preview?.icon ? (
    <img
      class="link-visual__icon"
      src={preview.icon}
      alt=""
      decoding="async"
      onLoad={(event) => event.currentTarget.classList.add("is-loaded")}
    />
  ) : (
    <span class="link-visual__monogram">{target.monogram}</span>
  );

  if (variant === "icon") {
    return (
      <span class="link-visual link-visual--icon" style={style} aria-hidden="true">
        {glyph}
      </span>
    );
  }
  if (variant === "thumb") {
    return (
      <span class="link-visual link-visual--thumb" style={style} aria-hidden="true">
        {preview?.icon ? (
          glyph
        ) : preview?.image ? (
          <img
            class="link-visual__image"
            src={preview.image}
            alt=""
            decoding="async"
            onLoad={(event) => event.currentTarget.classList.add("is-loaded")}
          />
        ) : (
          glyph
        )}
      </span>
    );
  }
  const title = preview?.title || preview?.siteName;
  const subtitle =
    preview?.title && preview.siteName
      ? preview.siteName
      : title
        ? target.host
        : target.path || target.host;
  return (
    <div
      class={`link-visual link-visual--tile${preview?.image ? " has-image" : ""}`}
      style={style}
      data-testid="link-visual"
    >
      {preview?.image && (
        <img
          class="link-visual__image"
          src={preview.image}
          alt=""
          decoding="async"
          onLoad={(event) => event.currentTarget.classList.add("is-loaded")}
        />
      )}
      <div class="link-visual__caption">
        {glyph}
        <span class="link-visual__text">
          <span class="link-visual__title">{title || target.host}</span>
          <span class="link-visual__subtitle">
            {subtitle}
          </span>
        </span>
      </div>
    </div>
  );
}

/** Styles for `LinkVisual`; every surface stylesheet that renders it includes them. */
export const LINK_VISUAL_CSS = `
  .link-visual {
    --link-tint: hsl(var(--link-hue) 62% 52%);
    --link-tint-deep: hsl(calc(var(--link-hue) + 32) 58% 34%);
    position: relative;
    display: flex;
    box-sizing: border-box;
    overflow: hidden;
    color: var(--cb-text);
  }
  .link-visual__monogram {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: 1.75em;
    height: 1.75em;
    border-radius: var(--cb-radius-sm);
    background: linear-gradient(145deg, var(--link-tint), var(--link-tint-deep));
    color: var(--cb-on-primary);
    font-family: var(--cb-font-display);
    font-weight: 700;
    line-height: 1;
  }
  .link-visual__icon {
    flex: none;
    width: 1.75em;
    height: 1.75em;
    border-radius: var(--cb-radius-sm);
    object-fit: contain;
    background: var(--cb-surface);
  }
  .link-visual__image {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .link-visual__icon,
  .link-visual__image {
    opacity: 0;
    transition: opacity var(--cb-motion-fast) var(--cb-ease);
  }
  .link-visual__icon.is-loaded,
  .link-visual__image.is-loaded { opacity: 1; }
  @media (prefers-reduced-motion: reduce) {
    .link-visual__icon,
    .link-visual__image { transition: none; }
  }
  .link-visual--icon { display: inline-flex; font-size: 9px; vertical-align: middle; }
  .link-visual--thumb {
    flex: none;
    width: 40px;
    height: 40px;
    align-items: center;
    justify-content: center;
    border-radius: var(--cb-radius-sm);
    background: linear-gradient(145deg, hsl(var(--link-hue) 55% 50% / 0.22), hsl(var(--link-hue) 55% 40% / 0.08));
    font-size: 13px;
  }
  .link-visual--tile {
    width: 100%;
    height: 100%;
    align-items: flex-end;
    border-radius: var(--cb-radius-sm);
    background:
      radial-gradient(120% 90% at 0% 0%, hsl(var(--link-hue) 62% 52% / 0.34), transparent 70%),
      linear-gradient(160deg, hsl(var(--link-hue) 40% 50% / 0.14), hsl(var(--link-hue) 40% 30% / 0.06));
    font-size: 15px;
  }
  .link-visual--tile.has-image::after {
    content: "";
    position: absolute;
    inset: 40% 0 0;
    background: linear-gradient(transparent, rgba(var(--cb-shadow-rgb), 0.72));
    pointer-events: none;
  }
  .link-visual__caption {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-width: 0;
    padding: 10px;
  }
  .link-visual__text { display: grid; min-width: 0; gap: 1px; }
  .link-visual__title,
  .link-visual__subtitle {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .link-visual__title { font-size: 13px; font-weight: 600; line-height: 1.3; }
  .link-visual__subtitle { font-size: 11px; line-height: 1.3; color: var(--cb-text-muted); }
  .link-visual--tile.has-image .link-visual__title { color: var(--cb-on-primary); }
  .link-visual--tile.has-image .link-visual__subtitle { color: var(--cb-on-primary); }
`;
