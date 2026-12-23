import { AXES } from "../../shared/config.js";
import { DEFAULT_LOCALE, languageOf, resolveLocale } from "../../shared/locales.js";
import "../i18n.js";
import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { PRODUCT, SENT_WITH, UNSUBSCRIBE } from "../../shared/config.js";
import { publicSiteUrl } from "../../shared/locales.js";
import { badgeState, contrast } from "../render/badge.js";
import { activeCategories, categoryOf, hasCategories, unsubscribeCategory, resubscribeCategory, unsubscribedCategoryIds } from "../categories/service.js";
import { REASON, unsubPage } from "../../shared/messages.js";
import type { BrandProfile } from "../../shared/types.js";
import { T, Scope } from "../db/scope.js";
import type { Db } from "../db/index.js";
import { EMPTY_BRAND } from "../brand/defaults.js";
import { sanitizeBrand } from "../brand/sanitize.js";
import { invalidateAudience } from "../audience/service.js";
import { setStatus } from "../subscribers/service.js";
import { escapeHtml } from "../lib/html.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Hosted unsubscribe (direct send). Each recipient has a random token specific to their workspace:
// the address contains no personal data and cannot be guessed.
// - GET: plain page in the brand's colors, with a button (robots that follow links in emails
//   unsubscribe nobody: RFC 8058 reserves the action for POST).
// - POST "List-Unsubscribe=One-Click" (List-Unsubscribe-Post header, Gmail and Yahoo) or the page's button:
//   immediate exclusion, which no team member can delete.
// - Resubscribing: only through an explicit action by the person, on the confirmation page.

export function tokenFor(scope: Scope, email: string): string {
  const e = email.trim().toLowerCase();
  const existing = scope.one(T.unsubscribeTokens, eq(T.unsubscribeTokens.email, e));
  if (existing) return existing.token;
  const token = crypto.randomBytes(UNSUBSCRIBE.tokenBytes).toString("base64url");
  scope.insert(T.unsubscribeTokens, { token, email: e, createdAt: nowIso() }, { ignoreConflict: true });
  return scope.one(T.unsubscribeTokens, eq(T.unsubscribeTokens.email, e))!.token;
}

// The language of the version sent follows the link (?l=): fallback when the recipient's language is not known.
// The email's category (?c=): the page names it, and the email client's one-click unsubscribes only from it.
export function unsubscribeUrl(publicUrl: string, token: string, lang = "", categoryId?: string | null): string {
  const q = new URLSearchParams();
  if (lang) q.set("l", lang.slice(0, 2));
  if (categoryId) q.set(UNSUBSCRIBE.categoryParam, categoryId);
  const qs = q.toString();
  return `${publicUrl}${UNSUBSCRIBE.path}/${token}${qs ? `?${qs}` : ""}`;
}

function lookup(db: Db, token: string) {
  if (!/^[A-Za-z0-9_-]{10,64}$/.test(token)) return null;
  const row = db.$client.prepare("SELECT workspace_id AS ws, email FROM unsubscribe_tokens WHERE token = ?").get(token) as
    { ws: string; email: string } | undefined;
  return row ? { scope: new Scope(db, row.ws), email: row.email } : null;
}

// Languages: the page speaks the RECIPIENT's language when their data gives it (language attribute from a source),
// otherwise that of the version sent (?l=), otherwise that of the workspace, otherwise the default language.
export function pageLanguage(db: Db, found: { scope: Scope; email: string } | null, fromLink: string): string {
  if (found) {
    const rows = db.$client
      .prepare("SELECT attrs FROM source_records WHERE workspace_id = ? AND lower(email) = lower(?) LIMIT 20")
      .all(found.scope.workspaceId, found.email) as { attrs: string }[];
    for (const r of rows) {
      let attrs: Record<string, unknown> = {};
      try {
        attrs = JSON.parse(r.attrs) as Record<string, unknown>;
      } catch {
        continue;
      }
      for (const [k, v] of Object.entries(attrs)) {
        if (!(AXES.languageAttributes as readonly string[]).includes(k.toLowerCase())) continue;
        const l = resolveLocale(v);
        if (l) return languageOf(l);
      }
    }
  }
  const link = resolveLocale(fromLink);
  if (link) return languageOf(link);
  if (found) {
    const ws = db.$client.prepare("SELECT language FROM workspaces WHERE id = ?").get(found.scope.workspaceId) as { language: string | null } | undefined;
    const l = resolveLocale(ws?.language);
    if (l) return languageOf(l);
  }
  return languageOf(DEFAULT_LOCALE);
}

