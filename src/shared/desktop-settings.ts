import type { QuickPasteShortcutAction } from "./quick-paste";
import { normalizeExecutableIdentity } from "./executable-identity";
import { isArmoryMode, type ArmoryMode } from "./quick-armory";
import { parseDesktopRectangle, type DesktopRectangle } from "./paste-contracts";
import {
  DEFAULT_USER_SETTINGS,
  isArmorySize,
  isHistoryDateFormat,
  isHistoryDensity,
  isMultiPasteSeparator,
  normalizeArmoryHistoryLimit,
} from "./data-contracts";
import type {
  ArmorySize,
  CategoryRule,
  HistoryDateFormat,
  HistoryDensity,
  UserSettings,
} from "./types";
import { isRecord } from "./type-guards";
import { isThemeName, type ThemeName } from "../themes";
import { parseCategoryRule } from "./category-rule";
import {
  compareHybridLogicalClock,
  parseHybridLogicalClock,
  type HybridLogicalClock,
} from "./sync-contracts";

/**
 * Settings that sync between browser and desktop. Sync conflict rule 7
 * merges these per field; rule 8 keeps every surface-local setting out of
 * sync operations.
 */
export interface SharedSettings {
  historyLimit: number;
  retentionDays: number;
  tooltipDensity: HistoryDensity;
  themeName: ThemeName;
  categoryRules: CategoryRule[];
  armoryMode: ArmoryMode;
  armoryHistoryLimit: number;
  armorySize: ArmorySize;
  dateFormat: HistoryDateFormat;
  showAbsoluteDateInDetail: boolean;
  linkPreviews: boolean;
  ocrEnabled: boolean;
  colorCategory: boolean;
  multiPasteSeparator: UserSettings["multiPasteSeparator"];
}

/**
 * Shared fields added after the first desktop profile schema. Persisted
 * shared-settings records written before them may omit these fields; loading
 * fills them from the defaults instead of rejecting the generation.
 */
export const LATER_SHARED_SETTING_FIELDS: ReadonlyArray<keyof SharedSettings> = [
  "armorySize",
  "dateFormat",
  "showAbsoluteDateInDetail",
  "linkPreviews",
  "ocrEnabled",
  "colorCategory",
  "multiPasteSeparator",
];
export type TooltipPlacement =
  | "active-monitor-center"
  | "near-caret"
  | "last-position";

export type ArmoryPlacement = "bottom-center" | "near-caret" | "screen-center";

export interface DesktopSurfaceSettings {
  launchAtLogin: boolean;
  watcherPaused: boolean;
  autoPasteEnabled: boolean;
  contextualRanking: boolean;
  pasteDelayMs: number;
  armoryRetainConfirmedItemInClipboard: boolean;
  tooltipPlacement: TooltipPlacement;
  armoryPlacement: ArmoryPlacement;
  tooltipPinned: boolean;
  tooltipBoundsByDisplay: Record<string, DesktopRectangle>;
  ignoredApps: string[];
  shortcuts: Record<QuickPasteShortcutAction, string> & {
    toggleTooltip: string;
    toggleArmory: string;
    pauseWatcher: string;
  };
}

export interface BrowserSurfaceSettings {
  tooltipShowIcon: boolean;
  popupDensity: UserSettings["popupDensity"];
  tooltipOpenOnFocus: boolean;
  tooltipPosition: UserSettings["tooltipPosition"];
  tooltipSize?: UserSettings["tooltipSize"];
  tooltipOffset?: UserSettings["tooltipOffset"];
  tooltipDocked?: boolean;
  /** Browser-local shortcut map (chrome.commands); desktop shortcuts live in DesktopSurfaceSettings. */
  shortcuts: Record<string, string>;
  /** Light/dark/auto mode; only the palette name (`themeName`) is shared. */
  theme: UserSettings["theme"];
  /** Per-surface onboarding progress; each surface completes its own onboarding. */
  onboardingVersion: number;
  snippetsEnabled: boolean;
}

export interface SplitUserSettings {
  shared: SharedSettings;
  browser: BrowserSurfaceSettings;
}

