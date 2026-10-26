import Fuse from "fuse.js";
import type { FuseResultMatch } from "fuse.js";
import type { CategoryRule, ClipboardItem, ClipboardType } from "./types";
import { normalizeCategoryRuleName } from "./category-rule";
import { detectColor } from "./color-detector";
import { normalizeExecutableIdentity, normalizeFileFormat } from "./executable-identity";

export type HistoryCategory = "all" | ClipboardType | string;
export type HistoryCategorySubject = Pick<ClipboardItem, "type" | "customCategory" | "exclusiveCategory"> & {
  content?: string;
  preview?: string;
};
export type HistoryDateFilter = "today" | "7d" | "30d" | "all";
export type HistoryPinFilter = "all" | "pinned" | "unpinned";
export type HistorySourceFilter = "all" | "extension" | "desktop";
export type HistoryTextField = "content" | "pageTitle" | "domain" | "language";

export interface HistoryFilters {
  date: HistoryDateFilter;
  pin: HistoryPinFilter;
  source: HistorySourceFilter;
  language: string;
  app: string;
  format: string;
}

export interface HistoryTextMatch {
  indices: [number, number][];
}

export type HistoryItemHighlights = Partial<Record<HistoryTextField, HistoryTextMatch>>;

export interface HistorySearchResult {
  items: ClipboardItem[];
  matchesByItemId: Record<string, HistoryItemHighlights>;
}

export interface HighlightedTextPart {
  text: string;
  highlighted: boolean;
}

export const DEFAULT_HISTORY_FILTERS: HistoryFilters = {
  date: "all",
  pin: "all",
  source: "all",
  language: "",
  app: "",
  format: "",
};

export interface HistoryCategoryDefinition {
  name: ClipboardType | "all";
  label: string;
  icon: string;
  colorVar: string;
}

export const HISTORY_CATEGORIES: readonly HistoryCategoryDefinition[] = [
  { name: "all", label: "Tutti", icon: "apps", colorVar: "--cb-text-muted" },
  { name: "text", label: "Testo", icon: "notes", colorVar: "--cb-text-muted" },
  { name: "link", label: "Link", icon: "link", colorVar: "--cb-accent" },
  { name: "code", label: "Codice", icon: "code", colorVar: "--cb-primary" },
  { name: "image", label: "Immagini", icon: "image", colorVar: "--cb-secondary" },
  { name: "file", label: "File", icon: "file", colorVar: "--cb-text-muted" },
] as const;

/** Singular badge label of one clip (tabs use the plural category labels). */
export const CLIP_TYPE_LABELS: Record<ClipboardType, string> = {
  text: "Testo",
  link: "Link",
  code: "Codice",
  image: "Immagine",
  file: "File",
};

export interface HistoryTabDefinition {
  name: HistoryCategory;
  label: string;
  icon: string;
  colorVar: string;
}
export const COLOR_CATEGORY: HistoryTabDefinition = {
  name: "color", label: "Colori", icon: "palette", colorVar: "--cb-primary",
};

export function createHistoryTabs(
  categoryRules: readonly CategoryRule[] = [],
  { colorCategory = false, counts }: { colorCategory?: boolean; counts?: Readonly<Record<string, number>> } = {},
): HistoryTabDefinition[] {
  const tabs: HistoryTabDefinition[] = HISTORY_CATEGORIES.map((category) => ({
    ...category,
  }));
  if (colorCategory) tabs.push({ ...COLOR_CATEGORY });
  const names = new Set<HistoryCategory>(tabs.map((tab) => tab.name));

  const safeRules = Array.isArray(categoryRules) ? categoryRules : [];
  for (const rule of safeRules) {
    const name = normalizeCategoryRuleName(rule);
    if (!name || names.has(name)) continue;

    tabs.push({
      name,
      label: name,
      icon: "category",
      colorVar: "--cb-text-muted",
    });
    names.add(name);
  }

  return counts ? tabs.filter(tab => tab.name === "all" || tab.icon === "category" || (counts[tab.name] ?? 0) > 0) : tabs;
}

