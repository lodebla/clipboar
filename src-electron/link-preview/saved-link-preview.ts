import { Buffer } from "node:buffer";
import { readImageDimensions } from "../../src/shared/image-dimensions";
import {
  parsePreviewableUrl,
  privacySafePreviewUrl,
  type LinkPreview,
} from "../../src/shared/link-preview";

export const SAVED_LINK_PREVIEW_LIMITS = {
  titleChars: 300,
  siteNameChars: 120,
  urlChars: 4096,
  imageDataUrlBytes: 64 * 1024,
  iconDataUrlBytes: 8 * 1024,
  imageWidth: 640,
  imageHeight: 360,
  iconWidth: 64,
  iconHeight: 64,
} as const;

const PREVIEW_FIELDS: Record<string, true> = {
  url: true,
  title: true,
  siteName: true,
  image: true,
  icon: true,
};

/** Validates and narrows the durable, already-rasterized preview record. */
export function parseSavedLinkPreview(
  value: unknown,
  clipUrl?: string,
): LinkPreview | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((key) => !Object.hasOwn(PREVIEW_FIELDS, key)) ||
    typeof record.url !== "string" ||
    record.url.length === 0 ||
    record.url.length > SAVED_LINK_PREVIEW_LIMITS.urlChars
  ) {
    return null;
  }
  const parsedUrl = parsePreviewableUrl(record.url);
  if (
    !parsedUrl ||
    parsedUrl.href !== record.url ||
    privacySafePreviewUrl(parsedUrl).href !== record.url
  ) {
    return null;
  }
  if (clipUrl !== undefined) {
    const parsedClipUrl = parsePreviewableUrl(clipUrl);
    if (
      !parsedClipUrl ||
      privacySafePreviewUrl(parsedClipUrl).href !== record.url
    ) {
      return null;
    }
  }

  if (
    record.title !== undefined &&
    (typeof record.title !== "string" ||
      record.title.length === 0 ||
      record.title.length > SAVED_LINK_PREVIEW_LIMITS.titleChars)
  ) {
    return null;
  }
  if (
    record.siteName !== undefined &&
    (typeof record.siteName !== "string" ||
      record.siteName.length === 0 ||
      record.siteName.length > SAVED_LINK_PREVIEW_LIMITS.siteNameChars)
  ) {
    return null;
  }
  const image = parseRasterDataUrl(
    record.image,
    SAVED_LINK_PREVIEW_LIMITS.imageDataUrlBytes,
    SAVED_LINK_PREVIEW_LIMITS.imageWidth,
    SAVED_LINK_PREVIEW_LIMITS.imageHeight,
  );
  if (image === null) return null;
  const icon = parseRasterDataUrl(
    record.icon,
    SAVED_LINK_PREVIEW_LIMITS.iconDataUrlBytes,
    SAVED_LINK_PREVIEW_LIMITS.iconWidth,
    SAVED_LINK_PREVIEW_LIMITS.iconHeight,
  );
  if (icon === null) return null;
  if (
    record.title === undefined &&
    record.siteName === undefined &&
    image === undefined &&
    icon === undefined
  ) {
    return null;
  }
  return {
    url: record.url,
    ...(typeof record.title === "string" ? { title: record.title } : {}),
    ...(typeof record.siteName === "string"
      ? { siteName: record.siteName }
      : {}),
    ...(image ? { image } : {}),
    ...(icon ? { icon } : {}),
  };
}

function parseRasterDataUrl(
  value: unknown,
  maxBytes: number,
  maxWidth: number,
  maxHeight: number,
): string | null | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > maxBytes) {
    return null;
  }
  const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(
    value,
  );
  if (!match) return null;
  const base64 = match[2]!;
  if (base64.length % 4 !== 0) return null;
  const bytes = Buffer.from(base64, "base64");
  if (bytes.toString("base64") !== base64) return null;
  const dimensions = readImageDimensions(bytes);
  if (
    !dimensions ||
    dimensions.format !== match[1] ||
    dimensions.width > maxWidth ||
    dimensions.height > maxHeight
  ) {
    return null;
  }
  return value;
}
