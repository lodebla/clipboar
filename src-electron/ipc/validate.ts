import { QUICK_PASTE_SHORTCUT_ACTIONS } from "../../src/shared/quick-paste";
import { isDerivedImageDataUrl } from "../../src/shared/derived-image";
import {
  CLIP_FIELD_LIMITS,
  hasValidClipFeatureFields,
  isClipboardType,
  isFileEntries,
  isHistoryPositionId,
  isHistoryDensity,
  isMultiPasteSeparator,
  isOcrText,
  isSourceApp,
  normalizeArmoryHistoryLimit,
  normalizeSnippetTag,
} from "../../src/shared/data-contracts";
import { isThemeName } from "../../src/themes";
import {
  normalizeIgnoredApps,
  type DesktopSurfaceSettings,
  type SharedSettings,
} from "../../src/shared/desktop-settings";
import type { ClipboardItem } from "../../src/shared/types";
import type { HistoryPage, HistoryQuery } from "../../src/shared/history-query";
import type {
  HistoryCatalogEntry,
  HistoryMutation,
  HistoryPayload,
  HistoryThumbnail,
} from "../../src/shared/history-repository";
import {
  parseCategoryRule,
} from "../../src/shared/category-rule";
import {
  parseDesktopRectangle,
  parsePasteResult,
  MAX_COPY_ITEMS,
  type CopyItemsRequest,
  type PasteResult,
  type PasteExecuteRequest,
} from "../../src/shared/paste-contracts";
import {
  isArmoryMode,
  type QuickArmorySession,
  type QuickSlotView,
} from "../../src/shared/quick-armory";
import { isQuickSlotNumber, type QuickSlotNumber } from "../../src/shared/quick-slots";
import type { SurfaceSyncStatus } from "../../src/shared/surface-client";
import type { DesktopPairingState } from "../../src/shared/pairing-contracts";
import {
  isOverlaySurface,
  parseOverlayState,
  type OverlayState,
  type OverlaySurface,
} from "../../src/shared/desktop-overlay";
import {
  LINK_PREVIEW_LIMITS,
  parsePreviewableUrl,
  type LinkPreview,
} from "../../src/shared/link-preview";

import type { CryptoActionError } from "../../src/shared/passphrase-policy";
/**
 * Fail-closed payload validation for the desktop IPC bridge.
 *
 * Every renderer request, every controller response, and every main-to-renderer
 * event passes through one of these validators. A validator returns the
 * normalized value, or `null` when the payload does not exactly match the
 * frozen contract; callers translate `null` into the typed
 * INVALID_IPC_PAYLOAD rejection. Unknown fields never ride along.
 *
 * This module is intentionally pure (no Electron or Node imports) so the
 * preload and the main process share byte-identical validation.
 */
export const INVALID_IPC_PAYLOAD_CODE = "INVALID_IPC_PAYLOAD";

export class IpcPayloadError extends Error {
  readonly code = INVALID_IPC_PAYLOAD_CODE;

  constructor(message = "Invalid IPC payload") {
    super(message);
    this.name = "IpcPayloadError";
  }
}

/** Converts a validator result into a value or throws the typed rejection. */
export function requireValid<T>(value: T | null): T {
  if (value === null) throw new IpcPayloadError();
  return value;
}

const THUMBNAIL_STATES = ["missing", "pending", "ready", "failed"] as const;
const MUTATION_REASONS = [
  "add",
  "delete",
  "restore",
  "pin",
  "update-language",
  "update-ocr",
  "update-snippet",
  "replace-content",
  "replace",
  "native-sync",
  "startup-prune",
  "settings-change",
] as const;
const SYNC_STATUSES = ["offline", "connecting", "live", "error"] as const;
const HISTORY_DATE_FILTERS = ["today", "7d", "30d", "all"] as const;
const HISTORY_PIN_FILTERS = ["all", "pinned", "unpinned"] as const;
const HISTORY_SOURCE_FILTERS = ["all", "extension", "desktop"] as const;
const TOOLTIP_PLACEMENTS = [
  "active-monitor-center",
  "near-caret",
  "last-position",
] as const;
const ARMORY_PLACEMENTS = ["bottom-center", "near-caret", "screen-center"] as const;
const CRYPTO_ERROR_CODES = [
  "AUTHENTICATION_FAILED",
  "CORRUPT_WRAPPING_SLOT",
  "CORRUPT_WINDOWS_KEY_BLOB",
  "INVALID_PROFILE",
  "PROFILE_LOCKED",
  "PROFILE_MISMATCH",
  "UNSUPPORTED_CRYPTO_MODE",
  "WINDOWS_KEY_STORE_UNAVAILABLE",
  "WRONG_KEY_VERSION",
  "WRONG_PASSPHRASE",
  "WRONG_RECOVERY_KEY",
] as const;

const CRYPTO_ACTION_ERRORS: readonly CryptoActionError[] = [
  "WRONG_PASSPHRASE", "WRONG_RECOVERY_KEY", "PASSPHRASE_INVALID",
  "RECOVERY_MISMATCH", "NO_PENDING_RECOVERY_KEY", "ALREADY_ENCRYPTED",
  "UNSUPPORTED_CRYPTO_MODE", "BUSY", "FAILED",
];
export const MAX_RAW_PASSPHRASE_CHARS = 4096;
export const MAX_RECOVERY_KEY_CHARS = 256;
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isEnum<T extends string>(value: unknown, values: readonly T[]): value is T {
  return isString(value) && (values as readonly string[]).includes(value);
}

/**
 * Rejects records with unexpected keys. Optional keys may be absent but never
 * carry `undefined` explicitly — structured clone drops them silently, so an
 * explicit `undefined` is treated as an unknown-field attempt.
 */
function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
  allowUndefinedOptional = false,
): boolean {
  for (const key of required) {
    if (!(key in value) || value[key] === undefined) return false;
  }
  for (const [key, member] of Object.entries(value)) {
    if (
      member === undefined &&
      !(allowUndefinedOptional && optional.includes(key))
    ) {
      return false;
    }
    if (!required.includes(key) && !optional.includes(key)) return false;
  }
  return true;
}

function isHistoryPayload(value: unknown): value is HistoryPayload {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["id", "type", "content"], ["files"], true) &&
    isNonEmptyString(value.id) &&
    isClipboardType(value.type) &&
    isString(value.content) &&
    // File payloads need their entries and content equal to the joined paths.
    hasValidClipFeatureFields(value)
  );
}

/** Clip ids and Undo tokens are short opaque strings (content ids are 24 characters). */
export const MAX_OPAQUE_ID_CHARS = 256;