function brandOf(scope: Scope): BrandProfile {
  const row = scope.one(T.brandProfiles, eq(T.brandProfiles.workspaceId, scope.workspaceId));
  let saved: Partial<BrandProfile> | null = null;
  try {
    saved = row ? (JSON.parse(row.data) as Partial<BrandProfile> | null) : null;
  } catch {
    saved = null;
  }
  return sanitizeBrand({ ...EMPTY_BRAND, ...(saved ?? {}), colors: { ...EMPTY_BRAND.colors, ...(saved?.colors ?? {}) } });
}

export function isUnsubscribed(scope: Scope, email: string): boolean {
  return !!scope.one(T.exclusions, and(eq(T.exclusions.kind, "unsubscribed"), eq(T.exclusions.value, email))!);
}

export function unsubscribe(scope: Scope, email: string, how: string) {
  scope.transaction(() => {
    if (!isUnsubscribed(scope, email))
      scope.insert(T.exclusions, {
        id: uuidId("ex"),
        kind: "unsubscribed",
        value: email,
        reason: how,
        createdAt: nowIso(),
      });
    setStatus(scope, email, "unsubscribed", how);
  });
  invalidateAudience(scope.workspaceId);
}

function resubscribe(scope: Scope, email: string) {
  scope.transaction(() => {
    scope.delete(T.exclusions, and(eq(T.exclusions.kind, "unsubscribed"), eq(T.exclusions.value, email))!);
    setStatus(scope, email, "subscribed", REASON.resubscribed);
  });
  invalidateAudience(scope.workspaceId);
}

// ---------- Page ----------
// In the client's colors (logo, name, colors, already installed font: no external resource), readable on
// a phone, usable with the keyboard. At the very bottom, discreet, "Personnalisé avec Mailfit", under the same rule as the
// email mention (showsBadge: mandatory on the free plan, removable on a paid plan).
// Without an active category in the workspace: the former page (one button, total unsubscribe).
// With categories: two clear actions ("Ne plus recevoir : <catégorie de cet email>", "Ne plus rien recevoir"),
// then one checkbox per active category for fine tuning. A total unsubscribe can only be undone with a separate,
// explicit button ("Recevoir de nouveau les emails"): never by checking a box.

type Notice = { kind: "ok" | "warn"; text: string; undo?: string } | null;

interface PageInput {
  brand: BrandProfile;
  token: string;
  lang: string;
  landingUrl: string;
  // Category of the email (link), if it belongs to the link's workspace.
  category?: { id: string; name: string } | null;
  // "Personnalisé avec Mailfit" in the footer (the workspace's showsBadge); with no known workspace: shown.
  sentWith?: boolean;
}

// Text color readable on a background (filled button).
function onColor(bg: string): string {
  return contrast("#ffffff", bg) >= contrast("#111111", bg) ? "#ffffff" : "#111111";
}
// Color of a text or an outline on the card: the accent if it is readable, otherwise the heading color.
function readable(fg: string, bg: string, fallback: string): string {
  return contrast(fg, bg) >= 3 ? fg : fallback;
}

function sentWithUrl(landingUrl: string, lang = ""): string {
  const code = resolveLocale(lang);
  let u: URL;
  try {
    u = new URL(code ? publicSiteUrl(landingUrl, code) : landingUrl);
  } catch {
    return "";
  }
  for (const [k, v] of Object.entries(SENT_WITH.utm)) u.searchParams.set(k, v);
  return u.toString();
}

