import { FIELD_NAMES } from "../../shared/messages.js";
import { BRAND_TEXT } from "../../shared/messages.js";
import { eq } from "drizzle-orm";
import { BRAND_PALETTE_DEFAULTS, LIMITS, UNSUBSCRIBE_TAGS, WRITING } from "../../shared/config.js";
import { platformSpec } from "../../shared/integrations.js";
import { ERR } from "../../shared/messages.js";
import type { BrandProfile } from "../../shared/types.js";
import { T } from "../db/scope.js";
import { defaultWritingRules, EMPTY_BRAND, mergeWritingRules } from "./defaults.js";
import { sanitizeBrand } from "./sanitize.js";
import { analyzeBrand, run } from "../ai/tasks.js";
import { loadPrompt } from "../ai/provider.js";
import { SiteBrandSchema } from "../ai/schemas.js";
import { domainOfEmail, isConsumerDomain, readSite } from "./site.js";
import { applyPalette, knownAccent, paletteColors, paletteIds } from "./styles.js";
import type { ColorCandidate } from "./color-candidates.js";
import { imageByUrl, importLogo } from "../media/service.js";
import { getPlatform } from "../connectors/registry.js";
import { renderEmailHtml } from "../render/email.js";
import { UserError, type Ctx } from "../context.js";
import { requirePermission } from "../accounts/service.js";
import { configOf, platformRow } from "../connections/service.js";
import { uiLanguageVars } from "../intelligence/lang.js";
import { aiLogger } from "../ai/log.js";
import { dataBlock } from "../ai/untrusted.js";
import { nowIso } from "../lib/time.js";

// What a site reading found, kept with the proposal so that one click corrects it: the brand color candidates
// (the first preselected), the logos copied into the images, and the palette preselected.
interface SiteChoices {
  url: string;
  colors: ColorCandidate[];
  // light: a logo made for a dark background (shown on a dark tile).
  logos: { url: string; width: number; height: number; kind: string; light?: boolean }[];
  brandColor: string;
  palette: string;
}

export interface BrandProposal {
  profile: BrandProfile;
  samples: string[];
  learnedFrom: string;
  site?: SiteChoices;
}

export function getBrand(ctx: Ctx): { profile: BrandProfile; samples: string[]; analyzed: boolean; learnedFrom: string; proposal: BrandProposal | null } {
  const row = ctx.scope.one(T.brandProfiles, eq(T.brandProfiles.workspaceId, ctx.workspace.id));
  const proposal = row?.proposal ? (JSON.parse(row.proposal) as BrandProposal) : null;
  const saved = row ? (JSON.parse(row.data) as Partial<BrandProfile> | null) : null;
  if (!row || !saved) return { profile: EMPTY_BRAND, samples: [], analyzed: false, learnedFrom: "", proposal };
  return { profile: { ...EMPTY_BRAND, ...saved }, samples: JSON.parse(row.samples), analyzed: true, learnedFrom: row.learnedFrom, proposal };
}

export function saveBrand(ctx: Ctx, profile: BrandProfile, samples?: string[], learnedFrom?: string) {
  requirePermission(ctx.role, "editBrand");
  const existing = getBrand(ctx);
  const data = JSON.stringify(sanitizeBrand(profile));
  const s = JSON.stringify(samples ?? existing.samples);
  // A brand set by hand is not "learned from the pasted newsletters".
  const from = learnedFrom ?? (existing.learnedFrom || "hand");
  ctx.scope.upsert(T.brandProfiles, { data, samples: s, learnedFrom: from, updatedAt: nowIso() }, [T.brandProfiles.workspaceId], {
    data,
    samples: s,
    learnedFrom: from,
    updatedAt: nowIso(),
  });
  return getBrand(ctx);
}

// What the AI proposes for the brand never applies on its own: the proposal waits for the user's
// approval (Brand > Apply), and the current profile stays in use until then.
function saveProposal(ctx: Ctx, proposal: BrandProposal | null) {
  const value = proposal ? JSON.stringify(proposal) : null;
  if (!ctx.scope.one(T.brandProfiles, eq(T.brandProfiles.workspaceId, ctx.workspace.id))) {
    ctx.scope.insert(T.brandProfiles, { data: "null", samples: "[]", learnedFrom: "", updatedAt: nowIso(), proposal: value });
  } else ctx.scope.update(T.brandProfiles, { proposal: value, updatedAt: nowIso() }, eq(T.brandProfiles.workspaceId, ctx.workspace.id));
}

export function dismissProposal(ctx: Ctx) {
  requirePermission(ctx.role, "editBrand");
  saveProposal(ctx, null);
  return getBrand(ctx);
}

