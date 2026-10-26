import type { ClipboardItem } from "./types";

const MAX_DOMAIN_LENGTH = 253;
const MAX_TITLE_LENGTH = 160;
const MAX_FAVICON_URL_LENGTH = 2048;

export interface PageContextInput {
  hostname?: string;
  protocol?: string;
  pageTitle?: string;
  faviconHref?: string;
  baseUrl?: string;
}

export function createSourceContext(
  input: PageContextInput,
): ClipboardItem["sourceContext"] {
  const domain = normalizeDomain(input.hostname, input.protocol);
  const pageTitle = normalizeText(input.pageTitle, MAX_TITLE_LENGTH) || domain;
  const faviconUrl = resolveFaviconUrl(input.faviconHref, input.baseUrl);

  return {
    domain,
    pageTitle,
    ...(faviconUrl ? { faviconUrl } : {}),
  };
}

export function captureDocumentSourceContext(
  documentRef: Document = document,
  locationRef: Location = location,
): ClipboardItem["sourceContext"] {
  const icon = documentRef.querySelector<HTMLLinkElement>(
    'link[rel~="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"]',
  );

  return createSourceContext({
    hostname: locationRef.hostname,
    protocol: locationRef.protocol,
    pageTitle: documentRef.title,
    faviconHref: icon?.href,
    baseUrl: documentRef.baseURI,
  });
}

function normalizeDomain(hostname?: string, protocol?: string): string {
  const normalized = normalizeText(hostname, MAX_DOMAIN_LENGTH).toLowerCase();
  if (normalized) return normalized;
  if (protocol === "file:") return "local-file";
  return "unknown-source";
}

function resolveFaviconUrl(
  href?: string,
  baseUrl?: string,
): string | undefined {
  if (!href) return undefined;

  try {
    const url = new URL(href, baseUrl);
    if (
      url.protocol !== "http:" &&
      url.protocol !== "https:" &&
      url.protocol !== "data:"
    ) {
      return undefined;
    }
    return url.href.length <= MAX_FAVICON_URL_LENGTH ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function normalizeText(value: unknown, maxLength: number): string {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").trim().slice(0, maxLength)
    : "";
}
