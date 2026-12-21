// Placeholders written {name} in a text (messages of shared/messages.ts, templates).

// Every {name} replaced by its value; an unknown name gives an empty text.
export const fillPlaceholders = (template: string, vars: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));

// Only the known names are replaced; an unknown {name} stays as written (templates of product emails, rule labels).
export const fillKnownPlaceholders = (template: string, vars: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
