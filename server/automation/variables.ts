import { API, AUTOMATION, VARIABLE_TYPES, type VariableType } from "../../shared/config.js";
import { AUTOMATION_ERR } from "../../shared/messages.js";
import { ApiError } from "../api/http.js";
import { findTags } from "../render/merge.js";

// Declared variables of a template: name, type, required or not, example, fallback.
// - At send time: missing required variable = 422; type checked; length capped; value escaped in the HTML
//   (personalize); link = http or https on one of the template's allowed domains; undeclared variable = 422.
// - A variable missing from the call takes the person's trait of the same name, otherwise its fallback.
// - A tag in the text that is not declared, not a person field (AUTOMATION.knownTags), and has no fallback makes
//   the template invalid: it is not sent (never a blank at send time).

export interface VariableDef {
  name: string;
  // Readable name (optional), shown instead of the technical name.
  label?: string;
  type: VariableType;
  required: boolean;
  example: string;
  fallback: string;
  // amount only: ISO 4217 code; absent: AUTOMATION.variables.defaultCurrency.
  currency?: string;
}

const str = (v: unknown, max: number) =>
  (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v))
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, max);

export function parseVariables(raw: unknown, strict = false): VariableDef[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) {
    if (strict) throw new ApiError(400, "variablesInvalid", AUTOMATION_ERR.variablesInvalid.replace("{detail}", "array"));
    return [];
  }
  if (strict && list.length > AUTOMATION.variables.max)
    throw new ApiError(400, "variablesInvalid", AUTOMATION_ERR.variablesInvalid.replace("{detail}", `max ${AUTOMATION.variables.max}`));
  const out: VariableDef[] = [];
  const seen = new Set<string>();
  for (const item of list.slice(0, AUTOMATION.variables.max)) {
    const v = (item ?? {}) as Record<string, unknown>;
    const name = str(v.name, AUTOMATION.variables.nameChars).toLowerCase();
    const type = String(v.type ?? "text") as VariableType;
    if (
      !AUTOMATION.variables.namePattern.test(name) ||
      !(VARIABLE_TYPES as readonly string[]).includes(type) ||
      seen.has(name) ||
      AUTOMATION.knownTags.includes(name)
    ) {
      if (strict) throw new ApiError(400, "variablesInvalid", AUTOMATION_ERR.variablesInvalid.replace("{detail}", name || "name"));
      continue;
    }
    const currency = type === "amount" ? str(v.currency, 3).toUpperCase() : "";
    if (currency && !AUTOMATION.variables.currencyPattern.test(currency) && strict)
      throw new ApiError(400, "variablesInvalid", AUTOMATION_ERR.variablesInvalid.replace("{detail}", `${name}.currency`));
    seen.add(name);
    const label = str(v.label, AUTOMATION.variables.labelChars);
    out.push({
      name,
      ...(label ? { label } : {}),
      type,
      required: v.required === true,
      example: str(v.example, AUTOMATION.variables.textChars),
      fallback: str(v.fallback, AUTOMATION.variables.textChars),
      ...(AUTOMATION.variables.currencyPattern.test(currency) ? { currency } : {}),
    });
  }
  return out;
}

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function validateDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ApiError(400, "domainInvalid", AUTOMATION_ERR.domainInvalid.replace("{domain}", String(raw)));
  const out = new Set<string>();
  for (const d of raw.slice(0, AUTOMATION.variables.allowedDomainsMax)) {
    const v = String(d ?? "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "");
    if (!DOMAIN_RE.test(v)) throw new ApiError(400, "domainInvalid", AUTOMATION_ERR.domainInvalid.replace("{domain}", v.slice(0, 80)));
    out.add(v);
  }
  return [...out];
}

function domainAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allowed.some((d) => h === d || h.endsWith(`.${d}`));
}

// Tags in the text with no declared variable (and no fallback): the template is not ready.
export function unknownTagsOf(versions: { subject: string; content: string; textBody?: string | null }[], defs: VariableDef[]): string[] {
  const declared = new Set(defs.map((d) => d.name));
  const out = new Set<string>();
  for (const v of versions) {
    for (const t of findTags(`${v.subject}\n${v.content}\n${v.textBody ?? ""}`)) {
      if (t.fallback !== null) continue;
      if (declared.has(t.name) || AUTOMATION.knownTags.includes(t.name)) continue;
      out.add(t.name);
    }
  }
  return [...out].sort();
}

// Declared variables of a type other than "link" placed in an address (button, text link, image): rejected
// when the template is saved (only a link-type variable is checked as an address: http or https, allowed
// domain). At send time, such a tag stays neutralized by the renderer (second barrier).
const URL_KEYS = new Set(["url", "href", "buttonUrl"]);
const MD_LINK = /\]\(([^)\s]+)\)/g;
function nonLinkVariablesInLinks(contents: unknown[], defs: VariableDef[]): string[] {
  const notLink = new Set(defs.filter((d) => d.type !== "link").map((d) => d.name));
  if (!notLink.size) return [];
  const out = new Set<string>();
  const scan = (url: string) => {
    for (const t of findTags(url)) if (notLink.has(t.name)) out.add(t.name);
  };
  const walk = (v: unknown, key: string | null) => {
    if (typeof v === "string") {
      if (key && URL_KEYS.has(key)) scan(v);
      for (const m of v.matchAll(MD_LINK)) scan(m[1]);
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, null));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  for (const c of contents) walk(typeof c === "string" ? safeJson(c) : c, null);
  return [...out].sort();
}

const safeJson = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