// Profile used for rendering: in campaigns mode, the unsubscribe link is the provider's tag.
export function renderBrand(ctx: Ctx): BrandProfile {
  const brand = getBrand(ctx).profile;
  const row = platformRow(ctx);
  const tag = row ? UNSUBSCRIBE_TAGS[row.provider] : undefined;
  const mode = row ? platformSpec(row.provider)?.capabilities.send : undefined;
  if (tag && (mode === "campaigns" || mode === "manual")) return { ...brand, unsubscribeUrl: tag };
  return brand;
}

export function brandPreview(profile: BrandProfile, title = ""): string {
  return renderEmailHtml(
    {
      subject: BRAND_TEXT.previewSubject,
      preheader: "",
      blocks: [
        ...(title ? [{ type: "heading" as const, text: title, title: "", url: "", items: [] }] : []),
        { type: "paragraph", text: BRAND_TEXT.previewParagraph, title: "", url: "", items: [] },
        { type: "list", text: "", title: "", url: "", items: [...BRAND_TEXT.previewItems] },
        { type: "button", text: BRAND_TEXT.previewButton, title: "", url: "https://example.com", items: [] },
        { type: "callout", text: BRAND_TEXT.previewCalloutText, title: BRAND_TEXT.previewCalloutTitle, url: "", items: [] },
      ],
    },
    profile,
  );
}

export async function analyzeBrandSamples(ctx: Ctx, samples: string[], learnedFrom = "manual", demoKey = "") {
  requirePermission(ctx.role, "editBrand");
  const list = Array.isArray(samples) ? samples : [];
  const clean = list
    .map((s) => String(s ?? "").trim())
    .filter(Boolean)
    .slice(0, LIMITS.brandSamples);
  if (clean.length === 0) throw new UserError(ERR.pasteNewsletter);
  if (clean.some((s) => s.length > LIMITS.brandSampleChars)) throw new UserError(`${ERR.tooLong}${FIELD_NAMES.newsletter}`);
  const profile = sanitizeBrand(await analyzeBrand(ctx.ai, clean, aiLogger(ctx), demoKey));
  saveProposal(ctx, { profile, samples: clean, learnedFrom });
  return getBrand(ctx);
}

// The style is learned automatically from the past campaigns of the newsletter software.
export async function learnBrandFromPlatform(ctx: Ctx) {
  const row = platformRow(ctx);
  if (!row) throw new UserError(ERR.noPlatform);
  const platform = getPlatform(row.provider, ctx);
  if (!platform.pastCampaigns) throw new UserError(ERR.noPastCampaigns);
  const past = await platform.pastCampaigns(configOf(ctx, row), ctx.deps);
  const samples = past.map((c) => c.html || c.text).filter(Boolean);
  if (samples.length === 0) throw new UserError(ERR.noPastCampaigns);
  return analyzeBrandSamples(ctx, samples, "platform", row.provider);
}

// ---------- Design without history (CONCEPTION.md, section 4.5) ----------

// The parts of a proposal that can be applied separately (the rest of the current profile is kept).
const BRAND_PARTS = {
  colors: ["colors", "fontFamily", "structure"],
  identity: ["brandName", "logoUrl"],
  writing: ["tone", "greeting", "signOff", "formulas", "writingRules"],
  footer: ["unsubscribeUrl", "unsubscribeLabel", "footerText"],
} as const satisfies Record<string, readonly (keyof BrandProfile)[]>;
export type BrandPart = keyof typeof BRAND_PARTS;

export interface SiteChoice {
  brandColor?: string;
  palette?: string;
  // "" for no logo, or one of the logos found on the site.
  logoUrl?: string;
}

