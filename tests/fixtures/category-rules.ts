import type { CategoryRule } from "../../src/shared/types";

export const ERROR_CATEGORY_RULE: CategoryRule = {
  id: "errors",
  name: "Errors",
  regex: "^ERROR:",
  flags: "i",
  targetCategory: "custom",
  customCategoryName: "Errors",
  exclusive: true,
};

export const TICKET_CATEGORY_RULE: CategoryRule = {
  id: "tickets",
  name: "Tickets",
  regex: "\\bTKT-\\d{4,6}\\b",
  flags: "i",
  targetCategory: "custom",
  customCategoryName: "Tickets",
  exclusive: false,
};

export const CATEGORY_RULE_FIXTURES = [
  ERROR_CATEGORY_RULE,
  TICKET_CATEGORY_RULE,
] as const;