export const HISTORY_ACTIONS = {
  copy: { label: "Copia negli appunti" },
  paste: { label: "Incolla" },
  armory: { label: "Assegna a Quick Armory" },
  pin: { label: "Fissa in alto", activeLabel: "Rimuovi fissaggio" },
  delete: { label: "Elimina" },
  openLink: { label: "Apri link" },
} as const;

export function matchesHistoryCategory(
  item: HistoryCategorySubject,
  category: HistoryCategory,
): boolean {
  if (category === "all") return !item.exclusiveCategory;
  if (item.exclusiveCategory) return item.exclusiveCategory === category;
  if (item.type === category || item.customCategory === category) return true;
  if (category === "color") {
    const content = item.content ?? item.preview ?? "";
    return item.type === "text" && detectColor(content) !== null;
  }
  return false;
}

export function matchesHistoryQuery(
  item: ClipboardItem,
  query: string,
): boolean {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return true;
  return getHistorySearchFields(item).some((value) =>
    value.toLocaleLowerCase().includes(normalizedQuery),
  );
}

export function sortHistoryItems(
  items: readonly ClipboardItem[],
): ClipboardItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      if (a.item.isPinned !== b.item.isPinned) return a.item.isPinned ? -1 : 1;
      return b.item.timestamp - a.item.timestamp || a.index - b.index;
    })
    .map(({ item }) => item);
}

export interface HistoryViewModel {
  sortedItems: ClipboardItem[];
  buckets: Map<HistoryCategory, ClipboardItem[]>;
}

export function createHistoryViewModel(
  items: readonly ClipboardItem[],
): HistoryViewModel {
  const sortedItems = sortHistoryItems(items);
  const buckets = new Map<HistoryCategory, ClipboardItem[]>();

  for (const item of sortedItems) {
    if (!item.exclusiveCategory) {
      addToBucket(buckets, "all", item);
      addToBucket(buckets, item.type, item);
      if (item.customCategory) addToBucket(buckets, item.customCategory, item);
      if (matchesHistoryCategory(item, "color")) addToBucket(buckets, "color", item);
    } else {
      addToBucket(buckets, item.exclusiveCategory, item);
    }
  }

  return { sortedItems, buckets };
}

export function selectHistoryItemsFromModel(
  model: HistoryViewModel,
  category: HistoryCategory = "all",
  query = "",
  filters: Partial<HistoryFilters> = {},
): ClipboardItem[] {
  return selectHistoryItemsWithMetaFromModel(model, category, query, filters).items;
}

export function selectHistoryItemsWithMetaFromModel(
  model: HistoryViewModel,
  category: HistoryCategory = "all",
  query = "",
  filters: Partial<HistoryFilters> = {},
  now = Date.now(),
): HistorySearchResult {
  const source = model.buckets.get(category) || [];
  const activeFilters = normalizeHistoryFilters(filters);
  const filtered = hasActiveHistoryFilters(activeFilters)
    ? source.filter((item) => matchesHistoryFilters(item, activeFilters, now))
    : source;
  const normalizedQuery = query.trim();
  if (!normalizedQuery) {
    return {
      items: filtered,
      matchesByItemId: {},
    };
  }

  const originalIndexes = new Map(filtered.map((item, index) => [item.id, index]));
  const fuse = new Fuse(filtered, {
    includeMatches: true,
    includeScore: true,
    ignoreLocation: true,
    minMatchCharLength: 2,
    threshold: 0.5,
    keys: [
      { name: "content", weight: 0.45 },
      { name: "searchableText", weight: 0.25 },
      { name: "sourceContext.pageTitle", weight: 0.12 },
      { name: "sourceContext.domain", weight: 0.1 },
      { name: "language", weight: 0.04 },
      { name: "type", weight: 0.02 },
      { name: "source", weight: 0.01 },
      { name: "customCategory", weight: 0.01 },
      { name: "exclusiveCategory", weight: 0.01 },
      { name: "ocrText", weight: 0.25 },
      { name: "sourceApp.name", weight: 0.1 },
      { name: "sourceApp.windowTitle", weight: 0.1 },
      { name: "files.name", weight: 0.1 },
      { name: "files.preview.text", weight: 0.1 },
      { name: "snippetTag", weight: 0.1 },
    ],
  });

  const results = fuse.search(normalizedQuery).sort((left, right) => {
    const scoreDelta = (left.score ?? 0) - (right.score ?? 0);
    if (Math.abs(scoreDelta) > 0.001) return scoreDelta;
    if (left.item.isPinned !== right.item.isPinned) {
      return left.item.isPinned ? -1 : 1;
    }
    return (
      right.item.timestamp - left.item.timestamp ||
      (originalIndexes.get(left.item.id) ?? 0) -
        (originalIndexes.get(right.item.id) ?? 0)
    );
  });

  return {
    items: results.map((result) => result.item),
    matchesByItemId: Object.fromEntries(
      results.map((result) => [
        result.item.id,
        createHistoryHighlights(result.matches || []),
      ]),
    ),
  };
}

