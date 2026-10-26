import type {
  ArmorySize,
  ClipboardItem,
  HistoryDateFormat,
  HistoryDensity,
  UserSettings,
} from "./types";
import { createSourceContext } from "./source-context";
import { isArmoryMode } from "./quick-armory";
import { isRecord } from "./type-guards";

export { isArmoryMode } from "./quick-armory";

export function isHistoryDensity(value: unknown): value is HistoryDensity {
  return value === "compact" || value === "detailed" || value === "cards";
}

export function isHistoryDateFormat(value: unknown): value is HistoryDateFormat {
  return value === "relative" || value === "absolute";
}

export function isArmorySize(value: unknown): value is ArmorySize {
  return value === "standard" || value === "large";
}

export const DEFAULT_USER_SETTINGS: Readonly<UserSettings> = {
  historyLimit: 0,
  retentionDays: 30,
  tooltipDensity: "compact",
  popupDensity: "detailed",
  onboardingVersion: 0,
  theme: "auto",
  shortcuts: {},
  themeName: "midnight",
  tooltipShowIcon: true,
  tooltipOpenOnFocus: false,
  tooltipPosition: "below-input",
  tooltipSize: { width: 520, height: 520 },
  tooltipOffset: { x: 0, y: 0 },
  tooltipDocked: true,
  categoryRules: [],
  armoryMode: "chronological",
  armoryHistoryLimit: 20,
  armorySize: "standard",
  dateFormat: "relative",
  showAbsoluteDateInDetail: true,
  linkPreviews: false,
  ocrEnabled: true,
  colorCategory: false,
  multiPasteSeparator: "newline",
  snippetsEnabled: true,
};

export function createDefaultUserSettings(): UserSettings {
  return {
    ...DEFAULT_USER_SETTINGS,
    shortcuts: { ...DEFAULT_USER_SETTINGS.shortcuts },
    tooltipSize: DEFAULT_USER_SETTINGS.tooltipSize
      ? { ...DEFAULT_USER_SETTINGS.tooltipSize }
      : undefined,
    tooltipOffset: DEFAULT_USER_SETTINGS.tooltipOffset
      ? { ...DEFAULT_USER_SETTINGS.tooltipOffset }
      : undefined,
    categoryRules: [...DEFAULT_USER_SETTINGS.categoryRules],
  };
}
export function normalizeUserSettings(
  storedSettings: unknown,
  fallbackSettings: UserSettings = createDefaultUserSettings(),
): UserSettings {
  if (!isRecord(storedSettings)) {
    return createSettingsCopy(fallbackSettings);
  }

  const stored = { ...storedSettings } as Partial<UserSettings>;
  delete (stored as Partial<UserSettings> & { historyViewDensity?: unknown })
    .historyViewDensity;
  const merged = {
    ...fallbackSettings,
    ...stored,
  } as UserSettings;

  const legacyDensity = (storedSettings as Record<string, unknown>)
    .historyViewDensity;
  merged.tooltipDensity = isHistoryDensity(stored.tooltipDensity)
    ? stored.tooltipDensity
    : fallbackSettings.tooltipDensity;
  merged.popupDensity = isHistoryDensity(stored.popupDensity)
    ? stored.popupDensity
    : isHistoryDensity(legacyDensity)
      ? legacyDensity
      : fallbackSettings.popupDensity;

  merged.shortcuts = {
    ...fallbackSettings.shortcuts,
    ...(isRecord(stored.shortcuts) ? stored.shortcuts : {}),
  };
  merged.tooltipSize = mergeOptionalPoint(
    fallbackSettings.tooltipSize,
    stored.tooltipSize,
  );
  merged.tooltipOffset = mergeOptionalPoint(
    fallbackSettings.tooltipOffset,
    stored.tooltipOffset,
  );
  merged.categoryRules = Array.isArray(stored.categoryRules)
    ? [...stored.categoryRules]
    : [...fallbackSettings.categoryRules];
  merged.armoryMode = isArmoryMode(stored.armoryMode)
    ? stored.armoryMode
    : fallbackSettings.armoryMode;
  merged.armoryHistoryLimit = normalizeArmoryHistoryLimit(
    stored.armoryHistoryLimit,
    fallbackSettings.armoryHistoryLimit,
  );
  merged.armorySize = isArmorySize(stored.armorySize)
    ? stored.armorySize
    : fallbackSettings.armorySize;
  merged.dateFormat = isHistoryDateFormat(stored.dateFormat)
    ? stored.dateFormat
    : fallbackSettings.dateFormat;
  merged.showAbsoluteDateInDetail =
    typeof stored.showAbsoluteDateInDetail === "boolean"
      ? stored.showAbsoluteDateInDetail
      : fallbackSettings.showAbsoluteDateInDetail;
  merged.linkPreviews =
    typeof stored.linkPreviews === "boolean"
      ? stored.linkPreviews
      : fallbackSettings.linkPreviews;
  merged.ocrEnabled = typeof stored.ocrEnabled === "boolean" ? stored.ocrEnabled : fallbackSettings.ocrEnabled;
  merged.colorCategory = typeof stored.colorCategory === "boolean" ? stored.colorCategory : fallbackSettings.colorCategory;
  merged.snippetsEnabled = typeof stored.snippetsEnabled === "boolean" ? stored.snippetsEnabled : fallbackSettings.snippetsEnabled;
  merged.multiPasteSeparator = isMultiPasteSeparator(stored.multiPasteSeparator)
    ? stored.multiPasteSeparator : fallbackSettings.multiPasteSeparator;

  return merged;
}

