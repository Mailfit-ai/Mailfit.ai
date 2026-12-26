import * as M from "../messages.js";
import { ATTRIBUTE_LABELS, EXAMPLE_ATTRIBUTE_LABELS, VALUE_LABELS } from "../attributes.js";

// Server texts shown to the user, table by table. The French of shared/messages.ts (and of
// shared/attributes.ts) is the reference structure; every other language has a shared/i18n/<language>.ts file
// shaped as ServerTexts. A table added here must be added in every language (npm run check-i18n).
export const SERVER_TABLES = {
  ERR: M.ERR,
  CONNECTION_ERRORS: M.CONNECTION_ERRORS,
  PAUSE_REASONS: M.PAUSE_REASONS,
  CHECK_TEXT: M.CHECK_TEXT,
  TIMING_REASONS: M.TIMING_REASONS,
  CONNECTOR_TEXT: M.CONNECTOR_TEXT,
  CONNECTION_REASONS: M.CONNECTION_REASONS,
  SOURCE_ERRORS: M.SOURCE_ERRORS,
  IMAGE_ERRORS: M.IMAGE_ERRORS,
  INTEREST_TEXT: M.INTEREST_TEXT,
  ACCOUNT_ERR: M.ACCOUNT_ERR,
  AUTH_ERRORS: M.AUTH_ERRORS,
  BILLING_ERR: M.BILLING_ERR,
  GRAPH_TEXT: M.GRAPH_TEXT,
  PROVIDER_HTTP: M.PROVIDER_HTTP,
  FIELD_NAMES: M.FIELD_NAMES,
  EXTRA_ERR: M.EXTRA_ERR,
  SITE_READ_TEXT: M.SITE_READ_TEXT,
  RULE_TEXT: M.RULE_TEXT,
  HOLDOUT_TEXT: M.HOLDOUT_TEXT,
  AXES_TEXT: M.AXES_TEXT,
  BRAND_TEXT: M.BRAND_TEXT,
  CATEGORY_TEXT: M.CATEGORY_TEXT,
  ENRICH_TEXT: M.ENRICH_TEXT,
  ATTRIBUTE_LABELS,
  EXAMPLE_ATTRIBUTE_LABELS,
  VALUE_LABELS,
  // API and MCP: errors and response texts of /v1 (language from Accept-Language or x-mailfit-locale).
  API_ERR: M.API_ERR,
  API_TEXT: M.API_TEXT,
  // Workflows and transactional emails.
  AUTOMATION_ERR: M.AUTOMATION_ERR,
  AUTOMATION_TEXT: M.AUTOMATION_TEXT,
  // Self-hosted edition.
  EDITION_TEXT: M.EDITION_TEXT,
};

// Same shape, any strings (the French tables are declared `as const`).
type Widen<T> = T extends string
  ? string
  : T extends (...args: infer A) => infer R
    ? (...args: A) => R
    : T extends readonly (infer U)[]
      ? Widen<U>[]
      : { -readonly [K in keyof T]: Widen<T[K]> };

type ServerTables = Widen<typeof SERVER_TABLES>;
type UnsubTexts = (typeof M.UNSUB_PAGES)[string];

export interface ServerTexts {
  // Error and text tables, same keys as French.
  tables: ServerTables;
  // Product emails (verification, invitation, password, send alerts).
  emails: M.ProductEmailDictionary;
  // Public unsubscribe page.
  unsub: UnsubTexts;
  // Required mention of the free plan at the bottom of emails ({product}).
  productBadge: string;
}