function sentWithLabel(lang: string): string {
  const key = lang.slice(0, 2).toLowerCase();
  return (SENT_WITH.labels[key] ?? SENT_WITH.labels.en).replace("{product}", PRODUCT.name);
}

// Product symbol (same drawing as web/src/components/logo.tsx, BrandMark), inline: no request.
function productMark(color: string, cut: string) {
  return `<svg width="20" height="16" viewBox="0 0 30 24" fill="none" aria-hidden="true" focusable="false"><rect x="1" y="5" width="17" height="13" rx="3" fill="${color}"/><path d="m3 7.5 6.5 4.6L16 7.5" stroke="${cut}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><path d="M21 7h7M21 11.5h5M21 16h7" stroke="${color}" stroke-width="2.2" stroke-linecap="round"/></svg>`;
}

// Typography: non-breaking spaces before ":" and inside French quotation marks (no lone « at the end of a line).
// Text only: tags do not contain any.
function typo(html: string): string {
  return html
    .replace(/« /g, "«\u00a0")
    .replace(/ »/g, "\u00a0»")
    .replace(/ ([:;?!])/g, "\u00a0$1");
}

// brandInTitle: the title already names the brand; without a logo, its name is not repeated above it.
function shell(p: PageInput, body: string, brandInTitle = false): string {
  const b = p.brand;
  const c = b.colors;
  const T = unsubPage(p.lang);
  const name = escapeHtml(b.brandName || "");
  const accentText = onColor(c.accent);
  const accentOnCard = readable(c.accent, c.card, c.heading);
  const muted = readable(c.textMuted, c.background, c.text);
  const logo = b.logoUrl
    ? `<img class="logo" src="${escapeHtml(b.logoUrl)}" alt="${escapeHtml(b.logoAlt || b.brandName || "")}">`
    : name && !brandInTitle
      ? `<p class="brand">${name}</p>`
      : "";
  const sentUrl = p.sentWith === false ? "" : sentWithUrl(p.landingUrl, p.lang);
  const sent = sentUrl
    ? `<footer><a href="${escapeHtml(sentUrl)}" target="_blank" rel="noopener">${productMark(muted, c.background)}<span>${escapeHtml(sentWithLabel(p.lang))}</span></a></footer>`
    : "";
  return `<!DOCTYPE html><html lang="${escapeHtml(p.lang.slice(0, 2) || "en")}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><meta name="referrer" content="no-referrer"><title>${escapeHtml(T.htmlTitle)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:${c.background};font-family:${escapeHtml(b.fontFamily)};color:${c.text};line-height:1.55;-webkit-text-size-adjust:100%}
.wrap{max-width:560px;margin:0 auto;padding:40px 16px 24px}
main{background:${c.card};border:1px solid ${c.border};border-radius:14px;padding:32px 28px}
.logo{display:block;max-width:160px;max-height:64px;height:auto;margin:0 0 24px}
.brand{font-weight:700;font-size:17px;color:${c.heading};margin:0 0 24px}
h1{font-size:22px;line-height:1.3;color:${c.heading};margin:0 0 10px}
h2{font-size:16px;color:${c.heading};margin:0 0 4px}
p{font-size:15px;margin:0}
.lead{margin-bottom:20px}
.actions{display:grid;gap:10px;margin:0 0 4px}
form{margin:0}
button{font:inherit;font-size:15px;font-weight:600;line-height:1.3;cursor:pointer;width:100%;padding:13px 18px;border-radius:9px;text-align:center}
button[disabled]{opacity:.45;cursor:not-allowed}
.primary{background:${c.accent};color:${accentText};border:1px solid ${c.accent}}
.secondary{background:transparent;color:${accentOnCard};border:1px solid ${accentOnCard}}
.link{width:auto;padding:4px 0;background:none;border:0;color:${accentOnCard};text-decoration:underline;font-weight:600}
button:focus-visible,input:focus-visible,a:focus-visible{outline:3px solid ${accentOnCard};outline-offset:2px}
.notice{border:1px solid ${c.border};background:${c.calloutBg};border-left:4px solid ${accentOnCard};border-radius:8px;padding:12px 14px;margin:0 0 20px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px}
.notice p{flex:1 1 220px}
.choices{border-top:1px solid ${c.border};margin-top:26px;padding-top:22px}
fieldset{border:0;margin:14px 0 16px;padding:0;display:grid;gap:4px}
fieldset[disabled]{opacity:.55}
label{display:grid;grid-template-columns:22px 1fr;gap:12px;align-items:start;padding:10px 4px;border-radius:8px;cursor:pointer}
label input{width:20px;height:20px;margin:2px 0 0;accent-color:${c.accent}}
label strong{display:block;font-size:15px;color:${c.heading}}
label small{display:block;font-size:14px;color:${c.textMuted}}
.off{margin:16px 0 0}
footer{text-align:center;margin:22px 0 0}
footer a{display:inline-flex;align-items:center;gap:7px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;font-size:12px;color:${muted};text-decoration:none;opacity:.9}
footer a:hover span{text-decoration:underline}
@media (min-width:600px){.wrap{padding-top:64px}main{padding:40px 40px 36px}}
</style></head>
<body><div class="wrap"><main>${logo}${typo(body)}</main>${sent}</div></body></html>`;
}