export function normalizeClipboardItems(items: unknown): ClipboardItem[] {
  if (!Array.isArray(items)) return [];

  return items
    .filter((item): item is ClipboardItem => isRecord(item))
    .map((item) => ({
      ...item,
      sourceContext: normalizeSourceContext(item.sourceContext),
      positionId: isHistoryPositionId(item.positionId) ? item.positionId : undefined,
      ocrText: item.type === "image" && isOcrText(item.ocrText) ? item.ocrText : undefined,
      files: item.type === "file" && isFileEntries(item.files) ? structuredClone(item.files) : undefined,
      sourceApp: isSourceApp(item.sourceApp) ? { ...item.sourceApp } : undefined,
      snippetTag: item.type !== "image" && item.type !== "file" ? normalizeSnippetTag(item.snippetTag) ?? undefined : undefined,
    }));
}

function createSettingsCopy(settings: UserSettings): UserSettings {
  return {
    ...settings,
    shortcuts: { ...settings.shortcuts },
    tooltipSize: settings.tooltipSize ? { ...settings.tooltipSize } : undefined,
    tooltipOffset: settings.tooltipOffset
      ? { ...settings.tooltipOffset }
      : undefined,
    categoryRules: [...settings.categoryRules],
  };
}

function mergeOptionalPoint<
  T extends { x?: number; y?: number; width?: number; height?: number },
>(fallback: T | undefined, stored: T | undefined): T | undefined {
  if (!stored || typeof stored !== "object") {
    return fallback ? { ...fallback } : undefined;
  }
  return { ...fallback, ...stored } as T;
}

export function normalizeArmoryHistoryLimit(
  value: unknown,
  fallback: number,
): number {
  if (!Number.isFinite(value)) {
    return Number.isFinite(fallback)
      ? Math.min(20, Math.max(1, Math.trunc(fallback)))
      : 20;
  }

  return Math.min(20, Math.max(1, Math.trunc(value as number)));
}

function normalizeSourceContext(
  value: unknown,
): ClipboardItem["sourceContext"] {
  if (!isRecord(value)) return undefined;
  if (typeof value.domain !== "string" || typeof value.pageTitle !== "string")
    return undefined;

  return createSourceContext({
    hostname: value.domain,
    pageTitle: value.pageTitle,
    faviconHref:
      typeof value.faviconUrl === "string" ? value.faviconUrl : undefined,
  });
}

export const CLIP_FIELD_LIMITS = {
  ocrText: 20_000, fileCount: 100, path: 4_096, name: 255, extension: 32,
  filePreview: 4_096, appName: 160, executable: 4_096, windowTitle: 512, snippetTag: 32,
  positionId: 512,
} as const;

