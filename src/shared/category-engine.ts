import type { CategoryRule, ClipboardType } from "./types";
import { detectLanguage } from "./code-detector";
import { normalizeCategoryRuleName } from "./category-rule";

const URL_REGEX = /^(https?:\/\/|www\.)[^\s/$.?#].[^\s]*$/i;
const BASE64_IMAGE_REGEX =
  /^data:image\/(png|jpg|jpeg|gif|webp|svg\+xml);base64,/i;

export function identifyCategory(
  content: string,
  rules: readonly CategoryRule[] = [],
): {
  type: ClipboardType;
  language?: string;
  customCategory?: string;
  exclusiveCategory?: string;
} {
  if (!content) return { type: "text" };

  // 1. Check custom rules first (first match wins). Settings are persisted
  // externally, so guard malformed values before reading rule fields.
  const safeRules = Array.isArray(rules) ? rules : [];
  for (const rule of safeRules) {
    if (!rule || typeof rule !== "object") continue;
    const categoryName = normalizeCategoryRuleName(rule);
    if (!categoryName || typeof rule.regex !== "string") continue;

    try {
      const regex = new RegExp(
        rule.regex,
        typeof rule.flags === "string" ? rule.flags : "",
      );
      if (regex.test(content)) {
        const baseType =
          rule.targetCategory === "custom" ? "text" : rule.targetCategory;
        if (
          baseType !== "text" &&
          baseType !== "image" &&
          baseType !== "link" &&
          baseType !== "code"
        ) {
          continue;
        }

        return {
          type: baseType,
          customCategory: categoryName,
          exclusiveCategory: rule.exclusive ? categoryName : undefined,
        };
      }
    } catch {
      // Invalid user-defined regex rules are ignored so default detection can continue.
    }
  }

  // 2. Check for Images (Base64)
  if (BASE64_IMAGE_REGEX.test(content)) {
    return { type: "image" };
  }

  // 3. Check for Links
  if (URL_REGEX.test(content.trim())) {
    return { type: "link" };
  }

  // 4. Check for Code
  const language = detectLanguage(content);
  if (language && language !== "text") {
    return { type: "code", language };
  }

  // 5. Default to Text
  return { type: "text" };
}