function postForm(p: PageInput, action: string, label: string, cls: string, extra = ""): string {
  const q = new URLSearchParams();
  if (p.lang) q.set("l", p.lang.slice(0, 2));
  if (p.category) q.set(UNSUBSCRIBE.categoryParam, p.category.id);
  const qs = q.toString();
  return `<form method="post" action="${UNSUBSCRIBE.path}/${escapeHtml(p.token)}${qs ? `?${escapeHtml(qs)}` : ""}"><input type="hidden" name="action" value="${escapeHtml(action)}">${extra}<button type="submit" class="${cls}">${escapeHtml(label)}</button></form>`;
}

function noticeHtml(n: Notice, p: PageInput): string {
  if (!n) return "";
  const undo = n.undo ? postForm(p, n.undo, unsubPage(p.lang).undo, "link") : "";
  return `<div class="notice" role="status"><p>${escapeHtml(n.text)}</p>${undo}</div>`;
}

// Page of a workspace WITHOUT an active category: the former one.
function simplePage(p: PageInput, state: "confirm" | "done" | "resubscribed"): string {
  const T = unsubPage(p.lang);
  const brand = p.brand.brandName || T.thisSender;
  const body =
    state === "confirm"
      ? `<h1>${escapeHtml(T.confirmTitle)}</h1><p class="lead">${escapeHtml(T.confirmText.replace("{brand}", brand))}</p><div class="actions">${postForm(p, "unsubscribe", T.confirmButton, "primary")}</div>`
      : state === "done"
        ? `<h1>${escapeHtml(T.doneTitle)}</h1><p class="lead">${escapeHtml(T.doneText)}</p><p class="off" style="margin-bottom:10px">${escapeHtml(T.mistake)}</p><div class="actions">${postForm(p, "resubscribe", T.resubscribeButton, "secondary")}</div>`
        : `<h1>${escapeHtml(T.resubscribedTitle)}</h1><p>${escapeHtml(T.resubscribedText)}</p>`;
  return shell(p, body);
}

