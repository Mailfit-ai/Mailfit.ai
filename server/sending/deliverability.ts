import { platformSpec } from "../../shared/integrations.js";
import { SEND } from "../../shared/config.js";
import { authFor, detect, isConsumerDomain, nodeResolver, type DomainAuth } from "../dns/detect.js";
import type { SenderIdentity } from "../connectors/types.js";
import { getPlatform } from "../connectors/registry.js";
import { domainOf } from "../billing/quota.js";
import type { Ctx } from "../context.js";
import { configOf, platformRow } from "../connections/service.js";

// Sender: identities verified at the provider (offered as choices) and domain authentication
// (SPF, DKIM, DMARC) read from DNS, with a clear verdict before the first send.

const identityCache = new Map<string, { at: number; list: SenderIdentity[] }>();

async function senderIdentities(ctx: Ctx): Promise<SenderIdentity[] | null> {
  const row = platformRow(ctx);
  if (!row || row.status !== "ok") return null;
  const connector = getPlatform(row.provider, ctx);
  if (!connector.senders) return null;
  const hit = identityCache.get(row.id);
  if (hit && Date.now() - hit.at < SEND.identitiesCacheMs) return hit.list;
  try {
    const list = await connector.senders(configOf(ctx, row), ctx.deps);
    identityCache.set(row.id, { at: Date.now(), list });
    return list;
  } catch {
    return null;
  }
}

// Is the address verified at the provider? null = the provider does not say.
function isVerified(list: SenderIdentity[] | null, email: string): boolean | null {
  if (!list) return null;
  const e = email.trim().toLowerCase();
  const domain = domainOf(e);
  return list.some((i) => i.verified && (i.kind === "email" ? i.value === e : i.value === domain || (domain ?? "").endsWith(`.${i.value}`)));
}

export interface SenderReport {
  email: string;
  domain: string | null;
  consumer: boolean;
  identities: SenderIdentity[] | null;
  verified: boolean | null;
  auth: DomainAuth | null;
  senderCapability: "read" | "none" | null;
  replyTo: "separate" | "sameAsFrom" | null;
}

export async function senderReport(ctx: Ctx, email: string): Promise<SenderReport> {
  const row = platformRow(ctx);
  const spec = row ? platformSpec(row.provider) : undefined;
  const domain = domainOf(email);
  const identities = await senderIdentities(ctx);
  const verified = email ? isVerified(identities, email) : null;
  let auth: DomainAuth | null = null;
  if (domain && row && !isConsumerDomain(domain)) {
    const d = await detect(domain, ctx.deps.dns ?? nodeResolver());
    const fromProvider = identities?.find((i) => i.kind === "domain" && (i.value === domain || domain.endsWith(`.${i.value}`)))?.dkim;
    if (d) auth = authFor(d, row.provider, fromProvider);
  }
  return {
    email,
    domain,
    consumer: !!domain && isConsumerDomain(domain),
    identities,
    verified,
    auth,
    senderCapability: spec?.capabilities.delivery.senders ?? null,
    replyTo: spec?.capabilities.delivery.replyTo ?? null,
  };
}
