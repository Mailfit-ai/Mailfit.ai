import { UNSUBSCRIBE_TAGS } from "../../shared/config.js";
import type { BrandProfile, ImageRef, RenderBlock, VersionContent } from "../../shared/types.js";
import { IMAGES, WRITING } from "../../shared/config.js";
import { LOCAL_MEDIA_URL } from "../../shared/types.js";
import { sanitizeBrand } from "../brand/sanitize.js";
import { escapeHtml } from "../lib/html.js";

// HTML rendering of a version in the brand template. The AI writes blocks, the code makes the HTML:
// the style stays constant and the unsubscribe link is always in the same place.

function safeUrl(u: string): string {
  const url = u.trim();
  if (Object.values(UNSUBSCRIBE_TAGS).includes(url)) return url;
  return /^(https?:|mailto:)/i.test(url) ? url : "#";
}

// ---------- Images ----------
// Accepted image address: https, or the app's local address in development.
function imageSrc(u: string): string {
  const url = String(u ?? "").trim();
  return /^https:\/\/[^\s"'<>`\\]+$/.test(url) || LOCAL_MEDIA_URL.test(url) ? url : "";
}

// Displayed dimensions: width bounded to the template, proportional height (always explicit:
// the layout does not jump when the image arrives or stays blocked).
export function displaySize(width: number, height: number, max: number = IMAGES.displayWidth - 80): { width: number; height: number } {
  const w = Math.min(width, max);
  return { width: w, height: Math.max(1, Math.round((height * w) / width)) };
}

// Blocked image: neutral background and readable alt text in its place (fixed colors, in light and dark).
function imgTag(src: string, alt: string, w: number, h: number, extra = ""): string {
  return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" width="${w}" height="${h}" style="display: block; width: 100%; max-width: ${w}px; height: auto; border: 0; outline: none; text-decoration: none; background-color: ${IMAGES.blockedBg}; color: ${IMAGES.blockedText}; font-size: 14px; line-height: 1.4;${extra}">`;
}

function imageHtml(img: ImageRef, b: BrandProfile): string {
  const src = imageSrc(img.src);
  if (!src) return "";
  const { width, height } = displaySize(img.width, img.height);
  if (img.overlay && (img.overlay.title || img.overlay.text)) {
    // Text over the image, in HTML: background image, VML for Outlook, accent color if the image is blocked.
    const o = img.overlay;
    const inner = `${o.title ? `<p style="margin: 0 0 8px; font-size: 22px; font-weight: 700; line-height: 1.3; color: #ffffff;">${inline(o.title, b)}</p>` : ""}${o.text ? `<p style="margin: 0 0 ${o.buttonText ? "16px" : "0"}; font-size: 16px; line-height: 1.5; color: #ffffff;">${inline(o.text, b)}</p>` : ""}${o.buttonText && o.buttonUrl ? `<a href="${escapeHtml(safeUrl(o.buttonUrl))}" target="_blank" style="display: inline-block; padding: 12px 26px; border-radius: 8px; background-color: #ffffff; color: ${b.colors.accent}; font-size: 15px; font-weight: 600; text-decoration: none;">${escapeHtml(o.buttonText)}</a>` : ""}`;
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 4px 0 24px;"><tr>
  <td background="${escapeHtml(src)}" bgcolor="${b.colors.accent}" width="${width}" height="${height}" valign="middle" role="img" aria-label="${escapeHtml(img.alt)}" style="background-image: url('${escapeHtml(src)}'); background-size: cover; background-position: center; background-color: ${b.colors.accent}; border-radius: 8px; height: ${height}px;">
    <!--[if gte mso 9]><v:rect xmlns:v="urn:schemas-microsoft-com:vml" fill="true" stroke="false" style="width:${width}px;height:${height}px;"><v:fill type="frame" src="${escapeHtml(src)}" color="${b.colors.accent}" /><v:textbox inset="0,0,0,0"><![endif]-->
    <div style="padding: 28px 28px; text-align: left;">${inner}</div>
    <!--[if gte mso 9]></v:textbox></v:rect><![endif]-->
  </td></tr></table>`;
  }
  const tag = imgTag(src, img.alt, width, height, " border-radius: 8px;");
  const linked =
    img.href && safeUrl(img.href) !== "#" ? `<a href="${escapeHtml(safeUrl(img.href))}" target="_blank" style="text-decoration: none;">${tag}</a>` : tag;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 4px 0 24px;"><tr><td align="center" style="background-color: ${b.colors.card};">${linked}</td></tr></table>`;
}

// Keeps the version's images: shared ones (no cohort) and those specific to this cohort.
export function blocksForCohort(blocks: RenderBlock[], cohortId: string): RenderBlock[] {
  return blocks.filter((blk) => blk.type !== "image" || !blk.image.cohortId || blk.image.cohortId === cohortId);
}

// Minimal rich text: **bold** and [label](url). Non-breaking spaces before : ? ! (French typography).
function inline(text: string, b: BrandProfile): string {
  let out = escapeHtml(text);
  out = out.replace(
    /\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_, label, url) => `<a href="${escapeHtml(safeUrl(url))}" target="_blank" style="color: ${b.colors.accent}; text-decoration: underline;">${label}</a>`,
  );
  out = out.replace(/\*\*([^*]+)\*\*/g, `<strong style="color: ${b.colors.heading};">$1</strong>`);
  out = out.replace(/ ([:?!;])/g, "&nbsp;$1");
  return out;
}

// Line breaks typed by the client (signature, footer on several lines).
function withLineBreaks(html: string): string {
  return html.replace(/\r?\n/g, "<br>");
}

// Text of a list item, without the bullet the AI or the client may have written in front.
function listItemText(item: string): string {
  return item.replace(/^\s*(?:[-*\u2022\u00b7]|\d+[.)])\s+/, "").trim();
}