export function selectHistoryItems(
  items: readonly ClipboardItem[],
  category: HistoryCategory = "all",
  query = "",
  filters: Partial<HistoryFilters> = {},
): ClipboardItem[] {
  return selectHistoryItemsFromModel(
    createHistoryViewModel(items),
    category,
    query,
    filters,
  );
}

export function getHistoryCategoryDefinition(
  type: ClipboardType,
): HistoryCategoryDefinition {
  return (
    HISTORY_CATEGORIES.find((category) => category.name === type) ??
    HISTORY_CATEGORIES[1]
  );
}

export function createHistoryTabCounts(
  model: HistoryViewModel,
  categories: readonly HistoryCategory[] = HISTORY_CATEGORIES.map(({ name }) => name),
  filters: Partial<HistoryFilters> = {},
  now = Date.now(),
): Record<string, number> {
  const activeFilters = normalizeHistoryFilters(filters);
  return Object.fromEntries(
    categories.map((category) => [
      category,
      (model.buckets.get(category) || []).filter((item) =>
        matchesHistoryFilters(item, activeFilters, now),
      ).length,
    ]),
  );
}

export function createHighlightedTextParts(
  text: string,
  match?: HistoryTextMatch,
  fallbackQuery = "",
): HighlightedTextPart[] {
  const ranges = normalizeHighlightRanges(
    match?.indices || findFallbackRanges(text, fallbackQuery),
    text.length,
  );
  if (ranges.length === 0) return [{ text, highlighted: false }];

  const parts: HighlightedTextPart[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) {
      parts.push({ text: text.slice(cursor, start), highlighted: false });
    }
    parts.push({ text: text.slice(start, end + 1), highlighted: true });
    cursor = end + 1;
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor), highlighted: false });
  }
  return parts;
}

export function formatSourceContext(item: ClipboardItem): string {
  const domain = item.sourceContext?.domain?.trim();
  const pageTitle = item.sourceContext?.pageTitle?.trim();
  if (pageTitle && domain) return `${pageTitle} \u00b7 ${domain}`;
  return domain || pageTitle || "";
}

function addToBucket(
  buckets: Map<HistoryCategory, ClipboardItem[]>,
  category: HistoryCategory,
  item: ClipboardItem,
) {
  const bucket = buckets.get(category);
  if (bucket) {
    bucket.push(item);
  } else {
    buckets.set(category, [item]);
  }
}

/** Rendering, preview loading, and virtualization must agree on image-file rows. */
export function hasHistoryThumbnail(item: Pick<ClipboardItem, "type" | "files">): boolean {
  return item.type === "image" || Boolean(item.type === "file" && item.files?.some((file) => file.preview?.kind === "image"));
}

const FILE_SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"];
const FILE_SIZE_FORMAT = new Intl.NumberFormat("it-IT", { maximumFractionDigits: 1 });
export function formatFileSize(bytes: number): string {
  const index = bytes ? Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), FILE_SIZE_UNITS.length - 1) : 0;
  return `${FILE_SIZE_FORMAT.format(bytes / 1024 ** index)} ${FILE_SIZE_UNITS[index]}`;
}