export const DEFAULT_DESKTOP_SETTINGS: Readonly<DesktopSurfaceSettings> = {
  launchAtLogin: true,
  watcherPaused: false,
  autoPasteEnabled: true,
  contextualRanking: false,
  pasteDelayMs: 100,
  armoryRetainConfirmedItemInClipboard: true,
  tooltipPlacement: "active-monitor-center",
  armoryPlacement: "bottom-center",
  tooltipPinned: false,
  tooltipBoundsByDisplay: {},
  ignoredApps: [],
  shortcuts: {
    toggleTooltip: "CommandOrControl+Shift+V",
    toggleArmory: "CommandOrControl+Shift+K",
    pauseWatcher: "CommandOrControl+Shift+P",
    pasteItem1: "Control+Alt+1",
    pasteItem2: "Control+Alt+2",
    pasteItem3: "Control+Alt+3",
    pasteItem4: "Control+Alt+4",
    pasteItem5: "Control+Alt+5",
    pasteItem6: "Control+Alt+6",
    pasteItem7: "Control+Alt+7",
    pasteItem8: "Control+Alt+8",
    pasteItem9: "Control+Alt+9",
  },
};

const TOOLTIP_PLACEMENTS: readonly TooltipPlacement[] = [
  "active-monitor-center",
  "near-caret",
  "last-position",
];

const ARMORY_PLACEMENTS: readonly ArmoryPlacement[] = [
  "bottom-center",
  "near-caret",
  "screen-center",
];

export function createDefaultDesktopSettings(): DesktopSurfaceSettings {
  return createDesktopSettingsCopy(DEFAULT_DESKTOP_SETTINGS);
}

export function normalizeDesktopSettings(
  storedSettings: unknown,
  fallbackSettings: DesktopSurfaceSettings = createDefaultDesktopSettings(),
): DesktopSurfaceSettings {
  if (!isRecord(storedSettings)) {
    return createDesktopSettingsCopy(fallbackSettings);
  }

  const stored = storedSettings as Partial<DesktopSurfaceSettings>;
  const merged = createDesktopSettingsCopy(fallbackSettings);

  merged.launchAtLogin = parseBoolean(stored.launchAtLogin, merged.launchAtLogin);
  merged.watcherPaused = parseBoolean(stored.watcherPaused, merged.watcherPaused);
  merged.autoPasteEnabled = parseBoolean(
    stored.autoPasteEnabled,
    merged.autoPasteEnabled,
  );
  merged.contextualRanking = parseBoolean(stored.contextualRanking, merged.contextualRanking);
  merged.armoryRetainConfirmedItemInClipboard = parseBoolean(
    stored.armoryRetainConfirmedItemInClipboard,
    merged.armoryRetainConfirmedItemInClipboard,
  );
  merged.tooltipPinned = parseBoolean(stored.tooltipPinned, merged.tooltipPinned);
  const ignoredApps = normalizeIgnoredApps(stored.ignoredApps);
  if (ignoredApps) merged.ignoredApps = ignoredApps;

  if (isNonNegativeNumber(stored.pasteDelayMs)) {
    merged.pasteDelayMs = Math.trunc(stored.pasteDelayMs);
  }

  if (isTooltipPlacement(stored.tooltipPlacement)) {
    merged.tooltipPlacement = stored.tooltipPlacement;
  }
  if (isArmoryPlacement(stored.armoryPlacement)) {
    merged.armoryPlacement = stored.armoryPlacement;
  }

  if (isRecord(stored.tooltipBoundsByDisplay)) {
    const bounds: Record<string, DesktopRectangle> = {};
    for (const [displayId, rectangle] of Object.entries(
      stored.tooltipBoundsByDisplay,
    )) {
      if (!displayId.trim()) continue;
      const parsed = parseDesktopRectangle(rectangle);
      if (parsed) bounds[displayId] = parsed;
    }
    merged.tooltipBoundsByDisplay = bounds;
  }

  if (isRecord(stored.shortcuts)) {
    for (const key of Object.keys(merged.shortcuts) as (keyof DesktopSurfaceSettings["shortcuts"])[]) {
      merged.shortcuts[key] = parseShortcut(stored.shortcuts[key], merged.shortcuts[key]);
    }
  }

  return merged;
}

