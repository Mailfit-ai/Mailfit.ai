import { LEGAL, legalUrl, PRODUCT, PRODUCT_EMAIL } from "../../shared/config.js";
import { DEFAULT_LOCALE, languageOf, resolveLocale } from "../../shared/locales.js";
import "../i18n.js";
import { PRODUCT_EMAILS, type ProductEmailDictionary, type ProductEmailKind, type ProductEmailText } from "../../shared/messages.js";
import { escapeHtml } from "../lib/html.js";
import { fillKnownPlaceholders } from "../lib/text.js";

// The SINGLE template for the product's emails: plain, in the landing page's colors, light and dark (depending on the
// mail client), with a plain-text version. The texts come from PRODUCT_EMAILS (shared/messages.ts), per
// language, falling back to French for a missing language or a missing key.

export type EmailVars = Record<string, string | number>;

// Dictionary of a language ("de", "de-DE"): each missing key comes from English, then from French.
// An unknown language gets English (the default language).
export function emailDictionary(lang: string | null | undefined): { lang: string; dict: ProductEmailDictionary } {
  const code = resolveLocale(lang) ?? DEFAULT_LOCALE;
  const language = languageOf(code);
  const layers = [PRODUCT_EMAILS.fr, PRODUCT_EMAILS.en, PRODUCT_EMAILS[language]].filter((d): d is ProductEmailDictionary => !!d);
  const merged = layers.reduce((acc, d) => ({
    ...acc,
    ...d,
    roles: { ...acc.roles, ...d.roles },
    emails: Object.fromEntries(
      (Object.keys(PRODUCT_EMAILS.fr.emails) as ProductEmailKind[]).map((k) => [k, { ...acc.emails[k], ...(d.emails?.[k] ?? {}) }]),
    ) as Record<ProductEmailKind, ProductEmailText>,
  }));
  return { lang: code, dict: merged };
}

export interface RenderedEmail {
  lang: string;
  subject: string;
  html: string;
  text: string;
}

