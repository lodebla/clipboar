import type { ArmoryMode } from "./quick-armory";
import type { ThemeName } from "../themes";

export type ClipboardType = 'text' | 'image' | 'link' | 'code' | 'file';

export interface FileEntry {
  path: string;
  name: string;
  size: number;
  extension: string;
  modifiedAt?: number;
  preview?: { kind: 'image' | 'text' | 'none'; text?: string };
}

export interface SourceApp {
  name: string;
  executable: string;
  windowTitle?: string;
}

export type MultiPasteSeparator = 'newline' | 'space' | 'none';

export interface CategoryRule {
  id: string;
  name: string;
  regex: string;
  flags: string;
  targetCategory: 'text' | 'image' | 'link' | 'code' | 'custom';
  customCategoryName?: string;
  exclusive: boolean;
}

export interface ClipboardItem {
  id: string;
  /** Stable original identity for ordering equal-timestamp edits. Internal, not editable by UI. */
  positionId?: string;
  timestamp: number;
  type: ClipboardType;
  content: string;
  language?: string;
  isPinned: boolean;
  source: 'extension' | 'desktop';
  searchableText?: string;
  ocrText?: string;
  files?: FileEntry[];
  sourceApp?: SourceApp;
  snippetTag?: string;
  customCategory?: string;
  exclusiveCategory?: string;
  sourceContext?: {
    domain: string;
    pageTitle: string;
    faviconUrl?: string;
  };
}

export type HistoryDensity = 'compact' | 'detailed' | 'cards';

/** How history timestamps read: "2 minuti fa" or "6 ott 2026, 17:38". */
export type HistoryDateFormat = 'relative' | 'absolute';

/** Quick Armory HUD size: three visible cards, or five larger ones. */
export type ArmorySize = 'standard' | 'large';

export interface UserSettings {
  historyLimit: number;
  retentionDays: number;
  tooltipDensity: HistoryDensity;
  popupDensity: HistoryDensity;
  onboardingVersion: number;
  theme: 'light' | 'dark' | 'auto';
  shortcuts: Record<string, string>;
  themeName: ThemeName;
  tooltipShowIcon: boolean;
  tooltipOpenOnFocus: boolean;
  tooltipPosition: 'above-input' | 'below-input' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'center';
  tooltipSize?: { width: number; height: number };
  tooltipOffset?: { x: number; y: number };
  tooltipDocked?: boolean;
  categoryRules: CategoryRule[];
  armoryMode: ArmoryMode;
  armoryHistoryLimit: number;
  armorySize: ArmorySize;
  dateFormat: HistoryDateFormat;
  /** Detailed rows and previews also show the absolute date next to a relative one. */
  showAbsoluteDateInDetail: boolean;
  /** Opt-in: fetch page title/image of copied links (contacts the linked site). */
  linkPreviews: boolean;
  ocrEnabled: boolean;
  colorCategory: boolean;
  multiPasteSeparator: MultiPasteSeparator;
  snippetsEnabled: boolean;
}

export interface ClipboardHistory {
  version: string;
  items: ClipboardItem[];
  settings: UserSettings;
}