/**
 * Splits the legacy browser `UserSettings` object into the shared namespace
 * (synced between browser and desktop) and the browser surface namespace
 * (never synced). Desktop surface settings never enter this split.
 */
export function splitUserSettings(settings: UserSettings): SplitUserSettings {
  return {
    shared: {
      historyLimit: settings.historyLimit,
      retentionDays: settings.retentionDays,
      tooltipDensity: settings.tooltipDensity,
      themeName: settings.themeName,
      categoryRules: settings.categoryRules.map((rule) => ({ ...rule })),
      armoryMode: settings.armoryMode,
      armoryHistoryLimit: settings.armoryHistoryLimit,
      armorySize: settings.armorySize,
      dateFormat: settings.dateFormat,
      showAbsoluteDateInDetail: settings.showAbsoluteDateInDetail,
      linkPreviews: settings.linkPreviews,
      ocrEnabled: settings.ocrEnabled,
      colorCategory: settings.colorCategory,
      multiPasteSeparator: settings.multiPasteSeparator,
    },
    browser: {
      tooltipShowIcon: settings.tooltipShowIcon,
      popupDensity: settings.popupDensity,
      tooltipOpenOnFocus: settings.tooltipOpenOnFocus,
      tooltipPosition: settings.tooltipPosition,
      tooltipSize: settings.tooltipSize ? { ...settings.tooltipSize } : undefined,
      tooltipOffset: settings.tooltipOffset
        ? { ...settings.tooltipOffset }
        : undefined,
      tooltipDocked: settings.tooltipDocked,
      shortcuts: { ...settings.shortcuts },
      theme: settings.theme,
      onboardingVersion: settings.onboardingVersion,
      snippetsEnabled: settings.snippetsEnabled,
    },
  };
}

/** Maps the pre-split density field only when reading legacy sync operations. */
export function normalizeSharedSettingsSyncPatch(
  patch: unknown,
): Record<string, unknown> | null {
  if (!isRecord(patch)) return null;
  if (!Object.prototype.hasOwnProperty.call(patch, "historyViewDensity"))
    return patch;
  const normalized = { ...patch };
  if (!Object.prototype.hasOwnProperty.call(normalized, "tooltipDensity"))
    normalized.tooltipDensity = normalized.historyViewDensity;
  delete normalized.historyViewDensity;
  return normalized;
}

export interface PersistedSharedDensityMigration {
  sharedSettings: unknown;
  clocks: unknown;
  values: unknown;
  changed: boolean;
  /**
   * Set when a legacy winner left Tooltip density away from the compact start.
   * The caller records `density` as a new operation whose clock exceeds `floor`
   * (the mapped register) and everything it has observed. The legacy operations
   * keep their meaning, so replaying them still ends on that reset.
   */
  reset: { density: HistoryDensity; floor: HybridLogicalClock } | null;
}

const LEGACY_DENSITY_SETTING = "historyViewDensity";
const LEGACY_DENSITY_REGISTER = "setting:historyViewDensity";
const TOOLTIP_DENSITY_REGISTER = "setting:tooltipDensity";

/**
 * Maps density data persisted by the pre-split schema onto the Tooltip density
 * register without changing what its operations said: the legacy value keeps
 * its clock, exactly as replaying the operation log leaves it. Incoming sync
 * operations use normalizeSharedSettingsSyncPatch instead.
 */
