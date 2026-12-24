import { and, eq } from "drizzle-orm";
import { INTEREST, PRODUCT, STAFF } from "../../shared/config.js";
import { integrationSpec, isConnectable } from "../../shared/integrations.js";
import { INTEREST_TEXT } from "../../shared/messages.js";
import { T } from "../db/scope.js";
import type { Db } from "../db/index.js";
import { UserError, type Ctx } from "../context.js";
import { seesWorkspace } from "../accounts/service.js";
import { uuidId } from "../lib/ids.js";
import { nowIso } from "../lib/time.js";

// Requests for a "coming soon" integration (beta in progress). Three channels, driven by configuration:
// 1. always: a row in the database (unique per user and provider);
// 2. if INTEREST_POSTHOG_KEY is set: integration_interest event sent by the server, with only the
//    account identifier (no email, no name);
// 3. if INTEREST_ALERT_WEBHOOK is set: short message to that webhook.
// Without configuration, no network call.

function soonProvider(provider: unknown): string {
  // "Mon outil n'y est pas" (my tool is not listed: free request, with the tool's name).
  if (provider === STAFF.otherProvider) return STAFF.otherProvider;
  const spec = integrationSpec(String(provider ?? ""));
  if (!spec || isConnectable(spec) || spec.example) throw new UserError(INTEREST_TEXT.notSoon, 400, "notSoon");
  return spec.id;
}

// Tool name of a free request: one line, no control characters, capped.
function cleanNote(v: unknown): string | null {
  const s = String(v ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s.slice(0, STAFF.otherMaxChars) : null;
}

export function myInterests(ctx: Ctx) {
  return ctx.scope
    .all(T.integrationInterest, eq(T.integrationInterest.userId, ctx.userId))
    .map((r) => ({ provider: r.provider, volume: r.volume, note: r.note ?? null, createdAt: r.createdAt }));
}

export async function addInterest(ctx: Ctx, input: { provider?: unknown; volume?: unknown; note?: unknown }) {
  const id = soonProvider(input.provider);
  const volume = (INTEREST.volumes as readonly string[]).includes(String(input.volume ?? "")) ? String(input.volume) : null;
  const note = id === STAFF.otherProvider ? cleanNote(input.note) : null;
  if (id === STAFF.otherProvider && (!note || note.length < STAFF.otherMinChars)) throw new UserError(INTEREST_TEXT.otherRequired, 400, "otherRequired");
  const existing = ctx.scope.one(T.integrationInterest, and(eq(T.integrationInterest.userId, ctx.userId), eq(T.integrationInterest.provider, id))!);
  if (existing) {
    // Already requested: only the volume and the tool name (free request) are refined, nothing goes out again.
    const patch = { ...(volume && volume !== existing.volume ? { volume } : {}), ...(note && note !== existing.note ? { note } : {}) };
    if (Object.keys(patch).length) ctx.scope.update(T.integrationInterest, patch, eq(T.integrationInterest.id, existing.id));
    return myInterests(ctx);
  }
  ctx.scope.insert(T.integrationInterest, { id: uuidId("in"), userId: ctx.userId, provider: id, volume, note, createdAt: nowIso() }, { ignoreConflict: true });
  await notify(ctx, id, volume, note).catch((e) => console.error("Demande d'intégration :", (e as Error).message));
  return myInterests(ctx);
}

export function removeInterest(ctx: Ctx, provider: string) {
  ctx.scope.delete(T.integrationInterest, and(eq(T.integrationInterest.userId, ctx.userId), eq(T.integrationInterest.provider, String(provider)))!);
  return myInterests(ctx);
}

async function notify(ctx: Ctx, provider: string, volume: string | null, note: string | null = null) {
  const { interestPosthogKey: key, interestAlertWebhook: hook } = ctx.runtime;
  const signal = () => AbortSignal.timeout(INTEREST.timeoutMs);
  if (key) {
    await ctx.deps.fetch(`${INTEREST.posthogHost}/i/v0/e/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        api_key: key,
        event: INTEREST.posthogEvent,
        distinct_id: ctx.userId,
        properties: { provider, volume, $process_person_profile: false },
      }),
      signal: signal(),
    });
  }
  if (hook) {
    const text = INTEREST_TEXT.alert
      .replace("{provider}", note ? `${integrationName(provider)} (${note})` : integrationName(provider))
      .replace("{account}", ctx.orgId)
      .replace("{volume}", volume ? (INTEREST_TEXT.volumes[volume] ?? volume) : INTEREST_TEXT.noVolume);
    await ctx.deps.fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }), signal: signal() });
  }
}

// Display name of a provider on the server side (alert, internal list): the identifier, formatted.
const NAMES: Record<string, string> = {
  [STAFF.otherProvider]: INTEREST_TEXT.otherName,
  sendgrid: "SendGrid",
  mailgun: "Mailgun",
  postmark: "Postmark",
  mailjet: "Mailjet",
  klaviyo: "Klaviyo",
  customerio: "Customer.io",
  loops: "Loops",
  activecampaign: "ActiveCampaign",
};
export function integrationName(id: string): string {
  return NAMES[id] ?? id;
}

// ---------- For us (npm run interest command) ----------

export function interestReport(db: Db) {
  const rows = db.$client
    .prepare(
      `SELECT i.provider, i.volume, i.note, i.created_at AS createdAt, u.email, o.name AS org, i.user_id AS userId, i.workspace_id AS workspaceId FROM integration_interest i
       LEFT JOIN "user" u ON u.id = i.user_id LEFT JOIN workspaces w ON w.id = i.workspace_id LEFT JOIN "organization" o ON o.id = w.org_id
       ORDER BY i.created_at DESC`,
    )
    .all() as {
    provider: string;
    volume: string | null;
    note: string | null;
    createdAt: string;
    email: string | null;
    org: string | null;
    userId: string | null;
    workspaceId: string | null;
  }[];
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.provider, (counts.get(r.provider) ?? 0) + 1);
  return { counts: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([provider, n]) => ({ provider, n })), rows };
}

// Prepares the announcement to the people who signed up for a provider (recipients and text). Sends nothing. Only the people who
// still have access to the workspace from which they requested "Me prévenir" (notify me) receive it (never a former member).
export function prepareInterestNotice(db: Db, provider: string) {
  const { rows } = interestReport(db);
  const recipients = [
    ...new Set(
      rows
        .filter((r) => r.provider === provider && r.email && r.userId && r.workspaceId && seesWorkspace({ db }, r.userId, r.workspaceId))
        .map((r) => r.email!),
    ),
  ];
  const text = INTEREST_TEXT.notice.replaceAll("{provider}", integrationName(provider)).replace("{product}", PRODUCT.name);
  return { provider, recipients, text };
}