function managePage(db: Db, found: { scope: Scope; email: string }, p: PageInput, notice: Notice): string {
  const T = unsubPage(p.lang);
  const brand = p.brand.brandName || T.thisSender;
  const allOff = isUnsubscribed(found.scope, found.email);
  const off = unsubscribedCategoryIds(found.scope, found.email);
  const cats = activeCategories(found.scope);
  const cat = p.category && cats.some((c) => c.id === p.category!.id) ? p.category : null;
  let top = `<h1>${escapeHtml(T.manageTitle.replace("{brand}", brand))}</h1>`;
  if (allOff) {
    top += `${notice ? "" : `<p class="lead">${escapeHtml(T.allOff.replace("{brand}", brand))}</p>`}<div class="actions">${postForm(p, "resubscribe", T.resubscribeAll, "secondary")}</div>`;
  } else {
    if (cat) top += `<p class="lead">${escapeHtml(T.fromCategory.replace("{category}", cat.name))}</p>`;
    const buttons = [
      cat && !off.has(cat.id) ? postForm(p, "unsubscribe-category", T.stopCategory.replace("{category}", cat.name), "primary") : "",
      postForm(p, "unsubscribe", T.stopAll, cat && !off.has(cat.id) ? "secondary" : "primary"),
    ].join("");
    top += `<div class="actions">${buttons}</div>`;
  }
  const boxes = cats
    .map(
      (c) =>
        `<label><input type="checkbox" name="keep" value="${escapeHtml(c.id)}"${off.has(c.id) ? "" : " checked"}><span><strong>${escapeHtml(c.name)}</strong>${c.description ? `<small>${escapeHtml(c.description)}</small>` : ""}</span></label>`,
    )
    .join("");
  const shown = cats.map((c) => `<input type="hidden" name="shown" value="${escapeHtml(c.id)}">`).join("");
  const q = new URLSearchParams();
  if (p.lang) q.set("l", p.lang.slice(0, 2));
  if (p.category) q.set(UNSUBSCRIBE.categoryParam, p.category.id);
  const choices = `<section class="choices" aria-labelledby="choices-title"><h2 id="choices-title">${escapeHtml(T.choicesTitle)}</h2><form method="post" action="${UNSUBSCRIBE.path}/${escapeHtml(p.token)}?${escapeHtml(q.toString())}"><input type="hidden" name="action" value="save">${shown}<fieldset aria-labelledby="choices-title"${allOff ? " disabled" : ""}>${boxes}</fieldset><button type="submit" class="secondary"${allOff ? " disabled" : ""}>${escapeHtml(T.save)}</button></form></section>`;
  void db;
  return shell(p, `${noticeHtml(notice, p)}${top}${choices}`, true);
}

function input(db: Db, found: { scope: Scope; email: string } | null, token: string, lang: string, landingUrl: string, categoryRef: string): PageInput {
  if (!found) return { brand: EMPTY_BRAND, token, lang, landingUrl, category: null };
  // The link's category is only read in the token's workspace: one from another workspace is ignored.
  const cat = /^[A-Za-z0-9_-]{1,64}$/.test(categoryRef) ? categoryOf(found.scope, categoryRef) : undefined;
  return {
    brand: brandOf(found.scope),
    token,
    lang,
    landingUrl,
    category: cat ? { id: cat.id, name: cat.name } : null,
    sentWith: badgeState(db, found.scope.workspaceId).shown,
  };
}

function unknownPage(lang: string, token: string, landingUrl: string) {
  const T = unsubPage(lang);
  return shell({ brand: EMPTY_BRAND, token, lang, landingUrl }, `<h1>${escapeHtml(T.unknownTitle)}</h1><p>${escapeHtml(T.unknownText)}</p>`);
}

export function tooFastPage(lang: string, landingUrl: string): string {
  const T = unsubPage(lang);
  return shell({ brand: EMPTY_BRAND, token: "", lang, landingUrl }, `<h1>${escapeHtml(T.htmlTitle)}</h1><p>${escapeHtml(T.tooFast)}</p>`);
}

export interface PageOptions {
  lang?: string;
  category?: string;
  landingUrl?: string;
}

export function unsubscribePage(db: Db, token: string, o: PageOptions = {}): { status: number; html: string } {
  const found = lookup(db, token);
  const lang = pageLanguage(db, found, o.lang ?? "");
  const landing = o.landingUrl ?? "";
  if (!found) return { status: 404, html: unknownPage(lang, token, landing) };
  const p = input(db, found, token, lang, landing, o.category ?? "");
  if (!hasCategories(found.scope)) return { status: 200, html: simplePage(p, isUnsubscribed(found.scope, found.email) ? "done" : "confirm") };
  return { status: 200, html: managePage(db, found, p, null) };
}