/**
 * Serialized size bound of every request except history import (whose parser
 * bounds its JSON text by MAX_HISTORY_TRANSFER_CHARS).
 */
export const MAX_IPC_REQUEST_CHARS = 1024 * 1024;

/** Whether a request's JSON form fits `limit` characters; unserializable input does not. */
export function requestFits(payload: unknown, limit = MAX_IPC_REQUEST_CHARS): boolean {
  try {
    return (JSON.stringify(payload) ?? "").length <= limit;
  } catch {
    return false;
  }
}

function parseOpaqueId(value: unknown): string | null {
  return isNonEmptyString(value) && value.length <= MAX_OPAQUE_ID_CHARS ? value : null;
}

export function parseClipIdRequest(payload: unknown): string | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["id"])) return null;
  return parseOpaqueId(payload.id);
}

/** Native image drag accepts only an opaque ID, never paths or image bytes. */
export function parseImageDragRequest(payload: unknown): string | null {
  const id = parseClipIdRequest(payload);
  return id !== null && !id.includes("\0") ? id : null;
}

/** Link previews accept IDs up to 512 characters, separate from legacy clip-ID APIs. */
export function parseLinkPreviewRequest(
  payload: unknown,
): { itemId: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["itemId"])) return null;
  return isNonEmptyString(payload.itemId) && payload.itemId.length <= 512
    ? { itemId: payload.itemId }
    : null;
}

/** Undefined means malformed; null is the valid negative-preview response. */
export function parseLinkPreviewResponse(
  payload: unknown,
): LinkPreview | null | undefined {
  if (payload === null) return null;
  if (
    !isRecord(payload) ||
    !hasExactKeys(payload, ["url"], ["title", "siteName", "image", "icon"]) ||
    !isNonEmptyString(payload.url)
  ) {
    return undefined;
  }
  const safeUrl = parsePreviewableUrl(payload.url);
  if (!safeUrl || safeUrl.href !== payload.url) return undefined;
  if (
    payload.title !== undefined &&
    (!isString(payload.title) || payload.title.length > LINK_PREVIEW_LIMITS.titleChars)
  ) {
    return undefined;
  }
  if (
    payload.siteName !== undefined &&
    (!isString(payload.siteName) || payload.siteName.length > LINK_PREVIEW_LIMITS.siteNameChars)
  ) {
    return undefined;
  }
  if (
    payload.image !== undefined &&
    !isLinkPreviewDataUrl(payload.image, LINK_PREVIEW_LIMITS.imageDataUrlChars, false)
  ) {
    return undefined;
  }
  if (
    payload.icon !== undefined &&
    !isLinkPreviewDataUrl(payload.icon, LINK_PREVIEW_LIMITS.iconDataUrlChars, false)
  ) {
    return undefined;
  }
  return {
    url: safeUrl.href,
    ...(payload.title !== undefined ? { title: payload.title } : {}),
    ...(payload.siteName !== undefined ? { siteName: payload.siteName } : {}),
    ...(payload.image !== undefined ? { image: payload.image } : {}),
    ...(payload.icon !== undefined ? { icon: payload.icon } : {}),
  };
}

function isLinkPreviewDataUrl(
  value: unknown,
  maxChars: number,
  allowSvg: boolean,
): value is string {
  if (typeof value !== "string" || value.length > maxChars) return false;
  const match =
    /^data:image\/(png|jpeg|webp|gif|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,([a-z\d+/]+={0,2})$/i.exec(
      value,
    );
  if (!match || (!allowSvg && match[1]?.toLowerCase() === "svg+xml")) return false;
  const base64 = match[2]!;
  return base64.length % 4 !== 1 && (!base64.includes("=") || base64.length % 4 === 0);
}

export function parseClipIdsRequest(payload: unknown): string[] | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["ids"])) return null;
  const ids = payload.ids;
  if (!Array.isArray(ids)) return null;
  const parsed: string[] = [];
  for (const candidate of ids) {
    const id = parseOpaqueId(candidate);
    if (id === null) return null;
    parsed.push(id);
  }
  return parsed;
}

export function parseUndoTokenRequest(payload: unknown): string | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["undoToken"])) return null;
  return parseOpaqueId(payload.undoToken);
}

export function parseSetPinnedRequest(
  payload: unknown,
): { id: string; isPinned: boolean } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["id", "isPinned"])) {
    return null;
  }
  const id = parseOpaqueId(payload.id);
  if (id === null || !isBoolean(payload.isPinned)) return null;
  return { id, isPinned: payload.isPinned };
}

export function parseUpdateLanguageRequest(
  payload: unknown,
): { id: string; language: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["id", "language"])) {
    return null;
  }
  const id = parseOpaqueId(payload.id);
  if (id === null || !isString(payload.language)) return null;
  return { id, language: payload.language };
}

export function parseSetOcrTextRequest(
  payload: unknown,
): { id: string; text: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["id", "text"])) return null;
  const id = parseOpaqueId(payload.id);
  if (id === null || !isOcrText(payload.text)) return null;
  return { id, text: payload.text };
}

/** Replacement content is a non-blank string; the request size bound caps its length. */
export function parseReplaceContentRequest(
  payload: unknown,
): { id: string; content: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["id", "content"])) return null;
  const id = parseOpaqueId(payload.id);
  if (id === null || !isNonEmptyString(payload.content)) return null;
  return { id, content: payload.content };
}

export function parseAddDerivedImageRequest(payload: unknown): { dataUrl: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["dataUrl"]) || !isDerivedImageDataUrl(payload.dataUrl)) return null;
  return { dataUrl: payload.dataUrl };
}

/** `tag: null` clears the clip's tag; any other tag must be valid and is lowercased. */
export function parseSetSnippetTagRequest(
  payload: unknown,
): { id: string; tag: string | null } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["id", "tag"])) return null;
  const id = parseOpaqueId(payload.id);
  if (id === null) return null;
  if (payload.tag === null) return { id, tag: null };
  const tag = normalizeSnippetTag(payload.tag);
  return tag === null ? null : { id, tag };
}

export function parseSnippetTagRequest(payload: unknown): { tag: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["tag"])) return null;
  const tag = normalizeSnippetTag(payload.tag);
  return tag === null ? null : { tag };
}

export function parseAppIconRequest(payload: unknown): { executable: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["executable"])) return null;
  const executable = payload.executable;
  return isNonEmptyString(executable) &&
    executable.length <= CLIP_FIELD_LIMITS.executable &&
    !executable.includes("\0")
    ? { executable }
    : null;
}

/** Bound of an app icon PNG data URL (icons are small rasters, never stored on items). */
export const MAX_APP_ICON_DATA_URL_CHARS = 64 * 1024;