export function assertNoNonLinkVariableInLinks(contents: unknown[], defs: VariableDef[]) {
  const names = nonLinkVariablesInLinks(contents, defs);
  if (names.length) throw new ApiError(422, "variableNotLink", AUTOMATION_ERR.variableNotLink.replace("{names}", names.join(", ")), { variables: names });
}

function formatValue(def: VariableDef, raw: unknown, allowedDomains: readonly string[], lang: string): string {
  const invalid = () =>
    new ApiError(422, "variableInvalid", AUTOMATION_ERR.variableInvalid.replace("{name}", def.name).replace("{type}", def.type), { variable: def.name });
  if (typeof raw === "object" && raw !== null) throw invalid();
  const s = typeof raw === "string" ? raw : String(raw);
  const max = def.type === "link" ? AUTOMATION.variables.linkChars : AUTOMATION.variables.textChars;
  if (s.length > max)
    throw new ApiError(422, "variableTooLong", AUTOMATION_ERR.variableTooLong.replace("{name}", def.name).replace("{n}", String(max)), { variable: def.name });
  const clean = str(s, max);
  switch (def.type) {
    case "text":
      return clean;
    case "number": {
      const n = typeof raw === "number" ? raw : Number(clean.replace(",", "."));
      if (!Number.isFinite(n) || clean === "") throw invalid();
      return new Intl.NumberFormat(lang).format(n);
    }
    case "amount": {
      const n = typeof raw === "number" ? raw : Number(clean.replace(",", "."));
      if (!Number.isFinite(n) || clean === "") throw invalid();
      return new Intl.NumberFormat(lang, { style: "currency", currency: def.currency || AUTOMATION.variables.defaultCurrency }).format(n);
    }
    case "date": {
      if (!/^\d{4}-\d{2}-\d{2}/.test(clean)) throw invalid();
      const d = new Date(clean);
      if (Number.isNaN(d.getTime())) throw invalid();
      return new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: "UTC" }).format(d);
    }
    case "link": {
      let url: URL;
      try {
        url = new URL(clean);
      } catch {
        throw new ApiError(422, "linkNotAllowed", AUTOMATION_ERR.linkNotAllowed.replace("{name}", def.name), { variable: def.name });
      }
      if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || !domainAllowed(url.hostname, allowedDomains))
        throw new ApiError(422, "linkNotAllowed", AUTOMATION_ERR.linkNotAllowed.replace("{name}", def.name), { variable: def.name });
      return url.toString();
    }
  }
}

// Variable values for a send (not escaped: personalize escapes them in the HTML).
export function resolveVariables(
  defs: VariableDef[],
  input: Record<string, unknown>,
  allowedDomains: readonly string[],
  lang: string,
  attrs: Record<string, unknown> = {},
): Record<string, string> {
  const entries = Object.entries(input ?? {});
  if (entries.length > API.variablesPerSend)
    throw new ApiError(400, "variablesInvalid", AUTOMATION_ERR.variablesInvalid.replace("{detail}", `max ${API.variablesPerSend}`));
  const byName = new Map(defs.map((d) => [d.name, d]));
  for (const [k] of entries)
    if (!byName.has(k.toLowerCase()))
      throw new ApiError(422, "variableUnknown", AUTOMATION_ERR.variableUnknown.replace("{name}", k.slice(0, 40)), { variable: k.slice(0, 40) });
  const given = new Map(entries.map(([k, v]) => [k.toLowerCase(), v]));
  const out: Record<string, string> = {};
  for (const def of defs) {
    let raw = given.get(def.name);
    if (raw === undefined || raw === null || raw === "") raw = attrs[def.name] as unknown;
    if (raw === undefined || raw === null || raw === "") {
      if (def.required) throw new ApiError(422, "variableMissing", AUTOMATION_ERR.variableMissing.replace("{name}", def.name), { variable: def.name });
      // Fallback: text written by the team, inserted as is (escaped in the HTML like any value).
      if (def.fallback) out[def.name] = def.fallback;
      continue;
    }
    out[def.name] = formatValue(def, raw, allowedDomains, lang);
  }
  return out;
}

// Link-type variables used as an address (button, text link, image): the renderer only accepts an http(s)
// address, so a tag there would become "#". The value, already checked (http or https, allowed domain), is
// inserted into the content BEFORE rendering, which escapes it like any address. Only link-type variables are
// inserted this way: any other tag used as an address stays neutralized.
export function inlineLinkVariables(contentJson: string, defs: VariableDef[], filled: Record<string, string>): string {
  let out = contentJson;
  for (const d of defs) {
    if (d.type !== "link" || !filled[d.name] || !/^https?:\/\//i.test(filled[d.name])) continue;
    const value = JSON.stringify(filled[d.name]).slice(1, -1);
    out = out.replace(new RegExp(`\\{\\{\\s*${d.name}\\s*(?:\\|[^{}]*)?\\}\\}`, "g"), () => value);
  }
  return out;
}

// Values a workflow's send step passes: those written on the step, otherwise the property of the same name of the
// event that started the journey (case ignored). Only declared variables: an undeclared one is refused at send time.
export function stepVariables(defs: VariableDef[], written: Record<string, unknown>, eventProps: Record<string, unknown>): Record<string, unknown> {
  const props = new Map(Object.entries(eventProps).map(([k, v]) => [k.toLowerCase(), v]));
  const out: Record<string, unknown> = {};
  for (const d of defs) {
    const own = written[d.name];
    if (own !== undefined && own !== null && own !== "") out[d.name] = own;
    else {
      const v = props.get(d.name);
      if (v !== undefined && v !== null && v !== "") out[d.name] = v;
    }
  }
  return out;
}