export function renderProductEmail(
  kind: ProductEmailKind,
  opts: { lang?: string | null; name?: string | null; vars?: EmailVars; link?: string | null; landingUrl?: string | null },
): RenderedEmail {
  const { lang, dict } = emailDictionary(opts.lang);
  const e = dict.emails[kind];
  const vars: EmailVars = { product: PRODUCT.name, ...(opts.vars ?? {}) };
  const greeting = opts.name ? fillKnownPlaceholders(dict.greeting, { name: opts.name }) : dict.greetingNoName;
  const body = e.body.map((p) => fillKnownPlaceholders(p, vars)).filter((p) => p.trim());
  const note = e.note ? fillKnownPlaceholders(e.note, vars) : "";
  const ignore = e.ignore ? fillKnownPlaceholders(e.ignore, vars) : "";
  const button = e.button && opts.link ? fillKnownPlaceholders(e.button, vars) : "";
  const subject = fillKnownPlaceholders(e.subject, vars);
  const preheader = fillKnownPlaceholders(e.preheader, vars);
  const title = fillKnownPlaceholders(e.title, vars);
  const footer = fillKnownPlaceholders(dict.footer, vars);
  const footerWhy = fillKnownPlaceholders(dict.footerWhy, vars);
  // Legal pages of the landing page (in English, the authoritative version), labels in the email's language.
  const legal = opts.landingUrl ? LEGAL.pages.map((pg) => ({ label: dict.legal[pg.key], url: legalUrl(opts.landingUrl!, pg.key) })) : [];
  const c = PRODUCT_EMAIL.colors;
  const font = PRODUCT_EMAIL.fontFamily;
  const p = (s: string, cls = "t", extra = "") =>
    `<p class="${cls}" style="margin:0 0 16px;font-size:15px;line-height:1.6;color:${cls === "m" ? c.light.muted : c.light.text};${extra}">${escapeHtml(s)}</p>`;

  const html = `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(subject)}</title>
<style>
  @media (prefers-color-scheme: dark) {
    .bg { background:${c.dark.bg} !important; }
    .card { background:${c.dark.card} !important; border-color:${c.dark.border} !important; }
    .t, .h { color:${c.dark.text} !important; }
    .m { color:${c.dark.muted} !important; }
    .brand, .link { color:${c.dark.brand} !important; }
    .btn { background:${c.dark.button} !important; }
  }
  @media (max-width: 480px) { .pad { padding:28px 22px !important; } }
</style>
</head>
<body class="bg" style="margin:0;padding:0;background:${c.light.bg};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="bg" style="background:${c.light.bg};">
  <tr><td align="center" style="padding:32px 12px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
      <tr><td style="padding:0 4px 18px;font-family:${font};">
        <span class="brand" style="font-size:20px;font-weight:600;letter-spacing:-0.03em;color:${c.light.brand};">${escapeHtml(PRODUCT.name.toLowerCase())}</span>
      </td></tr>
      <tr><td class="card pad" style="background:${c.light.card};border:1px solid ${c.light.border};border-radius:16px;padding:36px 36px 28px;font-family:${font};">
        <h1 class="h" style="margin:0 0 20px;font-size:24px;line-height:1.25;font-weight:600;letter-spacing:-0.02em;color:${c.light.text};">${escapeHtml(title)}</h1>
        ${p(greeting)}
        ${body.map((b) => p(b)).join("\n        ")}
        ${
          button
            ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 20px;"><tr><td class="btn" style="background:${c.light.button};border-radius:10px;">
          <a href="${escapeHtml(opts.link!)}" style="display:inline-block;padding:12px 22px;font-family:${font};font-size:15px;font-weight:500;color:${c.light.buttonText};text-decoration:none;border-radius:10px;">${escapeHtml(button)}</a>
        </td></tr></table>`
            : ""
        }
        ${note ? p(note, "m", "font-size:13px;") : ""}
        ${
          button
            ? `<p class="m" style="margin:0 0 6px;font-size:13px;line-height:1.5;color:${c.light.muted};">${escapeHtml(dict.linkFallback)}</p>
        <p style="margin:0 0 16px;font-size:13px;line-height:1.5;word-break:break-all;"><a class="link" href="${escapeHtml(opts.link!)}" style="color:${c.light.brand};">${escapeHtml(opts.link!)}</a></p>`
            : ""
        }
        ${ignore ? `<p class="m" style="margin:16px 0 0;padding-top:16px;border-top:1px solid ${c.light.border};font-size:13px;line-height:1.5;color:${c.light.muted};">${escapeHtml(ignore)}</p>` : ""}
      </td></tr>
      <tr><td style="padding:18px 4px 0;font-family:${font};">
        <p class="m" style="margin:0 0 4px;font-size:12px;line-height:1.5;color:${c.light.muted};">${escapeHtml(footer)}</p>
        <p class="m" style="margin:0;font-size:12px;line-height:1.5;color:${c.light.muted};">${escapeHtml(footerWhy)}</p>
        ${
          legal.length
            ? `<p class="m" style="margin:10px 0 0;font-size:12px;line-height:1.5;color:${c.light.muted};">${legal
                .map(
                  (l) =>
                    `<a class="m" href="${escapeHtml(l.url)}" hreflang="${LEGAL.hrefLang}" style="color:${c.light.muted};text-decoration:underline;">${escapeHtml(l.label)}</a>`,
                )
                .join(" &middot; ")}</p>`
            : ""
        }
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;

  const text = [
    title,
    "",
    greeting,
    "",
    ...body.flatMap((b) => [b, ""]),
    ...(button ? [button, opts.link!, ""] : []),
    ...(note ? [note, ""] : []),
    ...(ignore ? [ignore, ""] : []),
    "--",
    footer,
    footerWhy,
    ...(legal.length ? ["", ...legal.map((l) => `${l.label} <${l.url}>`)] : []),
  ].join("\n");

  return { lang, subject, html, text };
}
