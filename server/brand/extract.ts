// Deterministic extraction from pasted HTML: what the code can read without AI.

export interface HtmlFacts {
  logoUrl: string;
  unsubscribeUrl: string;
  unsubscribeLabel: string;
  fontFamily: string;
  colors: { value: string; count: number }[];
  buttonColor: string;
  backgroundColor: string;
  cardColor: string;
  footerColor: string;
  textColor: string;
  footerText: string;
  title: string;
  textContent: string;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#847;|&zwnj;/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

export function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|h\d|li)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export function extractHtmlFacts(html: string): HtmlFacts {
  const colorCounts = new Map<string, number>();
  for (const m of html.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const c = `#${m[1].toLowerCase()}`;
    colorCounts.set(c, (colorCounts.get(c) ?? 0) + 1);
  }
  const unsub =
    [...html.matchAll(/<a[^>]+href="([^"]+)"[^>]*>([^<]*)<\/a>/gi)].find((m) => /d[ée]sinscri|unsubscribe|opt.?out/i.test(m[2] + m[1])) ?? null;
  const logo = html.match(/<img[^>]+src="([^"]+)"/i);
  const font = html.match(/font-family:\s*([^;"]+)/i);
  // "background" or "background-color", on the cell that holds the button or on the link itself.
  const button = html.match(/<td[^>]*background(?:-color)?:\s*(#[0-9a-f]{3,6})[^>]*>\s*<a/i) ?? html.match(/<a[^>]*style="[^"]*background(?:-color)?:\s*(#[0-9a-f]{3,6})/i);
  const bg = html.match(/<body[^>]*background(?:-color)?:\s*(#[0-9a-f]{3,6})/i);
  const footerBlock = unsub ? html.slice(Math.max(0, html.lastIndexOf("<p", html.indexOf(unsub[0]))), html.indexOf(unsub[0])) : "";
  const title = html.match(/<title>([\s\S]*?)<\/title>/i);
  // Footer background: the last colored cell before the unsubscribe link.
  const beforeUnsub = unsub ? html.slice(0, html.indexOf(unsub[0])) : "";
  const footerCells = [...beforeUnsub.matchAll(/<td[^>]*background(?:-color)?:\s*(#[0-9a-f]{3,6})/gi)];
  // The card: the fixed-width table (width attribute or max-width) that has a background.
  const card = html.match(/<table[^>]*(?:max-width:\s*\d+px|width="\d+")[^>]*background(?:-color)?:\s*(#[0-9a-f]{3,6})/i);
  const textCounts = new Map<string, number>();
  for (const m of html.matchAll(/<p[^>]*font-size:\s*16px[^>]*color:\s*(#[0-9a-f]{3,6})/gi)) textCounts.set(m[1].toLowerCase(), (textCounts.get(m[1].toLowerCase()) ?? 0) + 1);
  return {
    logoUrl: logo?.[1] ?? "",
    unsubscribeUrl: unsub?.[1] ?? "",
    unsubscribeLabel: unsub ? decodeEntities(unsub[2]).trim() : "",
    fontFamily: font ? decodeEntities(font[1]).trim() : "",
    colors: [...colorCounts.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count })),
    buttonColor: button?.[1]?.toLowerCase() ?? "",
    backgroundColor: bg?.[1]?.toLowerCase() ?? "",
    cardColor: card?.[1]?.toLowerCase() ?? "",
    footerColor: footerCells.length ? footerCells[footerCells.length - 1][1].toLowerCase() : "",
    textColor: [...textCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "",
    footerText: htmlToText(footerBlock).trim(),
    title: title ? decodeEntities(title[1]).trim() : "",
    textContent: htmlToText(html),
  };
}