// Applies all or part of the proposal. Without "parts", everything. After a site reading, the choice made on the
// screen (brand color, palette, logo) is applied to the proposal first.
export function acceptProposalParts(ctx: Ctx, parts?: string[], choice?: SiteChoice) {
  requirePermission(ctx.role, "editBrand");
  const { proposal, profile, analyzed } = getBrand(ctx);
  if (!proposal) throw new UserError(ERR.noProposal, 409);
  const chosen = (parts?.length ? parts : Object.keys(BRAND_PARTS)).filter((p): p is BrandPart => p in BRAND_PARTS);
  if (chosen.length === 0) throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.parts}`);
  const proposed = choice && proposal.site ? withSiteChoice(ctx, proposal.profile, proposal.site, choice) : proposal.profile;
  const next: BrandProfile = analyzed ? { ...profile } : { ...EMPTY_BRAND };
  for (const part of chosen) for (const k of BRAND_PARTS[part]) (next as any)[k] = (proposed as any)[k];
  if (chosen.includes("identity")) for (const k of ["logoWidth", "logoHeight", "logoAlt"] as const) (next as any)[k] = proposed[k];
  // An empty field in the proposal does not empty the current profile.
  for (const k of ["brandName", "logoUrl", "unsubscribeUrl", "footerText", "tone"] as const) if (!next[k] && profile[k]) next[k] = profile[k];
  if (!next.logoUrl) for (const k of ["logoWidth", "logoHeight", "logoAlt"] as const) (next as any)[k] = profile.logoUrl ? profile[k] : undefined;
  saveBrand(ctx, next, proposal.samples, proposal.learnedFrom);
  saveProposal(ctx, null);
  return getBrand(ctx);
}

function withSiteChoice(ctx: Ctx, p: BrandProfile, site: SiteChoices, choice: SiteChoice): BrandProfile {
  const brandColor = /^#[0-9a-f]{6}$/i.test(String(choice.brandColor ?? "")) ? String(choice.brandColor).toLowerCase() : site.brandColor;
  const palette = paletteIds().includes(String(choice.palette)) ? String(choice.palette) : site.palette;
  const out = applyPalette(p, palette, brandColor) ?? p;
  if (choice.logoUrl === undefined) return out;
  // A logo found on the site, or one uploaded on the screen (an image of this workspace).
  const uploaded = choice.logoUrl ? imageByUrl(ctx, choice.logoUrl) : null;
  const logo = site.logos.find((l) => l.url === choice.logoUrl) ?? (uploaded ? { url: uploaded.url, width: uploaded.width, height: uploaded.height } : undefined);
  if (!logo && choice.logoUrl !== "") throw new UserError(`${ERR.invalidOption}${FIELD_NAMES.logo}`);
  const alt = uploaded?.alt || p.brandName || undefined;
  return { ...out, logoUrl: logo?.url ?? "", logoWidth: logo?.width, logoHeight: logo?.height, logoAlt: logo ? alt : undefined };
}

// Domain proposed for reading the site: the workspace's sender address, otherwise the email of the signed-in person.
export function siteSuggestion(ctx: Ctx) {
  const userEmail = (ctx.db.$client.prepare('SELECT email FROM "user" WHERE id = ?').get(ctx.userId) as { email: string } | undefined)?.email ?? "";
  const fromDomain = domainOfEmail(ctx.workspace.fromEmail);
  const domain = fromDomain && !isConsumerDomain(fromDomain) ? fromDomain : domainOfEmail(userEmail);
  const consumer = !domain || isConsumerDomain(domain);
  return { domain: consumer ? "" : domain, url: consumer ? "" : `https://${domain}`, consumer };
}

function siteUrl(raw: string): URL {
  const s = String(raw ?? "").trim();
  if (!s || s.length > LIMITS.nameChars * 4) throw new UserError(ERR.siteUrlInvalid);
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new UserError(ERR.siteUrlInvalid);
  }
  if (!/^https?:$/.test(url.protocol) || (!url.hostname.includes(".") && !ctxAllowsBareHost(url.hostname))) throw new UserError(ERR.siteUrlInvalid);
  if (isConsumerDomain(url.hostname)) throw new UserError(ERR.siteConsumerDomain);
  return url;
}

const ctxAllowsBareHost = (h: string) => h === "localhost";

