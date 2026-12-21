import type { BrandProfile, VersionContent } from "../../shared/types.js";

// Deterministic checks on a text written by the AI.

function allText(c: VersionContent): string {
  return [c.subject, c.preheader, ...c.blocks.flatMap((b) => [b.text, b.title, ...b.items])].join("\n");
}

// Numbers: "1 336,50", "25 %", "4,5", "2027". Thousands spaces are removed, the comma becomes a dot.
export function extractNumbers(text: string): string[] {
  const out = new Set<string>();
  const cleaned = text.replace(/\]\([^)]*\)/g, "]").replace(/https?:\/\/\S+/g, "");
  for (const m of cleaned.matchAll(/\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?/g)) {
    const n = m[0].replace(/[ \u00a0\u202f]/g, "").replace(",", ".");
    out.add(String(Number(n)));
  }
  return [...out];
}

// Figures present in the version but absent from the brief, the answers and the brand profile.
export function numbersNotInSources(content: VersionContent, sources: string[]): string[] {
  const allowed = new Set(sources.flatMap(extractNumbers));
  return extractNumbers(allText(content)).filter((n) => !allowed.has(n));
}

export function versionWarnings(content: VersionContent, sources: string[]): string[] {
  const unknown = numbersNotInSources(content, sources);
  return unknown.length ? [`Chiffres absents du brief : ${unknown.join(", ")}`] : [];
}

// The template adds the greeting: it is removed if the AI wrote it anyway.
export function stripGreeting(content: VersionContent, brand: BrandProfile): VersionContent {
  const g = brand.greeting.trim();
  if (!g) return content;
  const blocks = content.blocks.map((b, i) => {
    if (i !== 0 || b.type !== "paragraph" || !b.text.trimStart().startsWith(g)) return b;
    return { ...b, text: b.text.trimStart().slice(g.length).trimStart() };
  });
  return { ...content, blocks: blocks.filter((b) => !(b.type === "paragraph" && !b.text.trim())) };
}

// ---------- Links ----------

// Host of a link (without "www."), or the link itself if it is unreadable. mailto: the domain of the address.
export function linkHost(url: string): string {
  const u = url.trim();
  if (/^mailto:/i.test(u)) return (u.split("@")[1] ?? u).split("?")[0].toLowerCase();
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return u.slice(0, 200);
  }
}

// Links of a version: buttons, [label](address) links and addresses written in plain text (mail
// clients make them clickable).
function extractLinks(c: VersionContent): string[] {
  const out = new Set<string>();
  for (const b of c.blocks) if (b.type === "button" && b.url.trim()) out.add(b.url.trim());
  const text = allText(c);
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) out.add(m[1]);
  for (const m of text.replace(/\]\([^)]*\)/g, "]").matchAll(/\b(?:https?:\/\/|mailto:)[^\s)<>"']+/gi)) out.add(m[0].replace(/[.,;:!?]+$/, ""));
  return [...out];
}

// Domains cited in a text: addresses, emails and domain names written on their own ("exemple.fr").
function hostsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:https?:\/\/)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24})\b/gi)) out.add(m[1].toLowerCase().replace(/^www\./, ""));
  return [...out];
}

// Domains of the version's links that are absent from the brief, the user's messages and the brand.
// A subdomain of a cited domain is accepted (www, app, news...).
export function linksNotInSources(content: VersionContent, sources: string[]): string[] {
  const allowed = new Set(sources.flatMap(hostsIn));
  const ok = (h: string) => [...allowed].some((a) => h === a || h.endsWith(`.${a}`));
  return [...new Set(extractLinks(content).map(linkHost))].filter((h) => !ok(h));
}
