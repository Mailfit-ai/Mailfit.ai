import { sleep } from "../server/lib/time.js";
// Import benchmark: providers simulated locally (no network call). The response shapes are
// the ones the real connectors read (Stripe, PostHog, Amazon SES, Resend), with realistic pagination
// and a response time per page. Contacts are generated on demand, deterministically, without keeping
// everything in memory on the simulator side.

export interface FakeOptions {
  contacts: number;
  // Simulated response time of a page, in milliseconds.
  latencyMs: number;
  // Address prefix (two workspaces import different contacts).
  prefix: string;
}

const COUNTRIES = ["FR", "BE", "CH", "CA", "DE", "ES", "IT", "US", "GB", "NL"];
const PLANS = ["prod_start", "prod_pro", "prod_team"];
const TZ = ["Europe/Paris", "Europe/Brussels", "America/Montreal", "Europe/Berlin", "America/New_York"];
const REF = Date.parse("2026-12-21T09:00:00Z") / 1000;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const emailOf = (prefix: string, i: number) => `${prefix}${i}@bench.example`;
const uuidOf = (i: number) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const indexOfUuid = (u: string) => parseInt(u.slice(24), 16);
const cusId = (i: number) => `cus_${String(i).padStart(9, "0")}`;

// ---------- Stripe (customers, subscriptions, invoices; limit 100, starting_after) ----------
// Realistic size: a real Stripe customer weighs about 1 KB in JSON, a subscription 4 to 5 KB (items, prices,
// plan, settings), an invoice 4 to 6 KB (lines, totals, addresses). The fields the connector does not read
// are reproduced by filler objects of a similar shape (many small properties).

function filler(i: number, fields: number): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (let k = 0; k < fields; k++) {
    o[`field_${k}`] = k % 4 === 0 ? null : k % 4 === 1 ? i + k : k % 4 === 2 ? `valeur_${k}_${i % 97}` : { enabled: k % 2 === 0, status: "unset", amount: k };
  }
  return o;
}

function stripeCustomer(o: FakeOptions, i: number) {
  return {
    id: cusId(i),
    object: "customer",
    email: emailOf(o.prefix, i),
    name: `Client ${i}`,
    created: REF - (i % 900) * 86_400,
    currency: "eur",
    address: {
      city: `Ville ${i % 300}`,
      country: COUNTRIES[i % COUNTRIES.length],
      line1: `${i} rue de l'Exemple`,
      line2: null,
      postal_code: "75000",
      state: null,
    },
    invoice_settings: { custom_fields: null, default_payment_method: `pm_${i}`, footer: null, rendering_options: null },
    metadata: { source: "bench", segment: `s${i % 7}` },
    ...filler(i, 24),
  };
}

function stripeSubscription(i: number) {
  const plan = PLANS[i % PLANS.length];
  return {
    id: `sub_${String(i).padStart(9, "0")}`,
    object: "subscription",
    customer: cusId(i),
    status: i % 7 === 0 ? "canceled" : i % 11 === 0 ? "trialing" : "active",
    created: REF - (i % 600) * 86_400,
    canceled_at: i % 7 === 0 ? REF - (i % 90) * 86_400 : null,
    items: {
      object: "list",
      data: [
        {
          id: `si_${i}`,
          quantity: 1 + (i % 3),
          price: {
            id: `price_${plan}`,
            product: plan,
            unit_amount: 900 + (i % 5) * 1000,
            currency: "eur",
            recurring: { interval: i % 4 === 0 ? "year" : "month", interval_count: 1, usage_type: "licensed" },
            ...filler(i, 20),
          },
          plan: { id: `price_${plan}`, amount: 900 + (i % 5) * 1000, ...filler(i, 20) },
          ...filler(i, 15),
        },
      ],
      has_more: false,
    },
    ...filler(i, 60),
  };
}