/** Undefined means malformed; null is the valid "no icon" response. */
export function parseAppIconResponse(payload: unknown): string | null | undefined {
  if (payload === null) return null;
  return isLinkPreviewDataUrl(payload, MAX_APP_ICON_DATA_URL_CHARS, false) &&
    payload.startsWith("data:image/png;base64,")
    ? payload
    : undefined;
}

/** Nullable native picker result; no renderer-provided filesystem path is accepted. */
export function parseIgnoredAppExecutableResponse(payload: unknown): string | null | undefined {
  if (payload === null) return null;
  return typeof payload === "string" && payload.trim().length > 0 &&
    payload.length <= 4_096 && !payload.includes("\0")
    ? payload
    : undefined;
}

export function parseAssignQuickSlotRequest(
  payload: unknown,
): { slot: QuickSlotNumber; itemId: string; replace: boolean } | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(payload, ["slot", "itemId", "replace"])
  ) {
    return null;
  }
  if (!isQuickSlotNumber(payload.slot) || !isBoolean(payload.replace)) {
    return null;
  }
  const itemId = parseOpaqueId(payload.itemId);
  if (itemId === null) return null;
  return { slot: payload.slot, itemId, replace: payload.replace };
}

export function parseRemoveQuickSlotRequest(
  payload: unknown,
): { slot: QuickSlotNumber } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["slot"])) return null;
  if (!isQuickSlotNumber(payload.slot)) return null;
  return { slot: payload.slot };
}

export function parseHistoryQueryRequest(payload: unknown): HistoryQuery | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(
      payload,
      ["clientId", "token", "query", "category", "filters", "offset", "limit"],
      ["expectedRevision"],
    )
  ) {
    return null;
  }

  const filters = payload.filters;
  if (
    !isRecord(filters) ||
    !hasExactKeys(filters, ["date", "pin", "source", "language", "app", "format"]) ||
    !isEnum(filters.date, HISTORY_DATE_FILTERS) ||
    !isEnum(filters.pin, HISTORY_PIN_FILTERS) ||
    !isEnum(filters.source, HISTORY_SOURCE_FILTERS) ||
    !isString(filters.language) ||
    !isString(filters.app) || filters.app.length > 4096 || filters.app.includes("\0") ||
    !isString(filters.format) || filters.format.length > 32 || filters.format.includes("\0")
  ) {
    return null;
  }

  if (
    !isNonEmptyString(payload.clientId) ||
    !isFiniteNumber(payload.token) ||
    !isString(payload.query) ||
    !isString(payload.category) ||
    !isFiniteNumber(payload.offset) ||
    !isFiniteNumber(payload.limit)
  ) {
    return null;
  }

  if (
    payload.expectedRevision !== undefined &&
    !isFiniteNumber(payload.expectedRevision)
  ) {
    return null;
  }

  return {
    clientId: payload.clientId,
    token: payload.token,
    query: payload.query,
    category: payload.category,
    filters: {
      date: filters.date,
      pin: filters.pin,
      source: filters.source,
      language: filters.language,
      app: filters.app,
      format: filters.format,
    },
    offset: payload.offset,
    limit: payload.limit,
    // Omit rather than carry `undefined`: structured clone preserves the key,
    // and the main-side validator rejects explicit `undefined` members.
    ...(payload.expectedRevision !== undefined
      ? { expectedRevision: payload.expectedRevision }
      : {}),
  };
}

export function parsePasteExecuteRequest(
  payload: unknown,
): PasteExecuteRequest | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["itemId", "source"])) {
    return null;
  }
  const itemId = parseOpaqueId(payload.itemId);
  if (itemId === null) return null;
  if (!isEnum(payload.source, ["tooltip", "quick-armory"] as const)) return null;
  return { itemId, source: payload.source };
}

export function parseCopyItemsRequest(payload: unknown): CopyItemsRequest | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["itemIds", "source"], ["separator"])) return null;
  const itemIds = payload.itemIds;
  if (!Array.isArray(itemIds) || itemIds.length === 0 || itemIds.length > MAX_COPY_ITEMS) {
    return null;
  }
  const parsed: string[] = [];
  for (const candidate of itemIds) {
    const id = parseOpaqueId(candidate);
    if (id === null || id.includes("\0")) return null;
    parsed.push(id);
  }
  if (!isEnum(payload.source, ["tooltip", "quick-armory"] as const)) return null;
  if ("separator" in payload && !isMultiPasteSeparator(payload.separator)) return null;
  return { itemIds: parsed, source: payload.source, ...(isMultiPasteSeparator(payload.separator) ? { separator: payload.separator } : {}) };
}

export function parseRecoveryKeyRequest(payload: unknown): { recoveryKey: string } | null {
  if (isRecord(payload) === false || hasExactKeys(payload, ["recoveryKey"]) === false) return null;
  return isString(payload.recoveryKey) && payload.recoveryKey.length <= MAX_RECOVERY_KEY_CHARS ? { recoveryKey: payload.recoveryKey } : null;
}

export function parseRotatePassphraseRequest(
  payload: unknown,
): { currentPassphrase: string; nextPassphrase: string } | null {
  if (isRecord(payload) === false) return null;
  if (hasExactKeys(payload, ["currentPassphrase", "nextPassphrase"]) === false) return null;
  if (!isString(payload.currentPassphrase) || payload.currentPassphrase.length > MAX_RAW_PASSPHRASE_CHARS) return null;
  if (!isString(payload.nextPassphrase) || payload.nextPassphrase.length > MAX_RAW_PASSPHRASE_CHARS) return null;
  return {
    currentPassphrase: payload.currentPassphrase,
    nextPassphrase: payload.nextPassphrase,
  };
}

export function parseEnableEncryptionRequest(payload: unknown): { passphrase: string; recoveryConfirmation: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["passphrase", "recoveryConfirmation"])) return null;
  if (!isString(payload.passphrase) || payload.passphrase.length > MAX_RAW_PASSPHRASE_CHARS) return null;
  if (!isString(payload.recoveryConfirmation) || payload.recoveryConfirmation.length > MAX_RECOVERY_KEY_CHARS) return null;
  return { passphrase: payload.passphrase, recoveryConfirmation: payload.recoveryConfirmation };
}

export function parseResetPassphraseRequest(payload: unknown): { recoveryKey: string; nextPassphrase: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["recoveryKey", "nextPassphrase"])) return null;
  if (!isString(payload.recoveryKey) || payload.recoveryKey.length > MAX_RECOVERY_KEY_CHARS) return null;
  if (!isString(payload.nextPassphrase) || payload.nextPassphrase.length > MAX_RAW_PASSPHRASE_CHARS) return null;
  return { recoveryKey: payload.recoveryKey, nextPassphrase: payload.nextPassphrase };
}

