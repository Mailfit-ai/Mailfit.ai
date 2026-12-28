// Connector analytics (sending software and sources): each step called at a provider goes to PostHog, success
// and failure, with the common properties of shared/analytics.ts (CONNECTOR_PROPS). An unexpected error
// (an exception that is not a ConnectorError: bug reading a response) also goes out as $exception, with the
// tool and the step. Without PostHog, nothing is wrapped (no cost). Nothing can make the action fail.
import { CONNECTOR_STEPS, connectorErrorMessage, errorClassOf, type EventProps } from "../../shared/analytics.js";
import { integrationSpec } from "../../shared/integrations.js";
import { ConnectorError, type PlatformConnector, type SourceConnector } from "../connectors/types.js";
import { UserError } from "../context.js";
import { analyticsEnabled, captureError, track, type Who } from "./index.js";

export type Family = "platform" | "source";
type Common = EventProps<"connector_step">;

// Common properties of a tool (identifier, family, never tried on a real account).
export function toolProps(provider: string, family: Family): Common {
  return { provider, family, unverified: !!integrationSpec(provider)?.unverified };
}

// Properties of an error: HTTP code, stable class, masked and truncated message.
export function errorProps(e: unknown): Common {
  const ce = e instanceof ConnectorError ? e : null;
  const net = !ce && /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|EHOSTUNREACH/i.test(String((e as Error)?.message ?? ""));
  const timeout = !ce && /TimeoutError|AbortError/.test(String((e as Error)?.name ?? ""));
  return {
    http_status: ce?.status ?? null,
    error_class: ce ? errorClassOf(ce) : net ? "network" : timeout ? "timeout" : "unknown",
    error_message: connectorErrorMessage(e),
  };
}

// An exception that is not a classified connector error: likely bug, sent to error tracking.
export function captureConnectorException(e: unknown, provider: string, family: Family, step: string, who?: Who) {
  // Classified connector error, or a refusal already written for the client: not a bug.
  if (!e || e instanceof ConnectorError || e instanceof UserError) return;
  captureError(e, { ...toolProps(provider, family), step, source: "connector" }, who);
}

const countOf = (v: unknown): number | null => {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.records)) return o.records.length;
    if (Array.isArray(o.collections)) return o.collections.length;
    if (typeof o.contacts === "number") return o.contacts;
    if (typeof o.missing === "number") return o.missing;
  }
  return null;
};

// A wrapped method: duration, outcome, number of items (size of the address list for addContacts).
function wrap<F extends (...a: any[]) => Promise<any>>(fn: F, name: string, provider: string, family: Family, who: Who): F {
  const step = CONNECTOR_STEPS[name] ?? name;
  return (async (...args: any[]) => {
    const started = Date.now();
    const input =
      name === "addContacts" && Array.isArray(args[3])
        ? args[3].length
        : name === "createList" && Number.isFinite(Number(args[2]?.size))
          ? Number(args[2].size)
          : null;
    try {
      const out = await fn(...args);
      emit({ ...toolProps(provider, family), step, ok: true, duration_ms: Date.now() - started, count: input ?? countOf(out) }, who);
      return out;
    } catch (e) {
      emit({ ...toolProps(provider, family), step, ok: false, duration_ms: Date.now() - started, count: input, ...errorProps(e) }, who);
      captureConnectorException(e, provider, family, step, who);
      throw e;
    }
  }) as F;
}

function emit(props: Common, who: Who) {
  try {
    track("connector_step", props, { ...who, channel: "system" });
  } catch {
    // never an exception toward the action
  }
}

// A step measured outside the wrapper (direct test send: direct.send is not wrapped, it goes out per wave).
export async function measureStep<T>(provider: string, family: Family, step: string, who: Who, fn: () => Promise<T>): Promise<T> {
  if (!analyticsEnabled() || integrationSpec(provider)?.example) return fn();
  return wrap(fn, step, provider, family, who)();
}

// Wrapped methods. Reading contacts (readAudience, pull) goes into sync_completed; the direct send of an email
// (direct.send) goes out aggregated per wave (send_wave, server/sending/engine.ts).
const PLATFORM_METHODS = ["test", "pastCampaigns", "senders", "stats"] as const;
const CAMPAIGN_METHODS = ["createList", "addContacts", "createCampaign", "setContent", "updateCampaign", "sendCampaign", "campaignStatus", "sendTest"] as const;
const DIRECT_METHODS = ["ratePerSecond", "suppressedEmails", "account"] as const;
const SOURCE_METHODS = ["test", "discover"] as const;

function wrapAll<T extends object>(obj: T, names: readonly string[], provider: string, family: Family, who: Who): T {
  const out: any = { ...obj };
  for (const n of names) if (typeof out[n] === "function") out[n] = wrap(out[n], n, provider, family, who);
  return out;
}

export function instrumentPlatform(c: PlatformConnector, who: Who): PlatformConnector {
  if (!analyticsEnabled()) return c;
  const out = wrapAll(c, PLATFORM_METHODS, c.id, "platform", who);
  if (c.campaigns) out.campaigns = wrapAll(c.campaigns, CAMPAIGN_METHODS, c.id, "platform", who);
  if (c.direct) out.direct = wrapAll(c.direct, DIRECT_METHODS, c.id, "platform", who);
  return out;
}

export function instrumentSource(c: SourceConnector, who: Who): SourceConnector {
  if (!analyticsEnabled()) return c;
  return wrapAll(c, SOURCE_METHODS, c.id, "source", who);
}
