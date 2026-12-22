import type { CategoryRule } from "./types";
import { isRecord } from "./type-guards";

const CATEGORY_TARGETS: readonly CategoryRule["targetCategory"][] = [
  "text",
  "image",
  "link",
  "code",
  "custom",
];

const VALID_REGEX_FLAGS = /^[dgimsuy]*$/;

export function categoryRulePatternError(regex: string, flags: string): "regex" | "flags" | null {
  if (!VALID_REGEX_FLAGS.test(flags)) return "flags";
  try {
    new RegExp(regex, flags);
    return null;
  } catch {
    return new Set(flags).size !== flags.length ? "flags" : "regex";
  }
}

/**
 * Validates a persisted or synced category rule field by field. Returns
 * `null` for missing identifiers, unknown target categories, invalid regex
 * sources/flags, or a custom target without a custom category name.
 */
export function parseCategoryRule(value: unknown): CategoryRule | null {
  if (!isRecord(value)) return null;

  const candidate = value;
  if (typeof candidate.id !== "string" || !candidate.id.trim()) return null;
  if (typeof candidate.name !== "string" || !candidate.name.trim()) return null;
  if (typeof candidate.regex !== "string" || !candidate.regex) return null;
  if (typeof candidate.flags !== "string") return null;
  if (!isCategoryTarget(candidate.targetCategory)) return null;
  if (typeof candidate.exclusive !== "boolean") return null;

  let customCategoryName: string | undefined;
  if (candidate.targetCategory === "custom") {
    if (
      typeof candidate.customCategoryName !== "string" ||
      !candidate.customCategoryName.trim()
    ) {
      return null;
    }
    customCategoryName = candidate.customCategoryName;
  } else if (candidate.customCategoryName !== undefined) {
    if (typeof candidate.customCategoryName !== "string") return null;
    customCategoryName = candidate.customCategoryName;
  }

  if (categoryRulePatternError(candidate.regex, candidate.flags)) return null;

  return {
    id: candidate.id,
    name: candidate.name,
    regex: candidate.regex,
    flags: candidate.flags,
    targetCategory: candidate.targetCategory,
    customCategoryName,
    exclusive: candidate.exclusive,
  };
}

/**
 * Returns the category label a rule contributes to history, normalized for
 * whitespace and safe for values loaded from untrusted persisted settings.
 */
export function normalizeCategoryRuleName(rule: unknown): string {
  if (!isRecord(rule)) return "";

  const candidate = rule;
  const customName =
    candidate.targetCategory === "custom" &&
    typeof candidate.customCategoryName === "string"
      ? candidate.customCategoryName.trim()
      : "";
  if (customName) return customName;

  return typeof candidate.name === "string" ? candidate.name.trim() : "";
}

function isCategoryTarget(
  value: unknown,
): value is CategoryRule["targetCategory"] {
  return CATEGORY_TARGETS.some((target) => target === value);
}