export function parseCryptoActionResponse(payload: unknown): { success: boolean; error?: CryptoActionError } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["success"], ["error"]) || !isBoolean(payload.success)) return null;
  if (payload.error !== undefined && !isEnum(payload.error, CRYPTO_ACTION_ERRORS)) return null;
  return { success: payload.success, ...(payload.error !== undefined ? { error: payload.error } : {}) };
}

/** Result shape shared by simple desktop commands (`{ success, error? }`). */
export function parseCommandResponse(
  payload: unknown,
): { success: boolean; error?: string } | null {
  return parseOpenLinkResponse(payload);
}

/**
 * History export/import transfer bound, in UTF-16 code units of the JSON
 * text. Export refuses to produce a file above it, so anything the app
 * exports can be imported back.
 */
export const MAX_HISTORY_TRANSFER_CHARS = 64 * 1024 * 1024;

export function parseHistoryImportRequest(payload: unknown): { json: string } | null {
  if (isRecord(payload) === false || hasExactKeys(payload, ["json"]) === false) return null;
  if (typeof payload.json !== "string" || payload.json.length === 0) return null;
  if (payload.json.length > MAX_HISTORY_TRANSFER_CHARS) return null;
  return { json: payload.json };
}

export function parseHistoryImportResponse(
  payload: unknown,
): { imported: number; skipped: number } | null {
  if (isRecord(payload) === false || hasExactKeys(payload, ["imported", "skipped"]) === false) {
    return null;
  }
  if (isNonNegativeFinite(payload.imported) === false) return null;
  if (isNonNegativeFinite(payload.skipped) === false) return null;
  return { imported: payload.imported, skipped: payload.skipped };
}

export function parseTextResponse(payload: unknown): string | null {
  return typeof payload === "string" ? payload : null;
}

/** Diagnostics are redacted JSON-like records; only plain data crosses. */
export function parseDiagnosticsResponse(payload: unknown): Record<string, unknown> | null {
  if (isRecord(payload) === false) return null;
  try {
    return JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseOverlaySurfaceRequest(payload: unknown): OverlaySurface | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["surface"])) return null;
  return isOverlaySurface(payload.surface) ? payload.surface : null;
}

export function parseSetPreviewOpenRequest(payload: unknown): { open: boolean } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["open"]) || !isBoolean(payload.open)) return null;
  return { open: payload.open };
}

export function parseOverlayStateResponse(payload: unknown): OverlayState | null {
  return parseOverlayState(payload);
}

export function parseOpenLinkRequest(payload: unknown): string | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["itemId"])) return null;
  return parseOpaqueId(payload.itemId);
}

export function parseOpenLinkResponse(
  payload: unknown,
): { success: boolean; error?: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["success"], ["error"])) return null;
  if (!isBoolean(payload.success)) return null;
  if (payload.error !== undefined && !isString(payload.error)) return null;
  return {
    success: payload.success,
    ...(payload.error !== undefined ? { error: payload.error } : {}),
  };
}

export function parsePassphraseRequest(payload: unknown): { passphrase: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["passphrase"])) return null;
  if (!isString(payload.passphrase) || payload.passphrase.length > MAX_RAW_PASSPHRASE_CHARS) return null;
  return { passphrase: payload.passphrase };
}

/**
 * Empty-object request channels. `null`, arrays, and any unknown field are
 * rejected so a hostile renderer cannot smuggle data through payload-less
 * commands.
 */
export function parseEmptyRequest(payload: unknown): Record<string, never> | null {
  if (!isRecord(payload) || Object.keys(payload).length !== 0) return null;
  return {};
}
const PAIRING_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PAIRING_CODE = /^[0-9A-Z]{8}$/;
const PAIRING_FINGERPRINT = /^[0-9A-Z]{4}(-[0-9A-Z]{4}){3}$/;

function isPairingTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPairingFingerprint(value: unknown): value is string {
  return typeof value === "string" && PAIRING_FINGERPRINT.test(value);
}

export function parsePairingIdRequest(payload: unknown): { pairingId: string } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["pairingId"])) return null;
  return typeof payload.pairingId === "string" && PAIRING_ID.test(payload.pairingId)
    ? { pairingId: payload.pairingId }
    : null;
}

export function parsePairingStartResponse(
  payload: unknown,
): { code: string; expiresAt: number } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["code", "expiresAt"])) return null;
  if (typeof payload.code !== "string" || !PAIRING_CODE.test(payload.code) ||
    !isPairingTime(payload.expiresAt)) return null;
  return { code: payload.code, expiresAt: payload.expiresAt };
}

function parsePairingEntry(
  value: unknown,
  timeKey: "expiresAt" | "pairedAt",
): { pairingId: string; label: string; fingerprint: string; expiresAt: number; pairedAt: number } | null {
  if (!isRecord(value) || !hasExactKeys(value, ["pairingId", "label", "fingerprint", timeKey])) {
    return null;
  }
  if (typeof value.pairingId !== "string" || !PAIRING_ID.test(value.pairingId) ||
    !isNonEmptyString(value.label) || value.label.length > 64 ||
    !isPairingFingerprint(value.fingerprint) || !isPairingTime(value[timeKey])) return null;
  return {
    pairingId: value.pairingId,
    label: value.label,
    fingerprint: value.fingerprint,
    expiresAt: timeKey === "expiresAt" ? value.expiresAt as number : 0,
    pairedAt: timeKey === "pairedAt" ? value.pairedAt as number : 0,
  };
}

export function parseDesktopPairingStateResponse(payload: unknown): DesktopPairingState | null {
  if (!isRecord(payload) ||
    !hasExactKeys(payload, ["available", "desktopFingerprint", "code", "pending", "paired"]) ||
    !isBoolean(payload.available) ||
    !(payload.desktopFingerprint === null || isPairingFingerprint(payload.desktopFingerprint)) ||
    !(payload.code === null || parsePairingStartResponse(payload.code) !== null) ||
    !Array.isArray(payload.pending) || !Array.isArray(payload.paired)) return null;
  const pending: DesktopPairingState["pending"] = [];
  const paired: DesktopPairingState["paired"] = [];
  for (const entry of payload.pending) {
    const parsed = parsePairingEntry(entry, "expiresAt");
    if (!parsed) return null;
    pending.push({ pairingId: parsed.pairingId, label: parsed.label,
      fingerprint: parsed.fingerprint, expiresAt: parsed.expiresAt });
  }
  for (const entry of payload.paired) {
    const parsed = parsePairingEntry(entry, "pairedAt");
    if (!parsed) return null;
    paired.push({ pairingId: parsed.pairingId, label: parsed.label,
      fingerprint: parsed.fingerprint, pairedAt: parsed.pairedAt });
  }
  return {
    available: payload.available,
    desktopFingerprint: payload.desktopFingerprint,
    code: payload.code === null ? null : parsePairingStartResponse(payload.code),
    pending,
    paired,
  };
}