function plainInline(text: string): string {
  return text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1 ($2)").replace(/\*\*([^*]+)\*\*/g, "$1");
}

function p(html: string, b: BrandProfile, margin = "0 0 16px"): string {
  return `<p style="margin: ${margin}; font-size: 16px; line-height: 1.6; color: ${b.colors.text}; text-align: left;">${html}</p>`;
}

function button(label: string, url: string, b: BrandProfile): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 4px 0 24px;">
  <tr><td align="center">
    <table role="presentation" cellpadding="0" cellspacing="0"><tr>
      <td style="border-radius: 8px; background-color: ${b.colors.accent};">
        <a href="${escapeHtml(safeUrl(url))}" target="_blank" style="display: inline-block; padding: 14px 34px; font-size: 16px; font-weight: 600; color: #ffffff; text-decoration: none; text-align: center;">${escapeHtml(label)}</a>
      </td></tr></table>
  </td></tr></table>`;
}

function divider(b: BrandProfile): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding: 6px 0 26px;"><div style="height: 1px; line-height: 1px; font-size: 1px; background: ${b.colors.border};">&nbsp;</div></td></tr></table>`;
}

function blockHtml(block: RenderBlock, next: RenderBlock | undefined, b: BrandProfile): string {
  switch (block.type) {
    case "image":
      return imageHtml(block.image, b);
    case "paragraph": {
      // Paragraph that introduces a list: attached to the list.
      const margin = next?.type === "list" ? "0 0 8px" : "0 0 16px";
      return p(inline(block.text, b), b, margin);
    }
    case "heading":
      return `<p style="margin: 0 0 10px; font-size: 18px; font-weight: 700; color: ${b.colors.heading}; line-height: 1.4; text-align: left;">${inline(block.text, b)}</p>`;
    case "list": {
      // One row per item, bullet drawn by the template (never the dash written by the AI): a table, which
      // all mail clients align the same way, Outlook included.
      const rows = block.items
        .map((it) => listItemText(it))
        .filter(Boolean)
        .map(
          (it, i, all) =>
            `<tr><td valign="top" style="width: 18px; padding: 0 0 ${i === all.length - 1 ? "0" : "4px"}; font-size: 15px; line-height: 1.6; color: ${b.colors.accent};">&#8226;</td><td valign="top" style="padding: 0 0 ${i === all.length - 1 ? "0" : "4px"}; font-size: 15px; line-height: 1.6; color: ${b.colors.text}; text-align: left;">${inline(it, b)}</td></tr>`,
        )
        .join("\n");
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 0 0 16px;">\n${rows}\n</table>`;
    }
    case "button":
      return button(block.text, block.url, b);
    case "callout":
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin: 4px 0 24px;">
  <tr><td style="background-color: ${b.colors.calloutBg}; border-left: 4px solid ${b.colors.accent}; border-radius: 6px; padding: 18px 20px;">
    ${block.title ? `<p style="margin: 0 0 10px; font-size: 16px; font-weight: 700; color: ${b.colors.heading}; line-height: 1.4;">${inline(block.title, b)}</p>` : ""}
    <p style="margin: 0; font-size: 15px; line-height: 1.6; color: ${b.colors.textMuted};">${inline(block.text, b)}</p>
  </td></tr></table>`;
    case "divider":
      return divider(b);
  }
}

// The content may carry image blocks (placed by the user, never by the AI).
export type RenderContent = Omit<VersionContent, "blocks"> & { blocks: RenderBlock[] };

export function renderEmailHtml(content: RenderContent, brand: BrandProfile, lang = "fr"): string {
  // Every brand value is validated (colors, font, addresses) then escaped before entering the HTML.
  const b = sanitizeBrand(brand);
  const body = content.blocks.map((blk, i) => blockHtml(blk, content.blocks[i + 1], b)).join("\n");
  const greeting = b.greeting ? p(withLineBreaks(inline(b.greeting, b)), b) : "";
  const signOff = b.signOff ? p(withLineBreaks(inline(b.signOff, b)), b, "0 0 24px") : "";
  // Logo: explicit dimensions when they are known (uploaded logo), alt text otherwise the name.
  const logoSrc = imageSrc(b.logoUrl);
  const logoSize = b.logoWidth && b.logoHeight ? displaySize(b.logoWidth, b.logoHeight, IMAGES.logoDisplayWidth) : null;
  const logo = logoSrc
    ? `<tr><td class="px" style="padding: 32px 40px 8px; text-align: center; background-color: ${b.colors.card};"><img src="${escapeHtml(logoSrc)}" alt="${escapeHtml(b.logoAlt || b.brandName)}" width="${logoSize?.width ?? IMAGES.logoDisplayWidth}"${logoSize ? ` height="${logoSize.height}"` : ""} style="display: inline-block; width: ${logoSize?.width ?? IMAGES.logoDisplayWidth}px; max-width: 100%; height: auto; border: 0; color: ${b.colors.heading}; font-size: 18px; font-weight: 700;"></td></tr>`
    : "";
  const unsubscribe = b.unsubscribeUrl
    ? ` <a href="${escapeHtml(safeUrl(b.unsubscribeUrl))}" style="color: #a0aec0; text-decoration: underline;">${escapeHtml(b.unsubscribeLabel || "Unsubscribe")}</a>`
    : "";
  return `<!DOCTYPE html>
<html lang="${escapeHtml(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(lang) ? lang : "fr")}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(content.subject)}</title>
<style>
body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
body { margin: 0; padding: 0; width: 100% !important; }
img { border: 0; outline: none; text-decoration: none; max-width: 100%; }
@media only screen and (max-width: 620px) { .outer { padding: 16px 10px !important; } .px { padding-left: 22px !important; padding-right: 22px !important; } }
</style>
</head>
<body style="margin: 0; padding: 0; background-color: ${b.colors.background}; font-family: ${escapeHtml(b.fontFamily)};">
<div style="display: none; max-height: 0; overflow: hidden; font-size: 1px; line-height: 1px; color: ${b.colors.background}; opacity: 0;">${escapeHtml(content.preheader)}${"&#847;&zwnj;&nbsp;".repeat(40)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color: ${b.colors.background};">
<tr><td class="outer" align="center" style="padding: 40px 16px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width: 100%; max-width: 600px; background-color: ${b.colors.card}; border-radius: 12px; overflow: hidden; box-shadow: 0 2px 8px rgba(0,0,0,0.06);">
${logo}
<tr><td class="px" style="padding: 26px 40px 8px; background-color: ${b.colors.card};">
${greeting}
${body}
${signOff}
</td></tr>
<tr><td class="px" style="background-color: ${b.colors.footer}; padding: 24px 40px; text-align: center;">
<p style="margin: 0; font-size: 12px; line-height: 1.6; color: #a0aec0;">${withLineBreaks(escapeHtml(b.footerText))}${unsubscribe}</p>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

export function renderEmailText(content: RenderContent, b: BrandProfile, lang = "fr"): string {
  const lines: string[] = [];
  // "Label : link" in French, "Label: link" in the other languages.
  const sep = lang.startsWith("fr") ? " : " : ": ";
  if (b.greeting) lines.push(plainInline(b.greeting), "");
  for (const blk of content.blocks) {
    if (blk.type === "paragraph" || blk.type === "heading") lines.push(plainInline(blk.text), "");
    if (blk.type === "list")
      lines.push(
        ...blk.items
          .map(listItemText)
          .filter(Boolean)
          .map((i) => `- ${plainInline(i)}`),
        "",
      );
    if (blk.type === "button") lines.push(`${blk.text}${sep}${blk.url}`, "");
    if (blk.type === "callout") lines.push(plainInline(blk.title), plainInline(blk.text), "");
    if (blk.type === "divider") lines.push("---", "");
    // Image: its alt text, then the text placed over it and its link.
    if (blk.type === "image") {
      const o = blk.image.overlay;
      lines.push(`[${blk.image.alt}]`);
      if (o?.title) lines.push(plainInline(o.title));
      if (o?.text) lines.push(plainInline(o.text));
      if (o?.buttonText && o.buttonUrl) lines.push(`${o.buttonText}${sep}${o.buttonUrl}`);
      else if (blk.image.href) lines.push(blk.image.href);
      lines.push("");
    }
  }
  if (b.signOff) lines.push(plainInline(b.signOff), "");
  if (b.unsubscribeUrl) lines.push(`${b.unsubscribeLabel || "Unsubscribe"}${sep}${b.unsubscribeUrl}`);
  return lines.join("\n").trim();
}

// A real send requires an unsubscribe link in the HTML: an https address, or the tag that the
// provider (campaign mode) or our engine (direct mode) replaces at send time.
export function hasUnsubscribeLink(html: string, unsubscribeUrl: string): boolean {
  const url = unsubscribeUrl.trim();
  const isTag = Object.values(UNSUBSCRIBE_TAGS).includes(url);
  if (!isTag && !/^https:\/\/[^\s"'<>{}]+$/i.test(url)) return false;
  return html.includes(`href="${escapeHtml(url)}"`);
}

export function findForbiddenChars(content: RenderContent): string[] {
  const all = [
    content.subject,
    content.preheader,
    ...content.blocks.flatMap((b) =>
      b.type === "image" ? [b.image.alt, b.image.overlay?.title ?? "", b.image.overlay?.text ?? ""] : [b.text, b.title, ...b.items],
    ),
  ].join("\n");
  return WRITING.forbiddenChars.filter((c) => all.includes(c));
}

export function stripForbiddenChars<T>(value: T): T {
  return JSON.parse(JSON.stringify(value).replace(/\s*[\u2014\u2013]\s*/g, ", ")) as T;
}