export function migratePersistedSharedDensity(
  sharedSettings: unknown,
  clocks: unknown,
  values: unknown,
): PersistedSharedDensityMigration {
  const unchanged: PersistedSharedDensityMigration = {
    sharedSettings,
    clocks,
    values,
    changed: false,
    reset: null,
  };
  const settings = isRecord(sharedSettings) ? sharedSettings : null;
  const clockRecord = isRecord(clocks) ? clocks : null;
  const valueRecord = isRecord(values) ? values : null;
  const has = (record: Record<string, unknown> | null, key: string) =>
    record !== null && Object.prototype.hasOwnProperty.call(record, key);
  const hasLegacySetting = has(settings, LEGACY_DENSITY_SETTING);
  const hasLegacyClock = has(clockRecord, LEGACY_DENSITY_REGISTER);
  const hasLegacyValue = has(valueRecord, LEGACY_DENSITY_REGISTER);
  if (!hasLegacySetting && !hasLegacyClock && !hasLegacyValue) return unchanged;

  const hasTooltipSetting = has(settings, "tooltipDensity");
  const hasTooltipClock = has(clockRecord, TOOLTIP_DENSITY_REGISTER);
  const hasTooltipValue = has(valueRecord, TOOLTIP_DENSITY_REGISTER);
  const legacyClock = hasLegacyClock
    ? parseHybridLogicalClock(clockRecord?.[LEGACY_DENSITY_REGISTER])
    : null;
  const tooltipClock = hasTooltipClock
    ? parseHybridLogicalClock(clockRecord?.[TOOLTIP_DENSITY_REGISTER])
    : null;
  const settingValue = hasLegacySetting
    ? settings?.[LEGACY_DENSITY_SETTING]
    : undefined;
  const registerValue = hasLegacyValue
    ? valueRecord?.[LEGACY_DENSITY_REGISTER]
    : undefined;
  // A generation written before register values keeps the value in the settings.
  const legacyValue = hasLegacyValue ? registerValue : settingValue;

  // Malformed or contradictory legacy data stays in place so strict parsers
  // still reject it instead of this turning corruption into a valid register.
  if (
    !settings ||
    (hasLegacyClock && (!legacyClock || !isHistoryDensity(legacyValue))) ||
    (hasLegacyValue && !hasLegacyClock) ||
    (hasLegacySetting && !isHistoryDensity(settingValue)) ||
    (hasLegacySetting && hasLegacyValue && settingValue !== registerValue) ||
    (hasTooltipClock && !tooltipClock) ||
    (hasTooltipValue &&
      !isHistoryDensity(valueRecord?.[TOOLTIP_DENSITY_REGISTER])) ||
    (hasTooltipSetting && !isHistoryDensity(settings.tooltipDensity))
  ) {
    return unchanged;
  }

  const winner =
    legacyClock &&
    (!tooltipClock || compareHybridLogicalClock(legacyClock, tooltipClock) > 0)
      ? legacyClock
      : null;
  const density = (
    winner
      ? legacyValue
      : hasTooltipSetting
        ? settings.tooltipDensity
        : hasTooltipValue
          ? valueRecord?.[TOOLTIP_DENSITY_REGISTER]
          : DEFAULT_USER_SETTINGS.tooltipDensity
  ) as HistoryDensity;

  const migratedSettings: Record<string, unknown> = { ...settings, tooltipDensity: density };
  delete migratedSettings[LEGACY_DENSITY_SETTING];

  let migratedClocks: unknown = clocks;
  if (clockRecord && hasLegacyClock) {
    const next = { ...clockRecord };
    delete next[LEGACY_DENSITY_REGISTER];
    if (winner) next[TOOLTIP_DENSITY_REGISTER] = winner;
    migratedClocks = next;
  }

  let migratedValues: unknown = values;
  if (valueRecord && (hasLegacyValue || hasLegacyClock)) {
    const next = { ...valueRecord };
    delete next[LEGACY_DENSITY_REGISTER];
    if (winner) next[TOOLTIP_DENSITY_REGISTER] = density;
    migratedValues = next;
  }

  return {
    sharedSettings: migratedSettings,
    clocks: migratedClocks,
    values: migratedValues,
    changed: true,
    reset:
      winner && density !== DEFAULT_USER_SETTINGS.tooltipDensity
        ? { density: DEFAULT_USER_SETTINGS.tooltipDensity, floor: winner }
        : null,
  };
}

