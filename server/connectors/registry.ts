import { showcaseContent } from "../demo/showcase.js";
import type { PlatformConnector, SourceConnector } from "./types.js";
import { brevoPlatform } from "./platforms/brevo.js";
import { mailchimpPlatform } from "./platforms/mailchimp.js";
import { hubspotPlatform } from "./platforms/hubspot.js";
import { sesPlatform } from "./platforms/ses.js";
import { resendPlatform } from "./platforms/resend.js";
// Direct send written from the documentation, never tried on a real account (shared/integrations.ts, unverified).
import { postmarkPlatform } from "./platforms/postmark.js";
import { sendgridPlatform } from "./platforms/sendgrid.js";
import { mailgunPlatform } from "./platforms/mailgun.js";
import { mailjetPlatform } from "./platforms/mailjet.js";
// Campaign connectors written from the documentation, never tried on a real account (unverified).
import { klaviyoPlatform } from "./platforms/klaviyo.js";
import { activecampaignPlatform } from "./platforms/activecampaign.js";
import { customerioPlatform } from "./platforms/customerio.js";
import { stripeSource } from "./sources/stripe.js";
import { posthogSource } from "./sources/posthog.js";
import { hubspotCrmSource } from "./sources/hubspot-crm.js";
import { pipedriveSource } from "./sources/pipedrive.js";
import { mongodbSource } from "./sources/mongodb.js";
import { csvSource } from "./sources/csv.js";
// E-commerce sources (unverified).
import { shopifySource } from "./sources/shopify.js";
import { woocommerceSource } from "./sources/woocommerce.js";
import { prestashopSource } from "./sources/prestashop.js";
import { examplePlatform, exampleSource } from "../data/example.js";
// Simulators of the demo account.
import { DEMO_PLATFORMS, DEMO_SOURCES } from "../demo/simulators.js";
// Measurement of each connector's steps (PostHog), when the call comes from a workspace.
import { instrumentPlatform, instrumentSource } from "../analytics/connectors.js";
import { isExampleProvider } from "../../shared/integrations.js";

// Implementations of the integrations declared in shared/integrations.ts (same identifier).

export const PLATFORM_CONNECTORS: PlatformConnector[] = [
  brevoPlatform,
  mailchimpPlatform,
  hubspotPlatform,
  sesPlatform,
  resendPlatform,
  examplePlatform,
  // Direct send (unverified).
  postmarkPlatform,
  sendgridPlatform,
  mailgunPlatform,
  mailjetPlatform,
  // Campaigns (unverified).
  klaviyoPlatform,
  activecampaignPlatform,
  customerioPlatform,
];
export const SOURCE_CONNECTORS: SourceConnector[] = [stripeSource, posthogSource, hubspotCrmSource, pipedriveSource, mongodbSource, csvSource, exampleSource];
// E-commerce sources (unverified), added separately to keep merges simple.
SOURCE_CONNECTORS.push(shopifySource, woocommerceSource, prestashopSource);

// Workspace that calls the connector (Ctx): its steps go to PostHog with the organization and the workspace.
type Caller = {
  demo?: boolean;
  userId?: string | null;
  orgId?: string | null;
  workspace?: { id: string };
  deps?: { demo?: { dataset?: string | null } };
};
// A demo organization with a data set is a showcase: it has its own simulators.
const inShowcase = (ctx: Caller) => !!ctx.deps?.demo?.dataset;
const callerOf = (ctx?: Caller) => (ctx?.workspace?.id ? { userId: ctx.userId ?? null, orgId: ctx.orgId ?? null, workspaceId: ctx.workspace.id } : null);

// In a demo organization (ctx.demo), only the simulators exist; a
// provider without a simulator is refused (never the real connector).
export const DEMO_ONLY_SIMULATED = "Compte de démonstration : seules les intégrations simulées se connectent";

export function getPlatform(id: string, ctx?: Caller): PlatformConnector {
  if (ctx?.demo) {
    const sim = (inShowcase(ctx) ? showcaseContent()?.platforms : DEMO_PLATFORMS)?.[id];
    if (!sim) throw new Error(DEMO_ONLY_SIMULATED);
    return sim;
  }
  const c = PLATFORM_CONNECTORS.find((x) => x.id === id);
  if (!c) throw new Error(`Logiciel de newsletter inconnu : ${id}`);
  const who = callerOf(ctx);
  return who && !isExampleProvider(id) ? instrumentPlatform(c, who) : c;
}

export function getSource(id: string, ctx?: Caller): SourceConnector {
  if (ctx?.demo) {
    const sim = (inShowcase(ctx) ? showcaseContent()?.sources : DEMO_SOURCES)?.[id];
    if (!sim) throw new Error(DEMO_ONLY_SIMULATED);
    return sim;
  }
  const c = SOURCE_CONNECTORS.find((x) => x.id === id);
  if (!c) throw new Error(`Source inconnue : ${id}`);
  const who = callerOf(ctx);
  return who && !isExampleProvider(id) ? instrumentSource(c, who) : c;
}