// POST: a one-click (List-Unsubscribe-Post), or a button on the page.
// - a one-click: the link's category if it belongs to this workspace (RFC 8058: the list designated by the address), otherwise everything;
// - "unsubscribe": everything; "unsubscribe-category": the link's category; "save": the checkboxes;
// - "resubscribe": undoes the total unsubscribe (explicit button only); "resubscribe-category":
//   undoes the unsubscribe from one category ("Annuler" right after the action).
export function unsubscribePost(db: Db, token: string, body: string, o: PageOptions = {}): { status: number; html: string } {
  const found = lookup(db, token);
  const lang = pageLanguage(db, found, o.lang ?? "");
  const landing = o.landingUrl ?? "";
  if (!found) return { status: 404, html: unknownPage(lang, token, landing) };
  const p = input(db, found, token, lang, landing, o.category ?? "");
  const T = unsubPage(lang);
  const brand = p.brand.brandName || T.thisSender;
  const params = new URLSearchParams(body);
  const oneClick = params.get("List-Unsubscribe") === "One-Click";
  const action = oneClick ? (p.category ? "unsubscribe-category" : "unsubscribe") : String(params.get("action") ?? "");
  const withCategories = hasCategories(found.scope);
  if (!withCategories) {
    // Workspace without an active category. A one-click from an old category email (archived category): that category only.
    if (action === "resubscribe") {
      resubscribe(found.scope, found.email);
      return { status: 200, html: simplePage(p, "resubscribed") };
    }
    if (action === "unsubscribe-category" && p.category) unsubscribeCategory(found.scope, found.email, p.category.id, oneClick ? REASON.oneClick : REASON.page);
    else unsubscribe(found.scope, found.email, oneClick ? REASON.oneClick : REASON.page);
    return { status: 200, html: simplePage(p, "done") };
  }
  let notice: Notice = null;
  const how = oneClick ? REASON.oneClick : REASON.page;
  switch (action) {
    case "unsubscribe-category":
      if (p.category) {
        unsubscribeCategory(found.scope, found.email, p.category.id, how);
        notice = { kind: "ok", text: T.categoryDone.replace("{category}", p.category.name), undo: oneClick ? undefined : "resubscribe-category" };
        break;
      }
      unsubscribe(found.scope, found.email, how);
      notice = { kind: "ok", text: T.allDone.replace("{brand}", brand) };
      break;
    case "resubscribe-category":
      if (p.category && !isUnsubscribed(found.scope, found.email)) {
        resubscribeCategory(found.scope, found.email, p.category.id, REASON.resubscribed);
        notice = { kind: "ok", text: T.categoryBack.replace("{category}", p.category.name) };
      }
      break;
    case "save": {
      // The checkboxes only apply to the displayed (active) categories of this workspace; never when everything is turned off.
      if (isUnsubscribed(found.scope, found.email)) break;
      const active = new Set(activeCategories(found.scope).map((c) => c.id));
      const shown = new Set(params.getAll("shown").filter((id) => active.has(id)));
      const keep = new Set(params.getAll("keep"));
      for (const id of shown) {
        if (keep.has(id)) resubscribeCategory(found.scope, found.email, id, REASON.resubscribed);
        else unsubscribeCategory(found.scope, found.email, id, REASON.page);
      }
      notice = { kind: "ok", text: T.saved };
      break;
    }
    case "resubscribe":
      if (isUnsubscribed(found.scope, found.email)) {
        resubscribe(found.scope, found.email);
        notice = { kind: "ok", text: T.resubscribedAll.replace("{brand}", brand) };
      }
      break;
    default:
      unsubscribe(found.scope, found.email, how);
      notice = { kind: "ok", text: T.allDone.replace("{brand}", brand) };
  }
  return { status: 200, html: managePage(db, found, p, notice) };
}