const SHARED_SETTING_FIELDS = [
  "historyLimit",
  "retentionDays",
  "tooltipDensity",
  "themeName",
  "categoryRules",
  "armoryMode",
  "armoryHistoryLimit",
  "armorySize",
  "dateFormat",
  "showAbsoluteDateInDetail",
  "linkPreviews",
  "ocrEnabled",
  "colorCategory",
  "multiPasteSeparator",
] as const;

/**
 * Normalizes one shared-setting field by the shared contract so it survives
 * `mergeSharedSettings`' exact-equality check.
 * Returns `null` when the value violates the contract.
 */
function parseSharedSettingValue(field: string, value: unknown): unknown | null {
  switch (field) {
    case "historyLimit":
    case "retentionDays":
      return isNonNegativeFinite(value) ? Math.trunc(value) : null;
    case "tooltipDensity":
      return isHistoryDensity(value) ? value : null;
    case "themeName":
      return isThemeName(value) ? value : null;
    case "categoryRules": {
      if (!Array.isArray(value)) return null;
      const rules = [];
      for (const candidate of value) {
        const rule = parseCategoryRule(candidate);
        if (rule === null) return null;
        rules.push(rule);
      }
      return rules;
    }
    case "armoryMode":
      return isArmoryMode(value) ? value : null;
    case "armoryHistoryLimit":
      return isFiniteNumber(value)
        ? normalizeArmoryHistoryLimit(value, 9)
        : null;
    case "armorySize":
      return isEnum(value, ["standard", "large"] as const) ? value : null;
    case "dateFormat":
      return isEnum(value, ["relative", "absolute"] as const) ? value : null;
    case "showAbsoluteDateInDetail":
    case "linkPreviews":
    case "ocrEnabled":
    case "colorCategory":
      return isBoolean(value) ? value : null;
    case "multiPasteSeparator":
      return isMultiPasteSeparator(value) ? value : null;
    default:
      return null;
  }
}

export function parseSharedSettingsPatch(
  payload: unknown,
): Partial<SharedSettings> | null {
  if (!isRecord(payload)) return null;
  const patch: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(payload)) {
    if (value === undefined) return null;
    if (!(SHARED_SETTING_FIELDS as readonly string[]).includes(field)) {
      return null;
    }
    const normalized = parseSharedSettingValue(field, value);
    if (normalized === null) return null;
    patch[field] = normalized;
  }
  return patch as Partial<SharedSettings>;
}

export function parseSharedSettingsResponse(payload: unknown): SharedSettings | null {
  if (!isRecord(payload) || !hasExactKeys(payload, SHARED_SETTING_FIELDS)) {
    return null;
  }
  const settings: Record<string, unknown> = {};
  for (const field of SHARED_SETTING_FIELDS) {
    const normalized = parseSharedSettingValue(field, payload[field]);
    if (normalized === null) return null;
    settings[field] = normalized;
  }
  return settings as unknown as SharedSettings;
}

const DESKTOP_SETTING_FIELDS = [
  "launchAtLogin",
  "watcherPaused",
  "autoPasteEnabled",
  "pasteDelayMs",
  "armoryRetainConfirmedItemInClipboard",
  "tooltipPlacement",
  "armoryPlacement",
  "tooltipPinned",
  "tooltipBoundsByDisplay",
  "ignoredApps",
  "shortcuts",
] as const;

const DESKTOP_SHORTCUT_FIELDS = ["toggleTooltip", "toggleArmory", "pauseWatcher", ...QUICK_PASTE_SHORTCUT_ACTIONS] as const;

function parseDesktopSettingValue(field: string, value: unknown): unknown | null {
  switch (field) {
    case "launchAtLogin":
    case "watcherPaused":
    case "autoPasteEnabled":
    case "armoryRetainConfirmedItemInClipboard":
    case "tooltipPinned":
      return isBoolean(value) ? value : null;
    case "pasteDelayMs":
      return isNonNegativeFinite(value) ? Math.trunc(value) : null;
    case "tooltipPlacement":
      return isEnum(value, TOOLTIP_PLACEMENTS) ? value : null;
    case "armoryPlacement":
      return isEnum(value, ARMORY_PLACEMENTS) ? value : null;
    case "tooltipBoundsByDisplay": {
      if (!isRecord(value)) return null;
      const bounds: Record<string, unknown> = {};
      for (const [displayId, rectangle] of Object.entries(value)) {
        if (!displayId.trim()) return null;
        const parsed = parseDesktopRectangle(rectangle);
        if (parsed === null) return null;
        bounds[displayId] = parsed;
      }
      return bounds;
    }
    case "ignoredApps":
      return normalizeIgnoredApps(value);
    case "shortcuts": {
      if (!isRecord(value)) return null;
      const shortcuts: Record<string, string> = {};
      for (const [name, accelerator] of Object.entries(value)) {
        if (!(DESKTOP_SHORTCUT_FIELDS as readonly string[]).includes(name)) {
          return null;
        }
        if (!isNonEmptyString(accelerator)) return null;
        shortcuts[name] = accelerator;
      }
      return shortcuts;
    }
    default:
      return null;
  }
}

export type DesktopSettingsPatch = Record<string, unknown>;

export function parseDesktopSettingsPatch(
  payload: unknown,
): DesktopSettingsPatch | null {
  if (!isRecord(payload)) return null;
  const patch: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(payload)) {
    if (value === undefined) return null;
    if (!(DESKTOP_SETTING_FIELDS as readonly string[]).includes(field)) {
      return null;
    }
    const normalized = parseDesktopSettingValue(field, value);
    if (normalized === null) return null;
    patch[field] = normalized;
  }
  return patch;
}

export function parseDesktopSettingsResponse(
  payload: unknown,
): DesktopSurfaceSettings | null {
  if (!isRecord(payload) || !hasExactKeys(payload, DESKTOP_SETTING_FIELDS)) {
    return null;
  }
  const settings: Record<string, unknown> = {};
  for (const field of DESKTOP_SETTING_FIELDS) {
    const normalized = parseDesktopSettingValue(field, payload[field]);
    if (normalized === null) return null;
    settings[field] = normalized;
  }
  return settings as unknown as DesktopSurfaceSettings;
}

