// In-memory simulated Stripe: a fetch that answers like the Stripe API (shapes read in the documentation,
// version 2026-12-16.endive). No real call. Used by the billing tests.
import { BILLING } from "../../shared/config.js";
import { signPayload } from "../../server/billing/stripe.js";

type Obj = Record<string, any>;

// Decodes "a[b][0][c]=x&..." into an object (numeric indices give arrays).
export function parseForm(body: string): Obj {
  const root: Obj = {};
  for (const pair of body.split("&").filter(Boolean)) {
    const [k, v = ""] = pair.split("=");
    const key = decodeURIComponent(k);
    const value = decodeURIComponent(v.replace(/\+/g, " "));
    const parts = key.replace(/\]/g, "").split("[");
    let cur: any = root;
    parts.forEach((p, i) => {
      const last = i === parts.length - 1;
      const nextIsIndex = !last && /^\d+$/.test(parts[i + 1]);
      if (last) cur[p] = value;
      else {
        if (cur[p] === undefined) cur[p] = nextIsIndex ? [] : {};
        cur = cur[p];
      }
    });
  }
  return root;
}

const DAY = 86_400;

export class FakeStripe {
  products = new Map<string, Obj>();
  prices = new Map<string, Obj>();
  customers = new Map<string, Obj>();
  sessions = new Map<string, Obj>();
  subscriptions = new Map<string, Obj>();
  schedules = new Map<string, Obj>();
  portals = new Map<string, Obj>();
  portalSessions: Obj[] = [];
  calls: { method: string; path: string; params: Obj; key?: string }[] = [];
  private idem = new Map<string, Obj>();
  private seq = 0;
  // Stripe clock (seconds).
  clock = Math.floor(new Date("2026-12-21T10:00:00Z").getTime() / 1000);
  account = { id: "acct_test", object: "account", settings: { dashboard: { display_name: "Compte simulé" } }, business_profile: { name: "Compte simulé" } };