export function normalizeHistoryFilters(filters: Partial<HistoryFilters>): HistoryFilters {
  return {
    ...DEFAULT_HISTORY_FILTERS,
    ...filters,
    language: filters.language?.trim() || "",
    app: normalizeExecutableIdentity(filters.app || ""),
    format: normalizeFileFormat(filters.format || ""),
  };
}

export function matchesHistoryFilters(
  item: ClipboardItem,
  filters: HistoryFilters,
  now: number,
): boolean {
  if (filters.pin === "pinned" && !item.isPinned) return false;
  if (filters.pin === "unpinned" && item.isPinned) return false;
  if (filters.source !== "all" && item.source !== filters.source) return false;
  if (filters.language && item.language !== filters.language) return false;
  if (filters.app && normalizeExecutableIdentity(item.sourceApp?.executable || "") !== filters.app) return false;
  if (filters.format && (item.type !== "file" || !item.files?.some((file) => normalizeFileFormat(file.extension) === filters.format))) return false;
  if (filters.date === "all") return true;

  const start = getDateFilterStart(filters.date, now);
  return item.timestamp >= start;
}

function hasActiveHistoryFilters(filters: HistoryFilters): boolean {
  return (
    filters.date !== DEFAULT_HISTORY_FILTERS.date ||
    filters.pin !== DEFAULT_HISTORY_FILTERS.pin ||
    filters.source !== DEFAULT_HISTORY_FILTERS.source ||
    Boolean(filters.language || filters.app || filters.format)
  );
}

function getDateFilterStart(filter: HistoryDateFilter, now: number): number {
  if (filter === "today") {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return start.getTime();
  }
  const days = filter === "7d" ? 7 : 30;
  return now - days * 24 * 60 * 60 * 1000;
}

function getHistorySearchFields(item: ClipboardItem): string[] {
  return [
    item.content,
    item.searchableText || "",
    item.sourceContext?.pageTitle || "",
    item.sourceContext?.domain || "",
    item.language || "",
    item.type,
    item.customCategory || "",
    item.exclusiveCategory || "",
    item.ocrText || "",
    item.sourceApp?.name || "",
    item.sourceApp?.windowTitle || "",
    item.snippetTag || "",
    ...(item.files?.flatMap((file) => [file.name, file.extension, file.preview?.text || ""]) || []),
    item.source,
  ].filter(Boolean);
}

function createHistoryHighlights(
  matches: readonly FuseResultMatch[],
): HistoryItemHighlights {
  const highlights: HistoryItemHighlights = {};
  for (const match of matches) {
    const field = mapFuseKeyToTextField(match.key);
    if (!field || !match.indices.length) continue;
    highlights[field] = { indices: match.indices as [number, number][] };
  }
  return highlights;
}

function mapFuseKeyToTextField(key?: string): HistoryTextField | undefined {
  if (key === "content") return "content";
  if (key === "sourceContext.pageTitle") return "pageTitle";
  if (key === "sourceContext.domain") return "domain";
  if (key === "language") return "language";
  return undefined;
}

function findFallbackRanges(text: string, query: string): [number, number][] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return [];
  const normalizedText = text.toLocaleLowerCase();
  const start = normalizedText.indexOf(normalizedQuery);
  return start === -1 ? [] : [[start, start + normalizedQuery.length - 1]];
}

function normalizeHighlightRanges(
  ranges: readonly [number, number][],
  textLength: number,
): [number, number][] {
  return ranges
    .map(([start, end]) => [
      Math.max(0, Math.min(start, textLength - 1)),
      Math.max(0, Math.min(end, textLength - 1)),
    ] as [number, number])
    .filter(([start, end]) => start <= end && textLength > 0)
    .sort((left, right) => left[0] - right[0])
    .reduce<[number, number][]>((merged, range) => {
      const previous = merged[merged.length - 1];
      if (previous && range[0] <= previous[1] + 1) {
        previous[1] = Math.max(previous[1], range[1]);
      } else {
        merged.push([...range]);
      }
      return merged;
    }, []);
}