// One paid invoice per customer (at most maxInvoices read by the connector).
function stripeInvoice(i: number) {
  return {
    id: `in_${String(i).padStart(9, "0")}`,
    object: "invoice",
    customer: cusId(i),
    status: "paid",
    amount_paid: 900 + (i % 5) * 1000,
    currency: "eur",
    created: REF - (i % 380) * 86_400,
    status_transitions: { paid_at: REF - (i % 380) * 86_400 },
    billing_reason: i % 3 === 0 ? "subscription_create" : "subscription_cycle",
    lines: {
      object: "list",
      data: [{ id: `il_${i}`, amount: 900, price: filler(i, 20), period: { start: REF, end: REF }, ...filler(i, 20) }],
      has_more: false,
    },
    customer_address: { city: `Ville ${i % 300}`, country: COUNTRIES[i % COUNTRIES.length] },
    ...filler(i, 70),
  };
}

async function stripe(o: FakeOptions, url: URL): Promise<Response> {
  await sleep(o.latencyMs);
  const path = url.pathname.replace(/^\/v1\//, "");
  const limit = Number(url.searchParams.get("limit") ?? 10);
  const after = url.searchParams.get("starting_after");
  const start = after ? Number(after.replace(/^\D+_/, "")) + 1 : 0;
  const make =
    path === "customers" ? (i: number) => stripeCustomer(o, i) : path === "subscriptions" ? stripeSubscription : path === "invoices" ? stripeInvoice : null;
  if (!make) return json({ error: { message: "Unrecognized request URL" } }, 404);
  const data = [];
  for (let i = start; i < o.contacts && data.length < limit; i++) data.push(make(i));
  return json({ object: "list", data, has_more: start + data.length < o.contacts, url: `/v1/${path}` });
}

// ---------- PostHog (HogQL queries: persons by key, activity by batch) ----------

async function posthog(o: FakeOptions, init: RequestInit): Promise<Response> {
  const q: string = JSON.parse(String(init.body)).query.query;
  if (/SELECT count\(\) FROM persons/.test(q)) {
    await sleep(o.latencyMs);
    return json({ columns: ["count()"], results: [[o.contacts]] });
  }
  if (/FROM persons/.test(q)) {
    // A page of 10,000 persons: the PostHog database takes longer than a small Stripe page.
    await sleep(o.latencyMs * 5);
    const limit = Number(/LIMIT (\d+)/.exec(q)?.[1] ?? 100);
    const after = /toUUID\('([0-9a-f-]+)'\)/.exec(q)?.[1];
    const start = after ? indexOfUuid(after) + 1 : 0;
    const results: unknown[][] = [];
    for (let i = start; i < o.contacts && results.length < limit; i++) {
      results.push([
        uuidOf(i),
        emailOf(o.prefix, i),
        new Date((REF - (i % 60) * 3600) * 1000).toISOString(),
        TZ[i % TZ.length],
        COUNTRIES[i % COUNTRIES.length],
        `Ville ${i % 300}`,
      ]);
    }
    return json({ columns: ["id", "email", "last_seen_at", "timezone", "country", "city"], results });
  }
  if (/FROM events/.test(q)) {
    await sleep(o.latencyMs * 3);
    const ids = [...q.matchAll(/'([0-9a-f-]{36})'/g)].map((m) => m[1]);
    const results: unknown[][] = [];
    // Six rows (hour, weekday or weekend) per person: realistic usage over 30 days.
    for (const id of ids) {
      const i = indexOfUuid(id);
      for (let k = 0; k < 6; k++) results.push([id, (8 + i + k * 3) % 24, k === 5, 1 + ((i + k) % 9)]);
    }
    return json({ columns: ["person_id", "hour", "weekend", "events"], results });
  }
  return json({ error: "unknown query" }, 400);
}

// ---------- Resend (simulated direct send, during an import) ----------

export interface SendLog {
  at: number[];
}

async function resend(url: URL, init: RequestInit, log: SendLog): Promise<Response> {
  if (url.pathname === "/domains") return json({ data: [{ name: "example.com", status: "verified" }] });
  if (url.pathname === "/contacts") return json({ data: [], has_more: false });
  if (url.pathname === "/emails" && init.method === "POST") {
    await sleep(40);
    log.at.push(Date.now());
    return json({ id: `re_${log.at.length}` });
  }
  return json({}, 404);
}

// Connectors' fetch: each provider host has its simulator; everything else is refused.
export function fakeFetch(byHost: Record<string, FakeOptions>, sendLog: SendLog): typeof fetch {
  return (async (input: any, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    if (url.host === "api.stripe.com" && byHost.stripe) return stripe(optionsFor(byHost, "stripe", init), url);
    if (/posthog\.com$/.test(url.host) && byHost.posthog) return posthog(optionsFor(byHost, "posthog", init), init);
    if (url.host === "api.resend.com") return resend(url, init, sendLog);
    return json({ error: "banc d'essai : hôte non simulé" }, 404);
  }) as typeof fetch;
}

// Two workspaces import at the same time: the key (Stripe) or the project (PostHog) tells which one.
function optionsFor(byHost: Record<string, FakeOptions>, provider: "stripe" | "posthog", init: RequestInit): FakeOptions {
  const auth = String((init.headers as Record<string, string> | undefined)?.Authorization ?? "");
  return (auth.endsWith("_b") && byHost[`${provider}_b`]) || byHost[provider];
}

// ---------- Amazon SES (AWS client replaced: ListContacts in pages of 1000) ----------

export function fakeSes(byKey: Record<string, FakeOptions>) {
  return (config: Record<string, string>) => ({
    async send(command: any) {
      const name = command?.constructor?.name ?? "";
      const input = command?.input ?? {};
      const o = byKey[config.accessKeyId] ?? Object.values(byKey)[0];
      await sleep(o.latencyMs);
      switch (name) {
        case "GetAccountCommand":
          return {
            SendQuota: { Max24HourSend: 500_000, SentLast24Hours: 0, MaxSendRate: 14 },
            SendingEnabled: true,
            ProductionAccessEnabled: true,
            EnforcementStatus: "HEALTHY",
          };
        case "ListEmailIdentitiesCommand":
          return { EmailIdentities: [{ IdentityName: "bench.example", IdentityType: "DOMAIN", VerificationStatus: "SUCCESS", SendingEnabled: true }] };
        case "GetConfigurationSetEventDestinationsCommand":
          return { EventDestinations: [{ Name: "sns", Enabled: true, MatchingEventTypes: ["BOUNCE", "COMPLAINT", "OPEN", "CLICK", "SUBSCRIPTION"] }] };
        case "ListSuppressedDestinationsCommand":
          return { SuppressedDestinationSummaries: [] };
        case "ListContactListsCommand":
          return { ContactLists: [{ ContactListName: "bench" }] };
        case "ListContactsCommand": {
          const start = input.NextToken ? Number(input.NextToken) : 0;
          const size = Number(input.PageSize ?? 1000);
          const Contacts = [];
          for (let i = start; i < o.contacts && Contacts.length < size; i++)
            Contacts.push({ EmailAddress: emailOf(o.prefix, i), UnsubscribeAll: i % 40 === 0 });
          const next = start + Contacts.length;
          return { Contacts, NextToken: next < o.contacts ? String(next) : undefined };
        }
        default:
          return {};
      }
    },
  });
}

// ---------- Generated CSV (8 columns, like a CRM export) ----------

export function csvLines(o: Pick<FakeOptions, "contacts" | "prefix">): Generator<string> {
  return (function* () {
    yield "email,prenom,nom,ville,pays,plan,inscrit_le,achats\n";
    for (let i = 0; i < o.contacts; i++) {
      yield `${emailOf(o.prefix, i)},Prenom${i % 500},Nom${i},Ville ${i % 300},${COUNTRIES[i % COUNTRIES.length]},${PLANS[i % 3]},2025-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")},${i % 17}\n`;
    }
  })();
}