// Site font, with safe fonts behind it (email clients do not have web fonts).
function emailFont(siteFont: string, fallback: string): string {
  const first = siteFont.split(",")[0]?.trim().replace(/["']/g, "");
  if (!first || !/^[A-Za-z0-9 _.-]{2,60}$/.test(first)) return fallback;
  const serif = /serif/i.test(siteFont) && !/sans/i.test(siteFont);
  return `'${first}', ${serif ? "Georgia, 'Times New Roman', serif" : "Helvetica, Arial, sans-serif"}`;
}

export async function learnBrandFromSite(ctx: Ctx, raw: string) {
  requirePermission(ctx.role, "editBrand");
  const url = siteUrl(raw);
  const facts = await readSite(url.toString(), ctx.deps.allowPrivateHosts ?? []).catch((e: Error) => {
    throw new UserError(`${ERR.siteUnreachable}${e.message}`, 422, "siteUnreachable");
  });
  const current = getBrand(ctx);
  // The AI reads the tone only. Colors and logo are read by the code: the same site always gives the same result.
  const ai = await run(
    ctx.ai,
    {
      task: "site-brand",
      system: loadPrompt("site-brand", { prenom: "{{prenom}}", ...uiLanguageVars(ctx) }),
      // Brand site: third-party text, presented as data.
      user: dataBlock({
        adresse: facts.url,
        titre: facts.title,
        description: facts.description,
        nomDuSite: facts.siteName,
        texteDeLaPage: facts.text,
      }),
      schema: SiteBrandSchema,
      fast: true,
      demoKey: "*",
    },
    aiLogger(ctx),
    (v) => (WRITING.forbiddenChars.some((c) => JSON.stringify(v).includes(c)) ? ["Tiret long interdit"] : []),
  );
  const brandName = ai.brandName || facts.siteName || current.profile.brandName;
  // Logos copied into the workspace's images; one that cannot be kept (quota, checks) is skipped.
  const logos: SiteChoices["logos"] = [];
  for (const l of facts.logos) {
    const m = await importLogo(ctx, l.data, brandName).catch(() => null);
    if (m && !logos.some((x) => x.url === m.url)) logos.push({ url: m.url, width: m.width, height: m.height, kind: l.kind, ...(l.light ? { light: true } : {}) });
  }
  // The share image is offered, never preselected: it is a banner, not a logo. A logo made for a dark background is
  // preselected only when the palette preselected is dark (it would not show on a light one).
  const logo = logos.find((l) => l.kind !== "share" && (!l.light || facts.darkPage));
  // A color seen only "often" is offered, never preselected.
  const strong = facts.colors.find((c) => c.sources.some((k) => k !== "frequent"));
  const brandColor = strong?.value ?? BRAND_PALETTE_DEFAULTS.ink;
  const palette = facts.darkPage ? BRAND_PALETTE_DEFAULTS.dark : BRAND_PALETTE_DEFAULTS.light;
  const base: BrandProfile = {
    ...(current.analyzed ? current.profile : EMPTY_BRAND),
    brandName,
    logoUrl: logo?.url ?? (current.analyzed ? current.profile.logoUrl : ""),
    logoWidth: logo ? logo.width : current.profile.logoWidth,
    logoHeight: logo ? logo.height : current.profile.logoHeight,
    logoAlt: logo ? brandName : current.profile.logoAlt,
    tone: ai.tone,
    greeting: firstNameTag(ai.greeting) || EMPTY_BRAND.greeting,
    signOff: ai.signOff || EMPTY_BRAND.signOff,
    writingRules: mergeWritingRules(defaultWritingRules(), ai.writingRules),
  };
  const styled = applyPalette(base, palette, brandColor) ?? base;
  const profile = sanitizeBrand({ ...styled, fontFamily: emailFont(facts.fontFamily, styled.fontFamily) });
  const site: SiteChoices = { url: facts.url, colors: facts.colors, logos, brandColor, palette };
  saveProposal(ctx, { profile, samples: current.samples, learnedFrom: "site", site });
  return { ...getBrand(ctx), site };
}

// The first-name variable is always written {{prenom}}, whatever form is proposed (<prénom>, {prénom}...).
function firstNameTag(s: string): string {
  return s.replace(/<\s*pr[ée]nom\s*>|\{\{?\s*pr[ée]nom\s*\}?\}|\[\s*pr[ée]nom\s*\]|<\s*first ?name\s*>|\{\{?\s*first_?name\s*\}?\}/gi, "{{prenom}}");
}

// Gallery of ready-made palettes for one brand color (the one given, else the client's), shown with the client's
// name and logo. source "proposal": on top of the proposal waiting for validation.
export function styleGallery(ctx: Ctx, query: { accent?: unknown; source?: unknown } = {}) {
  const { profile, analyzed, proposal } = getBrand(ctx);
  const from = query.source === "proposal" && proposal ? proposal.profile : analyzed ? profile : EMPTY_BRAND;
  const base: BrandProfile = { ...from, brandName: from.brandName || profile.brandName || ctx.workspace.name };
  const asked = String(query.accent ?? "").toLowerCase();
  const brandColor = /^#[0-9a-f]{6}$/.test(asked) ? asked : knownAccent(base) || BRAND_PALETTE_DEFAULTS.ink;
  return paletteIds().map((id) => {
    const p = applyPalette(base, id, brandColor)!;
    return { id, colors: p.colors, fontFamily: p.fontFamily, preview: brandPreview(p, p.brandName) };
  });
}

export function proposeStyle(ctx: Ctx, id: string, accent?: string) {
  requirePermission(ctx.role, "editBrand");
  const { profile, analyzed, samples } = getBrand(ctx);
  const base: BrandProfile = { ...(analyzed ? profile : EMPTY_BRAND), brandName: profile.brandName || ctx.workspace.name };
  const brandColor = /^#[0-9a-f]{6}$/i.test(String(accent ?? "")) ? String(accent) : knownAccent(profile) || BRAND_PALETTE_DEFAULTS.ink;
  if (!paletteColors(id, brandColor)) throw new UserError(ERR.unknownStyle);
  saveProposal(ctx, { profile: sanitizeBrand(applyPalette(base, id, brandColor)!), samples, learnedFrom: "style" });
  return getBrand(ctx);
}

// Live preview of a manual setting, without saving anything.
export function livePreview(profile: BrandProfile): string {
  return brandPreview(sanitizeBrand(profile));
}
