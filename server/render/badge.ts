// Languages: the notices for each language are stored in PRODUCT_BADGE.labels when server/i18n.ts loads.
import "../i18n.js";
import { publicSiteUrl, resolveLocale } from "../../shared/locales.js";
import { PRODUCT_BADGE, PRODUCT } from "../../shared/config.js";
import { HEX_COLOR } from "../../shared/types.js";
import type { Db } from "../db/index.js";
import { orgPlan } from "../billing/quota.js";
import { editionAllows } from "../env.js";
import { escapeHtml } from "../lib/html.js";

// Product notice at the bottom of each email. Added by the server at final rendering (preview, HTML Code tab, test,
// direct send, HTML handed to the provider), never stored in the editable content nor written by the AI. Inline
// styles that do not depend on the brand: only the background color (the one of the email's page) is used to choose
// the most readable text color.

// ---------- The rule (only place) ----------
// Free plan: always shown. Paid plan: the workspace setting. Read at rendering, never frozen at
// writing: a workspace that goes back down to free gets it back at once, and its choice returns if it goes back to paid.
// It controls the notice in the emails AND the logo of the unsubscribe page.
// Self-hosted edition: always shown, never removable (license, LICENSE.md), whatever the setting or the plan.
function showsBadge(workspace: { showBadge: boolean }, plan: { free?: boolean }): boolean {
  return badgeImposed(plan) || workspace.showBadge;
}

function badgeImposed(plan: { free?: boolean }): boolean {
  return !editionAllows("removableBadge") || !!plan.free;
}

export interface BadgeState {
  // Shown at rendering.
  shown: boolean;
  // Imposed (free plan): the setting cannot turn it off, and the send checks it is present.
  locked: boolean;
  // Value of the workspace setting (kept as is while on the free plan).
  setting: boolean;
}

// Agency mode: the plan that counts is the one of the organization that holds the client workspace (the one that pays, like the
// personalization quota).
export function badgeState(db: Db, workspaceId: string, now: Date = new Date()): BadgeState {
  const ws = db.$client.prepare("SELECT org_id AS orgId, show_badge AS showBadge FROM workspaces WHERE id = ?").get(workspaceId) as
    { orgId: string; showBadge: number | null } | undefined;
  const setting = ws ? ws.showBadge !== 0 : PRODUCT_BADGE.shownByDefault;
  const plan = ws ? orgPlan(db, ws.orgId, now) : { free: true };
  return { shown: showsBadge({ showBadge: setting }, plan), locked: badgeImposed(plan), setting };
}

function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const full =
    h.length === 3
      ? h
          .split("")
          .map((c) => c + c)
          .join("")
      : h.slice(0, 6);
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// Languages: the link leads to the version of the public site in the email's language (/de-DE).
function badgeUrl(landingUrl: string, lang = ""): string {
  const code = resolveLocale(lang);
  const u = new URL(code ? publicSiteUrl(landingUrl, code) : landingUrl);
  for (const [k, v] of Object.entries(PRODUCT_BADGE.utm)) u.searchParams.set(k, v);
  return u.toString();
}

export function badgeLabel(lang: string): string {
  const key = lang.slice(0, 2).toLowerCase();
  return (PRODUCT_BADGE.labels[key] ?? PRODUCT_BADGE.labels.en).replace("{product}", PRODUCT.name);
}

export function badgeHtml(lang: string, background: string, landingUrl: string): string {
  const bg = HEX_COLOR.test(background) ? background : "#ffffff";
  // The block's own background: neither the brand nor a page color can hide the text.
  const color = [...PRODUCT_BADGE.textColors].sort((a, b) => contrast(b, bg) - contrast(a, bg))[0];
  const href = escapeHtml(badgeUrl(landingUrl, lang));
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" ${PRODUCT_BADGE.marker}="1" style="background-color: ${bg};"><tr><td align="center" style="padding: 12px 16px 28px; text-align: center;"><a href="${href}" target="_blank" style="font-family: Helvetica, Arial, sans-serif; font-size: ${PRODUCT_BADGE.fontSizePx}px; line-height: 1.5; color: ${color}; text-decoration: underline; opacity: 1; display: inline-block;">${escapeHtml(badgeLabel(lang))}</a></td></tr></table>`;
}

function badgeText(lang: string, landingUrl: string): string {
  return `${badgeLabel(lang)}${lang.startsWith("fr") ? " : " : ": "}${badgeUrl(landingUrl, lang)}`;
}

// Adds the notice just before </body> (and at the end of the plain-text version).
export function withBadge(html: string, text: string, lang: string, background: string, landingUrl: string): { html: string; text: string } {
  const block = badgeHtml(lang, background, landingUrl);
  const i = html.lastIndexOf("</body>");
  return {
    html: i >= 0 ? `${html.slice(0, i)}${block}\n${html.slice(i)}` : `${html}${block}`,
    text: `${text}\n\n${badgeText(lang, landingUrl)}`,
  };
}

// What must appear in the outgoing HTML when the notice is imposed (blocking check just before each
// send): the link to the site, without its tracking parameters (a send launched before a UTM change stays
// valid), and the label.
export function badgeMarkers(lang: string, landingUrl: string): string[] {
  const u = new URL(badgeUrl(landingUrl, lang));
  u.search = "";
  return [`href="${escapeHtml(u.toString())}?`, escapeHtml(badgeLabel(lang))];
}
