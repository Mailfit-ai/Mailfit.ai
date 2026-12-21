import { languageOf } from "../../shared/locales.js";
import { OUR_UNSUBSCRIBE_TAG, UNSUBSCRIBE_LABELS, UNSUBSCRIBE_TAGS } from "../../shared/config.js";
import { platformSpec, type DeliveryCapabilities, type PlatformSpec } from "../../shared/integrations.js";
import type { BrandProfile, VersionContent } from "../../shared/types.js";
import { getPlatform } from "../connectors/registry.js";
import type { Config, PlatformConnector } from "../connectors/types.js";
import { renderEmailHtml, renderEmailText, type RenderContent } from "../render/email.js";
import { badgeMarkers, badgeState, withBadge } from "../render/badge.js";
import { personalize, providerFieldMap, translateTags } from "../render/merge.js";
import { getBrand } from "../brand/service.js";
import { configOf, platformRow } from "../connections/service.js";
import type { Ctx } from "../context.js";
import { editionAllows } from "../env.js";
import { rebaseMedia } from "../media/service.js";
import { publicAddress } from "./local-address.js";
import { accountKeyOf, domainOf } from "../billing/quota.js";
import type { FreeKeys } from "../billing/quota.js";

// Final rendering of a version, as it goes out: brand, unsubscribe link according to the registry (the provider's
// tag or our page), product notice (according to showsBadge), personal fields translated for the provider
// (campaign mode) or kept as neutral tags to be replaced recipient by recipient (direct mode).

export interface SendSetup {
  row: ReturnType<typeof platformRow>;
  spec: PlatformSpec | null;
  connector: PlatformConnector | null;
  config: Config;
  delivery: DeliveryCapabilities | null;
  direct: boolean;
  // Product notice: shown at rendering (badge), imposed by the free plan (free, checked before the send).
  badge: boolean;
  free: boolean;
  landingUrl: string;
  // Address of the unsubscribe page and of the images in what leaves (server/sending/local-address.ts).
  linksBase: string;
  fields: Map<string, string>;
  brand: BrandProfile;
  // Language of the brand: the workspace's ("fr").
  brandLanguage: string;
}

export function sendSetup(ctx: Ctx): SendSetup {
  const row = platformRow(ctx);
  const ok = row && row.status === "ok" ? row : null;
  const spec = ok ? (platformSpec(ok.provider) ?? null) : null;
  const delivery = spec?.capabilities.delivery ?? null;
  const brand = getBrand(ctx).profile;
  const badge = badgeState(ctx.db, ctx.workspace.id, ctx.deps.now());
  let unsubscribeUrl = brand.unsubscribeUrl;
  if (spec && delivery) unsubscribeUrl = delivery.unsubscribe === "ours" ? OUR_UNSUBSCRIBE_TAG : (UNSUBSCRIBE_TAGS[spec.id] ?? brand.unsubscribeUrl);
  // Attributes known to the provider (to translate the personal fields into its syntax).
  const attrs = new Set<string>();
  if (ok) {
    const sample = ctx.scope
      .prepare("SELECT attrs FROM source_records WHERE workspace_id = @ws AND connection_id = @cid LIMIT 200")
      .all<{ attrs: string }>({ cid: ok.id });
    for (const r of sample) for (const k of Object.keys(JSON.parse(r.attrs))) attrs.add(k);
  }
  return {
    row: ok ?? undefined,
    spec,
    connector: ok ? getPlatform(ok.provider, ctx) : null,
    config: ok ? configOf(ctx, ok) : {},
    delivery,
    direct: spec?.capabilities.send === "direct",
    badge: badge.shown,
    free: badge.locked,
    landingUrl: ctx.runtime.landingUrl,
    linksBase: publicAddress(ctx),
    fields: providerFieldMap(delivery?.mergeTags ?? "ours", attrs),
    brand: { ...brand, unsubscribeUrl },
    brandLanguage: languageOf(ctx.workspace.language),
  };
}

export interface Finalized {
  // What goes out (direct mode: neutral tags, replaced at send time; campaigns: the provider's syntax).
  html: string;
  text: string;
  subject: string;
  preheader: string;
  // Preview: tags replaced for an example recipient.
  previewHtml: string;
  unsubscribeTag: string;
}

// The brand in the version's language: phrases translated by the AI, default unsubscribe label translated.
// Languages: the brand is written in the workspace's language (brandLanguage); a version in another language
// receives the phrases translated by the AI and the unsubscribe label of its language.
export function brandForLanguage(brand: BrandProfile, content: Pick<VersionContent, "greeting" | "signOff">, lang: string, brandLanguage = "fr"): BrandProfile {
  if (lang.slice(0, 2) === brandLanguage.slice(0, 2)) return brand;
  const label = brand.unsubscribeLabel.trim();
  const defaultLabel = !label || Object.values(UNSUBSCRIBE_LABELS).includes(label);
  return {
    ...brand,
    // Without a provided translation, never a French phrase in another language: no greeting,
    // the brand name as the signature.
    greeting: content.greeting?.trim() || "",
    signOff: content.signOff?.trim() || brand.brandName,
    unsubscribeLabel: defaultLabel ? (UNSUBSCRIBE_LABELS[lang.slice(0, 2)] ?? UNSUBSCRIBE_LABELS.en) : brand.unsubscribeLabel,
  };
}

export function finalizeVersion(setup: SendSetup, content: RenderContent, lang: string, sample: Record<string, string> = {}): Finalized {
  const brand = brandForLanguage(setup.brand, content, lang, setup.brandLanguage);
  let html = renderEmailHtml(content, brand, lang);
  // Self-hosted edition: images rendered before a public address was set follow it.
  if (editionAllows("localAddressGuard")) html = rebaseMedia(html, setup.linksBase);
  let text = renderEmailText(content, brand, lang);
  if (setup.badge) ({ html, text } = withBadge(html, text, lang, setup.brand.colors.background, setup.landingUrl));
  const previewHtml = personalize(html, sample, true);
  const translate = (s: string) => (setup.direct || !setup.delivery ? s : translateTags(s, setup.delivery.mergeTags, setup.fields));
  return {
    html: translate(html),
    text: translate(text),
    subject: translate(content.subject),
    preheader: translate(content.preheader),
    previewHtml,
    unsubscribeTag: setup.brand.unsubscribeUrl,
  };
}

// Blocking check only when the notice is imposed (free plan): on a paid plan it is a
// choice, its absence never blocks a send.
export function requiredMarkers(setup: SendSetup, lang: string): string[] {
  return setup.free ? badgeMarkers(lang, setup.landingUrl) : [];
}

// What links free organizations to each other (sender domain, sending account).
export function freeKeys(setup: SendSetup, fromEmail: string): FreeKeys {
  const secret = setup.spec?.fields.find((f) => f.type === "secret")?.key;
  return { fromDomain: domainOf(fromEmail), accountKey: setup.row && secret ? accountKeyOf(setup.row.provider, setup.config[secret]) : null };
}