function isHistoryMutation(value: unknown): value is HistoryMutation {
  return (
    isRecord(value) &&
    hasExactKeys(
      value,
      ["revision", "reason", "ids"],
      ["undoToken", "expiresAt", "retentionDroppedIds", "replacement"],
    ) &&
    isFiniteNumber(value.revision) &&
    isEnum(value.reason, MUTATION_REASONS) &&
    Array.isArray(value.ids) &&
    value.ids.every(isNonEmptyString) &&
    (value.undoToken === undefined || isNonEmptyString(value.undoToken)) &&
    (value.expiresAt === undefined || isFiniteNumber(value.expiresAt)) &&
    (value.retentionDroppedIds === undefined ||
      (Array.isArray(value.retentionDroppedIds) &&
        value.retentionDroppedIds.every(isNonEmptyString))) &&
    (value.replacement === undefined ||
      (isRecord(value.replacement) &&
        hasExactKeys(value.replacement, ["from", "to"]) &&
        isNonEmptyString(value.replacement.from) &&
        isNonEmptyString(value.replacement.to)))
  );
}

export function parseMutationResponse(payload: unknown): HistoryMutation | null {
  return isHistoryMutation(payload) ? payload : null;
}

function isHistoryFacets(value: unknown): boolean {
  if (!isRecord(value) || !hasExactKeys(value, ["tabCounts", "languages", "apps", "formats"])) {
    return false;
  }
  if (!isRecord(value.tabCounts)) return false;
  for (const count of Object.values(value.tabCounts)) {
    if (!isFiniteNumber(count)) return false;
  }
  return Array.isArray(value.languages) && value.languages.every(isString) &&
    Array.isArray(value.formats) && value.formats.every((format) => isString(format) && format.length <= 32 && !format.includes("\0")) &&
    Array.isArray(value.apps) && value.apps.every((app) =>
      isRecord(app) && hasExactKeys(app, ["name", "executable"]) &&
      isString(app.name) && app.name.length <= 160 && !app.name.includes("\0") &&
      isString(app.executable) && app.executable.length <= 4096 && !app.executable.includes("\0"));
}

function isSourceContext(value: unknown): boolean {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["domain", "pageTitle"], ["faviconUrl"], true) ||
    !isString(value.domain) ||
    !isString(value.pageTitle)
  ) {
    return false;
  }
  return value.faviconUrl === undefined || isString(value.faviconUrl);
}

function isHistoryCatalogEntry(value: unknown): value is HistoryCatalogEntry {
  if (
    !isRecord(value) ||
    !hasExactKeys(
      value,
      [
        "id",
        "timestamp",
        "type",
        "isPinned",
        "source",
        "preview",
        "hasPayload",
        "thumbnailState",
      ],
      [
        "language",
        "customCategory",
        "exclusiveCategory",
        "sourceContext",
        "thumbnailRetryAt",
        "ocrText",
        "files",
        "sourceApp",
        "snippetTag",
        "positionId",
      ],
      true,
    ) ||
    !isNonEmptyString(value.id) ||
    !isFiniteNumber(value.timestamp) ||
    !isClipboardType(value.type) ||
    !isBoolean(value.isPinned) ||
    !isEnum(value.source, ["extension", "desktop"] as const) ||
    !isString(value.preview) ||
    !isBoolean(value.hasPayload) ||
    !isEnum(value.thumbnailState, THUMBNAIL_STATES)
  ) {
    return false;
  }
  return (
    (value.language === undefined || isString(value.language)) &&
    (value.customCategory === undefined || isString(value.customCategory)) &&
    (value.exclusiveCategory === undefined || isString(value.exclusiveCategory)) &&
    (value.sourceContext === undefined || isSourceContext(value.sourceContext)) &&
    (value.thumbnailRetryAt === undefined || isNonNegativeFinite(value.thumbnailRetryAt)) &&
    (value.ocrText === undefined || (value.type === "image" && isOcrText(value.ocrText))) &&
    // Catalog entries carry no content: file entries are still mandatory for file clips.
    (value.type === "file"
      ? isFileEntries(value.files)
      : value.files === undefined) &&
    (value.sourceApp === undefined || isSourceApp(value.sourceApp)) &&
    // Snippets are text-like clips only (text, code, link).
    (value.snippetTag === undefined ||
      (value.type !== "image" &&
        value.type !== "file" &&
        normalizeSnippetTag(value.snippetTag) === value.snippetTag)) &&
    // Edited clips keep their original list position (equal-timestamp tie-break).
    (value.positionId === undefined || isHistoryPositionId(value.positionId))
  );
}

function isHistoryThumbnail(value: unknown): value is HistoryThumbnail {
  return (
    isRecord(value) &&
    hasExactKeys(value, [
      "id",
      "dataUrl",
      "width",
      "height",
      "format",
      "byteLength",
      "mediaRevision",
    ]) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.dataUrl) &&
    isNonNegativeFinite(value.width) &&
    isNonNegativeFinite(value.height) &&
    isEnum(value.format, ["image/webp", "image/png"] as const) &&
    isNonNegativeFinite(value.byteLength) &&
    isNonNegativeFinite(value.mediaRevision)
  );
}
export function parseHistoryPageResponse(payload: unknown): HistoryPage | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(
      payload,
      ["success", "items", "revision", "token", "hasMore", "reset", "facets"],
      ["stale", "error"],
      true,
    ) ||
    !isBoolean(payload.success) ||
    !Array.isArray(payload.items) ||
    !payload.items.every(isHistoryCatalogEntry) ||
    !isFiniteNumber(payload.revision) ||
    !isFiniteNumber(payload.token) ||
    !isBoolean(payload.hasMore) ||
    !isBoolean(payload.reset) ||
    !isHistoryFacets(payload.facets)
  ) {
    return null;
  }
  if (payload.stale !== undefined && !isBoolean(payload.stale)) return null;
  if (payload.error !== undefined && !isString(payload.error)) return null;
  return payload as unknown as HistoryPage;
}

/** Undefined means malformed; null is the valid "no clip holds this tag" response. */
export function parseSnippetItemResponse(
  payload: unknown,
): ClipboardItem | null | undefined {
  if (payload === null) return null;
  if (
    !isRecord(payload) ||
    !hasExactKeys(
      payload,
      ["id", "timestamp", "type", "content", "isPinned", "source", "snippetTag"],
      [
        "language",
        "searchableText",
        "ocrText",
        "files",
        "sourceApp",
        "customCategory",
        "exclusiveCategory",
        "sourceContext",
        "positionId",
      ],
      true,
    ) ||
    !isNonEmptyString(payload.id) ||
    !isFiniteNumber(payload.timestamp) ||
    !isClipboardType(payload.type) ||
    !isString(payload.content) ||
    !isBoolean(payload.isPinned) ||
    !isEnum(payload.source, ["extension", "desktop"] as const) ||
    !hasValidClipFeatureFields(payload) ||
    (payload.language !== undefined && !isString(payload.language)) ||
    (payload.searchableText !== undefined && !isString(payload.searchableText)) ||
    (payload.customCategory !== undefined && !isString(payload.customCategory)) ||
    (payload.exclusiveCategory !== undefined && !isString(payload.exclusiveCategory)) ||
    (payload.sourceContext !== undefined && !isSourceContext(payload.sourceContext))
  ) {
    return undefined;
  }
  return payload as unknown as ClipboardItem;
}