export function isClipboardType(value: unknown): value is ClipboardItem["type"] {
  return value === "text" || value === "image" || value === "link" || value === "code" || value === "file";
}

export function isMultiPasteSeparator(value: unknown): value is UserSettings["multiPasteSeparator"] {
  return value === "newline" || value === "space" || value === "none";
}

export function isOcrText(value: unknown): value is string {
  return typeof value === "string" && value.length <= CLIP_FIELD_LIMITS.ocrText;
}

export function normalizeSnippetTag(value: unknown): string | null {
  if (typeof value !== "string" || value.length > CLIP_FIELD_LIMITS.snippetTag) return null;
  const tag = value.toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tag) ? tag : null;
}

function boundedString(value: unknown, max: number, empty = false): value is string {
  return typeof value === "string" && value.length <= max && !value.includes("\0") && (empty || value.trim().length > 0);
}

const SOURCE_APP_FIELDS: Readonly<Record<string, true>> = { name: true, executable: true, windowTitle: true };
const FILE_ENTRY_FIELDS: Readonly<Record<string, true>> = { path: true, name: true, size: true, extension: true, modifiedAt: true, preview: true };

export function isSourceApp(value: unknown): value is NonNullable<ClipboardItem["sourceApp"]> {
  return isRecord(value) && Object.keys(value).every((key) => Object.prototype.hasOwnProperty.call(SOURCE_APP_FIELDS, key)) &&
    boundedString(value.name, CLIP_FIELD_LIMITS.appName) &&
    boundedString(value.executable, CLIP_FIELD_LIMITS.executable) &&
    (value.windowTitle === undefined || boundedString(value.windowTitle, CLIP_FIELD_LIMITS.windowTitle, true));
}

export function isFileEntries(value: unknown): value is NonNullable<ClipboardItem["files"]> {
  return Array.isArray(value) && value.length >= 1 && value.length <= CLIP_FIELD_LIMITS.fileCount &&
    value.every((file) => isRecord(file) &&
      Object.keys(file).every((key) => Object.prototype.hasOwnProperty.call(FILE_ENTRY_FIELDS, key)) &&
      boundedString(file.path, CLIP_FIELD_LIMITS.path) && !/[\r\n]/.test(file.path) &&
      boundedString(file.name, CLIP_FIELD_LIMITS.name) &&
      typeof file.size === "number" && Number.isSafeInteger(file.size) && file.size >= 0 &&
      boundedString(file.extension, CLIP_FIELD_LIMITS.extension, true) &&
      (file.modifiedAt === undefined || (typeof file.modifiedAt === "number" && Number.isFinite(file.modifiedAt) && file.modifiedAt >= 0)) &&
      (file.preview === undefined || (isRecord(file.preview) &&
        Object.keys(file.preview).every((key) => key === "kind" || key === "text") &&
        ["image", "text", "none"].includes(String(file.preview.kind)) &&
        (file.preview.text === undefined || (file.preview.kind === "text" && boundedString(file.preview.text, CLIP_FIELD_LIMITS.filePreview, true))))));
}

/** Strict optional-field boundary reused by storage, sync and IPC parsers. */
export function hasValidClipFeatureFields(value: Record<string, unknown>): boolean {
  if (value.positionId !== undefined && !isHistoryPositionId(value.positionId)) return false;
  return (value.ocrText === undefined || (value.type === "image" && isOcrText(value.ocrText))) &&
    (value.files === undefined || (value.type === "file" && isFileEntries(value.files))) &&
    (value.type !== "file" || (isFileEntries(value.files) && value.content === value.files.map((file) => file.path).join("\n"))) &&
    (value.sourceApp === undefined || isSourceApp(value.sourceApp)) &&
    (value.snippetTag === undefined || (value.type !== "image" && value.type !== "file" && normalizeSnippetTag(value.snippetTag) === value.snippetTag));
}

export function isHistoryPositionId(value: unknown): value is string {
  return boundedString(value, CLIP_FIELD_LIMITS.positionId);
}
