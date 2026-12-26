// Makes text tables (nested objects of strings) language-aware without changing their call sites:
// each leaf becomes a getter that asks `lookup(table, path)` for its translation and keeps the original
// text (French) when the translation is missing. Arrays are leaves (replaced as a whole).
// Used by the server (language of the request) and by the interface (attribute labels).

export type Lookup = (table: string, path: string[]) => unknown;

export function localizeTables(tables: Record<string, object>, lookup: Lookup) {
  for (const [name, table] of Object.entries(tables)) localizeObject(table as Record<string, unknown>, name, [], lookup);
}

function localizeObject(obj: Record<string, unknown>, table: string, path: string[], lookup: Lookup) {
  for (const key of Object.keys(obj)) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc || desc.get) continue;
    const original = desc.value;
    if (typeof original === "function") continue;
    if (original && typeof original === "object" && !Array.isArray(original)) {
      localizeObject(original as Record<string, unknown>, table, [...path, key], lookup);
      continue;
    }
    const at = [...path, key];
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() {
        const v = lookup(table, at);
        return v === undefined || v === null || typeof v !== typeof original ? original : v;
      },
    });
  }
}