export function parsePayloadResponse(
  payload: unknown,
): { success: boolean; payload?: HistoryPayload; error?: string } | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(payload, ["success"], ["payload", "error"], true) ||
    !isBoolean(payload.success)
  ) {
    return null;
  }
  if (payload.payload !== undefined && !isHistoryPayload(payload.payload)) {
    return null;
  }
  if (payload.error !== undefined && !isString(payload.error)) return null;
  return payload as { success: boolean; payload?: HistoryPayload; error?: string };
}

export function parseThumbnailResponse(
  payload: unknown,
): {
  success: boolean;
  id: string;
  thumbnail?: HistoryThumbnail;
  state: (typeof THUMBNAIL_STATES)[number];
  error?: string;
} | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(
      payload,
      ["success", "id", "state"],
      ["thumbnail", "error"],
      true,
    ) ||
    !isBoolean(payload.success) ||
    !isNonEmptyString(payload.id) ||
    !isEnum(payload.state, THUMBNAIL_STATES)
  ) {
    return null;
  }
  if (payload.thumbnail !== undefined && !isHistoryThumbnail(payload.thumbnail)) {
    return null;
  }
  if (payload.error !== undefined && !isString(payload.error)) return null;
  return payload as {
    success: boolean;
    id: string;
    thumbnail?: HistoryThumbnail;
    state: (typeof THUMBNAIL_STATES)[number];
    error?: string;
  };

}

function isQuickArmoryEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["id", "timestamp", "type", "preview", "isPinned"], ["slot", "customCategory", "language", "sourceDomain", "mediaRevision", "files", "sourceApp"]) &&
    isNonEmptyString(value.id) &&
    isFiniteNumber(value.timestamp) &&
    isClipboardType(value.type) &&
    isString(value.preview) &&
    isBoolean(value.isPinned) &&
    (value.files === undefined || (value.type === "file" && isFileEntries(value.files))) &&
    (value.slot === undefined || isQuickSlotNumber(value.slot)) &&
    (value.customCategory === undefined || isString(value.customCategory)) &&
    (value.language === undefined || isString(value.language)) &&
    (value.sourceDomain === undefined || isString(value.sourceDomain)) &&
    (value.mediaRevision === undefined || isNonNegativeFinite(value.mediaRevision)) &&
    (value.sourceApp === undefined || isSourceApp(value.sourceApp))
  );
}

export function isQuickSlotView(value: unknown): value is QuickSlotView {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["slot", "item"]) &&
    isQuickSlotNumber(value.slot) &&
    isQuickArmoryEntry(value.item)
  );
}

function isQuickArmoryLane(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasExactKeys(value, ["key", "label", "entries"]) &&
    isNonEmptyString(value.key) &&
    isString(value.label) &&
    Array.isArray(value.entries) &&
    value.entries.length > 0 &&
    value.entries.every(isQuickArmoryEntry)
  );
}

export function parseQuickArmorySessionResponse(
  payload: unknown,
): QuickArmorySession | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(payload, ["mode", "entries", "lanes", "slots", "selectedId"], [], true) ||
    !isArmoryMode(payload.mode) ||
    !Array.isArray(payload.entries) ||
    !payload.entries.every(isQuickArmoryEntry) ||
    !Array.isArray(payload.lanes) ||
    !payload.lanes.every(isQuickArmoryLane) ||
    !Array.isArray(payload.slots) ||
    !payload.slots.every(isQuickSlotView) ||
    !(payload.selectedId === null || isNonEmptyString(payload.selectedId))
  ) {
    return null;
  }
  return payload as unknown as QuickArmorySession;
}

export function parseQuickSlotViewsResponse(payload: unknown): QuickSlotView[] | null {
  if (!Array.isArray(payload)) return null;
  return payload.every(isQuickSlotView) ? (payload as QuickSlotView[]) : null;
}

export function parseQuickSlotMutationResponse(
  payload: unknown,
): { success: boolean; slots: QuickSlotView[]; conflict?: QuickSlotView; error?: string } | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(payload, ["success", "slots"], ["conflict", "error"]) ||
    !isBoolean(payload.success) ||
    !Array.isArray(payload.slots) ||
    !payload.slots.every(isQuickSlotView)
  ) {
    return null;
  }
  if (payload.conflict !== undefined && !isQuickSlotView(payload.conflict)) {
    return null;
  }
  if (payload.error !== undefined && !isString(payload.error)) return null;
  return payload as {
    success: boolean;
    slots: QuickSlotView[];
    conflict?: QuickSlotView;
    error?: string;
  };
}

export function parsePasteResultResponse(payload: unknown): PasteResult | null {
  return parsePasteResult(payload);
}

export function parseCryptoStatusResponse(
  payload: unknown,
): { mode: "plain" | "encrypted"; locked: boolean; keyVersion: number } | null {
  if (
    !isRecord(payload) ||
    !hasExactKeys(payload, ["mode", "locked", "keyVersion"]) ||
    !isEnum(payload.mode, ["plain", "encrypted"] as const) ||
    !isBoolean(payload.locked) ||
    !isFiniteNumber(payload.keyVersion)
  ) {
    return null;
  }
  return {
    mode: payload.mode,
    locked: payload.locked,
    keyVersion: payload.keyVersion,
  };
}

export function parseUnlockResponse(
  payload: unknown,
):
  | { success: true; mode: "plain" | "encrypted"; keyVersion: number }
  | { success: false; error: string }
  | null {
  if (!isRecord(payload) || !("success" in payload) || payload.success === undefined) {
    return null;
  }
  if (payload.success === true) {
    if (
      !hasExactKeys(payload, ["success", "mode", "keyVersion"]) ||
      !isEnum(payload.mode, ["plain", "encrypted"] as const) ||
      !isFiniteNumber(payload.keyVersion)
    ) {
      return null;
    }
    return {
      success: true,
      mode: payload.mode,
      keyVersion: payload.keyVersion,
    };
  }
  if (payload.success === false) {
    if (
      !hasExactKeys(payload, ["success", "error"]) ||
      !isEnum(payload.error, CRYPTO_ERROR_CODES)
    ) {
      return null;
    }
    return { success: false, error: payload.error };
  }
  return null;
}