  id(prefix: string) {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(6, "0")}`;
  }

  get writes() {
    return this.calls.filter((c) => c.method === "POST");
  }

  fetch = (async (input: any, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = (init.method ?? "GET").toUpperCase();
    const path = url.pathname.replace(/^\/v1/, "");
    const params = method === "GET" ? parseForm(url.search.slice(1)) : parseForm(String(init.body ?? ""));
    const headers = (init.headers ?? {}) as Record<string, string>;
    const key = headers["Idempotency-Key"];
    this.calls.push({ method, path, params, key });
    if (!String(headers.Authorization ?? "").startsWith("Bearer sk_test_")) return this.reply(401, { error: { message: "Invalid API Key" } });
    if (method === "POST" && key && this.idem.has(key)) return this.reply(200, this.idem.get(key)!);
    try {
      const out = this.route(method, path, params);
      if (method === "POST" && key) this.idem.set(key, out);
      return this.reply(200, out);
    } catch (e) {
      const err = e as { status?: number; message: string };
      return this.reply(err.status ?? 400, { error: { message: err.message, type: "invalid_request_error" } });
    }
  }) as typeof fetch;

  private reply(status: number, body: unknown) {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }

  private notFound(): never {
    throw Object.assign(new Error("No such object"), { status: 404 });
  }

  private route(method: string, path: string, p: Obj): Obj {
    let m: RegExpExecArray | null;
    if (method === "GET" && path === "/account") return this.account;
    // Products
    if (method === "POST" && path === "/products") {
      if (this.products.has(p.id)) throw new Error("Product already exists");
      const prod = { id: p.id ?? this.id("prod"), object: "product", active: true, name: p.name, metadata: p.metadata ?? {} };
      this.products.set(prod.id, prod);
      return prod;
    }
    if ((m = /^\/products\/([^/]+)$/.exec(path))) {
      const prod = this.products.get(m[1]) ?? this.notFound();
      if (method === "POST")
        Object.assign(prod, {
          ...p,
          active: p.active === undefined ? prod.active : p.active === "true",
          metadata: { ...prod.metadata, ...(p.metadata ?? {}) },
        });
      return prod;
    }
    // Prices
    if (method === "GET" && path === "/prices") {
      const keys: string[] = p.lookup_keys ?? [];
      const data = [...this.prices.values()].filter(
        (x) => (!keys.length || keys.includes(x.lookup_key)) && (p.active === undefined || String(x.active) === p.active),
      );
      return { object: "list", data };
    }
    if (method === "POST" && path === "/prices") {
      if (p.transfer_lookup_key === "true") for (const x of this.prices.values()) if (x.lookup_key === p.lookup_key) x.lookup_key = null;
      const price = {
        id: this.id("price"),
        object: "price",
        active: true,
        currency: p.currency,
        unit_amount: Number(p.unit_amount),
        product: p.product,
        lookup_key: p.lookup_key ?? null,
        recurring: { interval: p.recurring?.interval, interval_count: 1 },
        tax_behavior: p.tax_behavior ?? "unspecified",
        metadata: p.metadata ?? {},
        type: "recurring",
      };
      this.prices.set(price.id, price);
      return price;
    }
    if ((m = /^\/prices\/([^/]+)$/.exec(path))) {
      const price = this.prices.get(m[1]) ?? this.notFound();
      if (method === "POST" && p.active !== undefined) price.active = p.active === "true";
      return price;
    }
    // Customers
    if (method === "POST" && path === "/customers") {
      const c = { id: this.id("cus"), object: "customer", name: p.name, email: p.email, metadata: p.metadata ?? {} };
      this.customers.set(c.id, c);
      return c;
    }
    // Checkout
    if (method === "POST" && path === "/checkout/sessions") {
      const s = {
        id: this.id("cs_test"),
        object: "checkout.session",
        status: "open",
        mode: p.mode,
        customer: p.customer,
        client_reference_id: p.client_reference_id,
        params: p,
        subscription: null,
        url: "",
      };
      s.url = `https://checkout.stripe.com/c/pay/${s.id}`;
      this.sessions.set(s.id, s);
      return s;
    }
    if ((m = /^\/checkout\/sessions\/([^/]+)\/expire$/.exec(path))) {
      const s = this.sessions.get(m[1]) ?? this.notFound();
      if (s.status !== "open") throw new Error("Only open sessions can be expired");
      s.status = "expired";
      return s;
    }
    // Subscriptions
    if ((m = /^\/subscriptions\/([^/]+)$/.exec(path))) {
      const sub = this.subscriptions.get(m[1]) ?? this.notFound();
      const out = structuredClone(sub);
      out.items.data[0].price = this.prices.get(sub.items.data[0].price);
      if (p.expand?.includes?.("schedule") && sub.schedule) out.schedule = this.schedules.get(sub.schedule);
      return out;
    }
    // Portal
    if (method === "GET" && path === "/billing_portal/configurations") return { object: "list", data: [...this.portals.values()] };
    if (method === "POST" && path === "/billing_portal/configurations") {
      const c = { id: this.id("bpc"), object: "billing_portal.configuration", active: true, ...p };
      this.portals.set(c.id, c);
      return c;
    }
    if ((m = /^\/billing_portal\/configurations\/([^/]+)$/.exec(path))) {
      const c = this.portals.get(m[1]) ?? this.notFound();
      Object.assign(c, p);
      return c;
    }
    if (method === "POST" && path === "/billing_portal/sessions") {
      if (!this.customers.has(p.customer)) this.notFound();
      const s = { id: this.id("bps"), object: "billing_portal.session", url: `https://billing.stripe.com/p/session/${this.seq}`, ...p };
      this.portalSessions.push(s);
      return s;
    }
    throw Object.assign(new Error(`Route simulée absente : ${method} ${path}`), { status: 404 });
  }

  // ---------- What Stripe does on its side (payment, portal, renewal) ----------

  priceFor(lookup: string) {
    return [...this.prices.values()].find((x) => x.lookup_key === lookup && x.active)!;
  }

  // Successful payment in Checkout: subscription active for one month.
  completeCheckout(sessionId: string) {
    const s = this.sessions.get(sessionId)!;
    const price = s.params.line_items[0].price;
    const sub = {
      id: this.id("sub"),
      object: "subscription",
      customer: s.customer,
      status: "active",
      metadata: s.params.subscription_data?.metadata ?? {},
      cancel_at_period_end: false,
      cancel_at: null,
      ended_at: null,
      schedule: null as string | null,
      items: { data: [{ id: this.id("si"), price, current_period_start: this.clock, current_period_end: this.clock + 31 * DAY }] },
    };
    this.subscriptions.set(sub.id, sub);
    s.status = "complete";
    s.subscription = sub.id;
    return sub;
  }

  setPrice(subId: string, priceId: string) {
    this.subscriptions.get(subId)!.items.data[0].price = priceId;
  }

  scheduleDowngrade(subId: string, priceId: string) {
    const sub = this.subscriptions.get(subId)!;
    const item = sub.items.data[0];
    const sch = {
      id: this.id("sub_sched"),
      object: "subscription_schedule",
      phases: [
        { start_date: item.current_period_start, end_date: item.current_period_end, items: [{ price: item.price }] },
        { start_date: item.current_period_end, end_date: null, items: [{ price: priceId }] },
      ],
    };
    this.schedules.set(sch.id, sch);
    sub.schedule = sch.id;
  }

  // Renewal: next period, next phase of the schedule applied.
  renew(subId: string) {
    const sub = this.subscriptions.get(subId)!;
    const item = sub.items.data[0];
    const sch = sub.schedule ? this.schedules.get(sub.schedule) : null;
    const next = sch?.phases.find((ph: Obj) => ph.start_date >= item.current_period_end);
    if (next) {
      item.price = next.items[0].price;
      sub.schedule = null;
    }
    item.current_period_start = item.current_period_end;
    item.current_period_end = item.current_period_end + 31 * DAY;
    if (sub.cancel_at_period_end) {
      sub.status = "canceled";
      sub.ended_at = item.current_period_start;
    }
    this.clock = item.current_period_start;
  }

  setStatus(subId: string, status: string) {
    this.subscriptions.get(subId)!.status = status;
  }

  // "old" style: cancel_at_period_end; current portal style (seen on the test account): cancel_at alone.
  cancelAtPeriodEnd(subId: string, style: "flag" | "date" = "flag") {
    const sub = this.subscriptions.get(subId)!;
    sub.cancel_at_period_end = style === "flag";
    sub.cancel_at = sub.items.data[0].current_period_end;
  }

  invoice(subId: string, status: "paid" | "open", extra: Obj = {}) {
    const sub = this.subscriptions.get(subId)!;
    return {
      id: this.id("in"),
      object: "invoice",
      customer: sub.customer,
      status,
      number: `TEST-${this.seq}`,
      total: this.prices.get(sub.items.data[0].price)?.unit_amount ?? 0,
      currency: "eur",
      created: this.clock,
      hosted_invoice_url: `https://invoice.stripe.com/i/${this.seq}`,
      invoice_pdf: `https://pay.stripe.com/invoice/${this.seq}/pdf`,
      parent: { type: "subscription_details", subscription_details: { subscription: subId } },
      ...extra,
    };
  }

  event(type: string, object: Obj, created = this.clock) {
    return { id: this.id("evt"), object: "event", type, created, livemode: false, data: { object } };
  }
}

export function signed(event: unknown, secret: string, nowSeconds: number) {
  const payload = JSON.stringify(event);
  return { payload, signature: signPayload(payload, secret, nowSeconds) };
}

export const WEBHOOK_SECRET = "whsec_test_simule_0123456789";
export const WEBHOOK_PATH = BILLING.webhookPath;