/**
 * Per-field merge of a shared-settings patch (sync conflict rule 7). Any
 * field that is missing or fails validation keeps the base value. Returns a
 * new object; the base is never mutated.
 */
export function mergeSharedSettings(
  base: SharedSettings,
  patch: unknown,
): SharedSettings {
  const merged: SharedSettings = {
    ...base,
    categoryRules: base.categoryRules.map((rule) => ({ ...rule })),
  };
  if (!isRecord(patch)) return merged;

  if (isNonNegativeNumber(patch.historyLimit)) {
    merged.historyLimit = Math.trunc(patch.historyLimit);
  }
  if (isNonNegativeNumber(patch.retentionDays)) {
    merged.retentionDays = Math.trunc(patch.retentionDays);
  }
  if (isHistoryDensity(patch.tooltipDensity)) {
    merged.tooltipDensity = patch.tooltipDensity;
  }
  if (isThemeName(patch.themeName)) {
    merged.themeName = patch.themeName;
  }
  if (Array.isArray(patch.categoryRules)) {
    const rules: CategoryRule[] = [];
    let valid = true;
    for (const candidate of patch.categoryRules) {
      const rule = parseCategoryRule(candidate);
      if (!rule) {
        valid = false;
        break;
      }
      rules.push(rule);
    }
    // Atomic per field: a single invalid rule rejects the whole array so a
    // partial ruleset never silently replaces the base one.
    if (valid) merged.categoryRules = rules;
  }
  if (isArmoryMode(patch.armoryMode)) {
    merged.armoryMode = patch.armoryMode;
  }
  if (
    typeof patch.armoryHistoryLimit === "number" &&
    Number.isFinite(patch.armoryHistoryLimit)
  ) {
    merged.armoryHistoryLimit = normalizeArmoryHistoryLimit(
      patch.armoryHistoryLimit,
      base.armoryHistoryLimit,
    );
  }
  if (isArmorySize(patch.armorySize)) {
    merged.armorySize = patch.armorySize;
  }
  if (isHistoryDateFormat(patch.dateFormat)) {
    merged.dateFormat = patch.dateFormat;
  }
  if (typeof patch.showAbsoluteDateInDetail === "boolean") {
    merged.showAbsoluteDateInDetail = patch.showAbsoluteDateInDetail;
  }
  if (typeof patch.linkPreviews === "boolean") {
    merged.linkPreviews = patch.linkPreviews;
  }
  if (typeof patch.ocrEnabled === "boolean") merged.ocrEnabled = patch.ocrEnabled;
  if (typeof patch.colorCategory === "boolean") merged.colorCategory = patch.colorCategory;
  if (isMultiPasteSeparator(patch.multiPasteSeparator)) merged.multiPasteSeparator = patch.multiPasteSeparator;

  return merged;
}

function isTooltipPlacement(value: unknown): value is TooltipPlacement {
  return (
    typeof value === "string" &&
    TOOLTIP_PLACEMENTS.includes(value as TooltipPlacement)
  );
}

function isArmoryPlacement(value: unknown): value is ArmoryPlacement {
  return (
    typeof value === "string" &&
    ARMORY_PLACEMENTS.includes(value as ArmoryPlacement)
  );
}

function createDesktopSettingsCopy(
  settings: Readonly<DesktopSurfaceSettings>,
): DesktopSurfaceSettings {
  const bounds: Record<string, DesktopRectangle> = {};
  for (const [displayId, rectangle] of Object.entries(
    settings.tooltipBoundsByDisplay,
  )) {
    bounds[displayId] = { ...rectangle };
  }
  return {
    ...settings,
    tooltipBoundsByDisplay: bounds,
    ignoredApps: [...settings.ignoredApps],
    shortcuts: { ...settings.shortcuts },
  };
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function parseShortcut(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : fallback;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Executable identities are trimmed and case-folded for OS capture matching. */
export function normalizeIgnoredApps(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > 100 ||
      value.some((entry) => typeof entry !== "string" || !entry.trim() || entry.length > 4_096 || entry.includes("\0"))) return null;
  return [...new Set(value.map(normalizeExecutableIdentity))];
}