export function parseBooleanResponse(payload: unknown): boolean | null {
  return typeof payload === "boolean" ? payload : null;
}

export function parseVoidResponse(payload: unknown): undefined | null {
  return payload === undefined ? undefined : null;
}

export function parseSyncStatusResponse(payload: unknown): SurfaceSyncStatus | null {
  return isEnum(payload, SYNC_STATUSES) ? payload : null;
}

/**
 * Main-to-renderer invalidation validators. The main process validates before
 * broadcasting and the preload validates before delivering, so a corrupted or
 * hostile event payload can never reach a renderer listener.
 */
function parseEventType(
  payload: unknown,
  type: string,
  required: readonly string[],
): Record<string, unknown> | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["type", ...required])) return null;
  return payload.type === type ? payload : null;
}

export function parseHistoryInvalidatedEvent(
  payload: unknown,
): { type: "history-invalidated"; revision: number } | null {
  const record = parseEventType(payload, "history-invalidated", ["revision"]);
  if (!record || !isFiniteNumber(record.revision)) return null;
  return { type: "history-invalidated", revision: record.revision };
}

export function parseQuickArmoryInvalidatedEvent(
  payload: unknown,
): { type: "quick-armory-invalidated" } | null {
  const record = parseEventType(payload, "quick-armory-invalidated", []);
  return record ? { type: "quick-armory-invalidated" } : null;
}

export function parseSettingsInvalidatedEvent(
  payload: unknown,
): { type: "settings-invalidated"; namespace: "shared" | "surface" } | null {
  const record = parseEventType(payload, "settings-invalidated", ["namespace"]);
  if (!record || !isEnum(record.namespace, ["shared", "surface"] as const)) {
    return null;
  }
  return {
    type: "settings-invalidated",
    namespace: record.namespace,
  };
}

export function parseLockStateChangedEvent(
  payload: unknown,
): { type: "lock-state-changed"; locked: boolean } | null {
  const record = parseEventType(payload, "lock-state-changed", ["locked"]);
  if (!record || !isBoolean(record.locked)) return null;
  return { type: "lock-state-changed", locked: record.locked };
}

export function parseSyncStatusChangedEvent(
  payload: unknown,
): { type: "sync-status-changed"; status: SurfaceSyncStatus } | null {
  const record = parseEventType(payload, "sync-status-changed", ["status"]);
  if (!record) return null;
  const status = parseSyncStatusResponse(record.status);
  if (status === null) return null;
  return { type: "sync-status-changed", status };
}

export function parseOverlayStateChangedEvent(
  payload: unknown,
): { type: "overlay-state-changed"; state: OverlayState } | null {
  const record = parseEventType(payload, "overlay-state-changed", ["state"]);
  if (!record) return null;
  const state = parseOverlayState(record.state);
  return state ? { type: "overlay-state-changed", state } : null;
}

export function parsePairingChangedEvent(payload: unknown): { type: "pairing-changed" } | null {
  return parseEventType(payload, "pairing-changed", []) ? { type: "pairing-changed" } : null;
}

/** Phase A profile choice; the recovery key itself never leaves the main process. */
export interface ProfileChoiceRequest {
  mode: "plain" | "encrypted";
  passphrase?: string;
  recoveryConfirmation?: string;
}

export function parseProfileChoiceRequest(payload: unknown): ProfileChoiceRequest | null {
  if (!isRecord(payload)) return null;
  if (payload.mode === "plain") return hasExactKeys(payload, ["mode"]) ? { mode: "plain" } : null;
  if (payload.mode !== "encrypted" || !hasExactKeys(payload, ["mode", "passphrase", "recoveryConfirmation"])) return null;
  if (!isString(payload.passphrase) || payload.passphrase.length > MAX_RAW_PASSPHRASE_CHARS) return null;
  if (!isString(payload.recoveryConfirmation) || payload.recoveryConfirmation.length > MAX_RECOVERY_KEY_CHARS) return null;
  return { mode: "encrypted", passphrase: payload.passphrase, recoveryConfirmation: payload.recoveryConfirmation };
}

export type OnboardingPairingStatus = "pending" | "paired" | "postponed";

export interface OnboardingStateResponse {
  active: boolean;
  completedAt: number | null;
  browserPairing: OnboardingPairingStatus;
  profileMode: "plain" | "encrypted";
  launchAtLogin: boolean;
  shortcuts: { toggleTooltip: string; toggleArmory: string; pauseWatcher: string };
  shortcutConflicts: string[];
  directPaste: boolean;
}

const PAIRING_STATUSES = ["pending", "paired", "postponed"] as const;

export function parseOnboardingStateResponse(payload: unknown): OnboardingStateResponse | null {
  if (!isRecord(payload) || !isRecord(payload.shortcuts)) return null;
  const shortcuts = payload.shortcuts;
  if (
    !isBoolean(payload.active) ||
    !(payload.completedAt === null || isNonNegativeFinite(payload.completedAt)) ||
    !isEnum(payload.browserPairing, PAIRING_STATUSES) ||
    !isEnum(payload.profileMode, ["plain", "encrypted"] as const) ||
    !isBoolean(payload.launchAtLogin) ||
    !isString(shortcuts.toggleTooltip) ||
    !isString(shortcuts.toggleArmory) ||
    !isString(shortcuts.pauseWatcher) ||
    !Array.isArray(payload.shortcutConflicts) ||
    !payload.shortcutConflicts.every(isString) ||
    !isBoolean(payload.directPaste)
  ) {
    return null;
  }
  return {
    active: payload.active,
    completedAt: payload.completedAt,
    browserPairing: payload.browserPairing,
    profileMode: payload.profileMode,
    launchAtLogin: payload.launchAtLogin,
    shortcuts: {
      toggleTooltip: shortcuts.toggleTooltip,
      toggleArmory: shortcuts.toggleArmory,
      pauseWatcher: shortcuts.pauseWatcher,
    },
    shortcutConflicts: [...payload.shortcutConflicts],
    directPaste: payload.directPaste,
  };
}

/** Finishing Phase B: browser paired, or explicitly postponed. */
export function parseOnboardingCompleteRequest(payload: unknown): { browserPairing: "paired" | "postponed" } | null {
  if (!isRecord(payload) || !hasExactKeys(payload, ["browserPairing"])) return null;
  return isEnum(payload.browserPairing, ["paired", "postponed"] as const) ? { browserPairing: payload.browserPairing } : null;
}
