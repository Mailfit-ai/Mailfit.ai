import { call } from "./api";

// Contact enrichment from their company (server/enrich/routes.ts). Types aligned with the server.

interface EnrichResult {
  contacts: number;
  professional: number;
  companies: number;
  enriched: number;
  traits: { attr: string; values: number }[];
}

export interface EnrichState {
  available: boolean;
  // Local edition only: the service the user brings a key for (null in the hosted edition).
  provider: { name: string; url: string; keySet: boolean } | null;
  auto: boolean;
  summary: { contacts: number; companies: number; professional: number; ignored: number; known: number; knownShare: number } | null;
  job: {
    id: string;
    trigger: "manual" | "auto";
    status: "running" | "waiting" | "done" | "cancelled" | "failed";
    position: number | null;
    total: number;
    done: number;
    found: number;
    createdAt: string;
    finishedAt: string | null;
    result: EnrichResult | null;
  } | null;
  capped: { until: string } | null;
  suggestAuto: number;
  quickPending: number;
  sourceLabel: string;
  pollMs: number;
}

export interface ContactEnrich {
  status?: "done" | "queued" | "waiting" | "personal" | "unavailable";
  quick: { status: string; reason: string | null; waitUntil: string | null } | null;
  enriched?: boolean;
}

export const enrichApi = {
  state: () => call<EnrichState>("GET", "/enrich"),
  start: () => call<EnrichState>("POST", "/enrich", {}),
  cancel: () => call<EnrichState>("POST", "/enrich/cancel", {}),
  setAuto: (enabled: boolean) => call<EnrichState>("PUT", "/enrich/auto", { enabled }),
  contact: (email: string) => call<ContactEnrich>("GET", `/enrich/contact?email=${encodeURIComponent(email)}`),
  enrichContact: (email: string) => call<ContactEnrich>("POST", "/enrich/contact", { email }),
};
