import type { CategoryRule, ClipboardItem } from "../../../src/shared/types";

export const LAST_CUSTOM_CATEGORY = "Custom Category 12 With Long Label";
export const CUSTOM_TAB_CONTENT = "last custom category item";

export const MANY_CUSTOM_RULES: CategoryRule[] = Array.from(
  { length: 12 },
  (_, index) => ({
    id: `overflow-rule-${index + 1}`,
    name: `Overflow Rule ${index + 1}`,
    regex: `overflow-${index + 1}`,
    flags: "i",
    targetCategory: "custom",
    customCategoryName:
      index === 11
        ? LAST_CUSTOM_CATEGORY
        : `Custom Category ${index + 1} With Long Label`,
    exclusive: true,
  }),
);

export const LAST_CUSTOM_ITEM: ClipboardItem = {
  id: "overflow-last-custom-item",
  timestamp: 1_800_000_000_000,
  type: "text",
  content: CUSTOM_TAB_CONTENT,
  isPinned: false,
  source: "extension",
  searchableText: CUSTOM_TAB_CONTENT,
  exclusiveCategory: LAST_CUSTOM_CATEGORY,
};
