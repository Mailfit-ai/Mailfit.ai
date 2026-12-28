import { eq } from "drizzle-orm";
import { API, AUTOMATION, ENRICH } from "../../shared/config.js";
import { API_ERR, AUTOMATION_ERR } from "../../shared/messages.js";
import { UserError, type Ctx } from "../context.js";
import { T } from "../db/scope.js";
import { requirePermission } from "../accounts/service.js";
import { featureEnabled, featureRefusal } from "../accounts/features.js";
import { listVersions } from "../newsletters/service.js";
import { ApiError } from "../api/http.js";
import * as models from "../api/models.js";
import { automationState, breakerStats, resumeAutomation } from "./breaker.js";
import { sendSetup } from "../sending/prepare.js";
import { eventLabels, eventNames, eventPropertyNames, eventView, eventsOf, ingestEvent, setEventLabel } from "./events.js";
import { emitSimulated, posthogNames, pollSource, setSource, sourceRow, sourcesState, SIMULATED_POSTHOG_NAMES } from "./sources.js";
import { kickAutomation } from "./engine.js";
import { draftWorkflow } from "./draft.js";
import * as hooks from "./webhook-trigger.js";
import { isWebhookEventName, offeredLinks } from "../../shared/workflow.js";
import * as wf from "./workflows.js";
import { autoEnabled, lookupFor } from "../enrich/service.js";
import type { Req, Route, RouteMethod } from "../http/route.js";
import { monthCounter, traceOf } from "../personalization/service.js";
import { personalizationEditor, previewTemplate } from "../personalization/preview.js";
import { writeTemplate } from "./write-template.js";
import { viewPeople, viewTemplate } from "../personalization/viewer.js";
import type { FastifyInstance } from "fastify";
import type { Services } from "../context.js";

// UI routes for transactional emails and for the state of automated sends ("automation" feature).
// Without the feature (free plan): 403 planRequired. The services are the API ones (server/api/models.ts).

async function requireAutomation(ctx: Ctx) {
  if (await featureEnabled(ctx, ctx.orgId, "automation")) return;
  const r = featureRefusal("automation");
  throw new UserError(r.message, r.status, r.code);
}

// Errors from the API services (ApiError) become UI errors (message in the user's language).
async function ui<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError) {
      const err = new UserError(e.message, e.status, e.code);
      (err as UserError & { details?: unknown }).details = e.details;
      throw err;
    }
    throw e;
  }
}

export function directReady(ctx: Ctx): boolean {
  const setup = sendSetup(ctx);
  return !!(setup.row && setup.connector?.direct && setup.direct);
}

// Newsletters a template can be made from: written versions and nothing blocking.
function candidates(ctx: Ctx) {
  const rows = ctx.scope.all(T.newsletters);
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return rows.slice(0, 50).flatMap((n) => {
    const written = listVersions(ctx, n.id).filter((x) => x.version).length;
    return written ? [{ id: n.id, name: n.name, versions: written }] : [];
  });
}

export function registerAutomationRoutes(route: Route) {
  const r = (method: RouteMethod, url: string, fn: (ctx: Ctx, req: Req) => unknown) =>
    route(method, url, async (ctx, req) => {
      await requireAutomation(ctx);
      return ui(() => fn(ctx, req));
    });

  r("get", "/api/automation/state", (ctx) => {
    const st = automationState(ctx);
    return {
      paused: !!st?.pausedAt,
      pausedAt: st?.pausedAt ?? null,
      detail: st?.detail ?? null,
      stats: breakerStats(ctx),
      breaker: AUTOMATION.breaker,
      caps: {
        perRecipientPerTemplateDay: AUTOMATION.perRecipientPerTemplateDay,
        workspaceDailyCap: AUTOMATION.workspaceDailyCap,
        duplicateWindowSeconds: AUTOMATION.duplicateWindowSeconds,
      },
      direct: directReady(ctx),
      counts: models.automationCounts(ctx),
      personalization: monthCounter(ctx),
    };
  });
  r("post", "/api/automation/resume", (ctx) => {
    requirePermission(ctx.role, "manageOrganization");
    resumeAutomation(ctx);
    return { ok: true };
  });

  r("get", "/api/unit-emails", (ctx) => ({ data: models.listModels(ctx, { limit: 100 }).data, candidates: candidates(ctx), direct: directReady(ctx) }));
  r("get", "/api/unit-emails/cost", (ctx, req) => models.modelCost(ctx, String(req.query?.newsletterId ?? "")));
  r("post", "/api/unit-emails", (ctx, req) => {
    const b = req.body ?? {};
    if (!b.kind) throw new ApiError(400, "kindRequired", AUTOMATION_ERR.kindRequired);
    return models.createModel(ctx, {
      newsletterId: String(b.newsletterId ?? ""),
      name: b.name,
      kind: b.kind,
      variables: b.variables,
      allowedDomains: b.allowedDomains,
      categoryId: b.categoryId,
    });
  });
  // "New email" from what it must say: the AI writes the versions, its questions come back to the screen.
  r("post", "/api/unit-emails/write", (ctx, req) => {
    const b = req.body ?? {};
    if (!b.kind) throw new ApiError(400, "kindRequired", AUTOMATION_ERR.kindRequired);
    return writeTemplate(ctx, b);
  });
  r("get", "/api/unit-emails/:id", (ctx, req) => {
    const m = models.getModel(ctx, req.params.id);
    // What the email is for (the text it was written from) and the workflows that send it.
    const nl = ctx.scope.one(T.newsletters, eq(T.newsletters.id, m.newsletterId));
    const brief = nl ? String((JSON.parse(nl.brief) as { text?: string }).text ?? "") : "";
    const workflows = ctx.scope
      .all(T.workflows)
      .filter((w) => !w.archivedAt)
      .filter((w) =>
        (JSON.parse(w.graph) as { steps?: { type: string; templateId?: string }[] }).steps?.some((st) => st.type === "send" && st.templateId === m.id),
      )
      .map((w) => ({ id: w.id, name: w.name, status: w.status }));
    return { ...m, brief, workflows };
  });
  r("patch", "/api/unit-emails/:id", (ctx, req) => models.updateModel(ctx, req.params.id, req.body ?? {}));
  r("delete", "/api/unit-emails/:id", (ctx, req) => models.archiveModel(ctx, req.params.id));
  // Try with a person: chosen version and why, rendered email. Nothing is sent.
  r("post", "/api/unit-emails/:id/try", (ctx, req) => {
    const b = req.body ?? {};
    const out = models.renderModelFor(ctx, req.params.id, { email: b.email || undefined, traits: b.traits ?? {}, variables: b.variables ?? {} });
    return { version: out.choice, subject: out.subject, html: out.html, text: out.text };
  });
  // Send me this try: the person's version, to the signed-in user's address.
  r("post", "/api/unit-emails/:id/test", async (ctx, req) => {
    const b = req.body ?? {};
    const me = ctx.db.$client.prepare('SELECT email FROM "user" WHERE id = ?').get(ctx.userId) as { email: string } | undefined;
    if (!me?.email) throw new ApiError(400, "testNoAddress", AUTOMATION_ERR.testNoAddress);
    return models.sendModel(
      ctx,
      req.params.id,
      { email: b.email || me.email, traits: b.traits ?? {}, variables: b.variables ?? {} },
      { source: "test", testTo: me.email },
    );
  });
  r("get", "/api/unit-emails/:id/results", (ctx, req) => models.modelResults(ctx, req.params.id));
  r("get", "/api/unit-emails/:id/log", (ctx, req) => models.modelSendLog(ctx, req.params.id, req.query?.q ? String(req.query.q) : undefined));
  r("get", "/api/unit-emails/:id/revisions", (ctx, req) => models.modelRevisions(ctx, req.params.id));
  // Personalization per person: what can be opened to the AI, and the preview on a few real contacts (no credit).
  r("get", "/api/unit-emails/:id/personalization", (ctx, req) => personalizationEditor(ctx, req.params.id));
  r("post", "/api/unit-emails/:id/personalization/preview", (ctx, req) => previewTemplate(ctx, req.params.id, req.body ?? {}));
  // The email viewer: the email as it leaves, for a group or one person (no credit, nothing sent), and the people offered.
  r("post", "/api/unit-emails/:id/view", (ctx, req) => viewTemplate(ctx, req.params.id, req.body ?? {}));
  r("get", "/api/unit-emails/:id/people", (ctx, req) => viewPeople(ctx, req.params.id, String(req.query?.q ?? "")));
  // What was sent to one person (adapted zones), from the results of a template or a workflow.
  r("get", "/api/automation/sends/:sendId/personalization", (ctx, req) => {
    const out = traceOf(ctx, req.params.sendId);
    if (!out) throw new UserError(API_ERR.notFound, 404, "notFound");
    return out;
  });

  // ---------- Events ----------
  r("get", "/api/automation/events", (ctx, req) => ({
    sources: sourcesState(ctx),
    names: eventNames(ctx),
    recent: eventsOf(ctx, { name: req.query?.name ? String(req.query.name) : undefined, email: req.query?.email ? String(req.query.email) : undefined }).map(
      eventView,
    ),
    stripeTypes: Object.entries(AUTOMATION.sources.stripe).map(([type, name]) => ({ type, name })),
    internalNames: Object.values(AUTOMATION.sources.internal),
    devTools: !ctx.runtime.production || !!ctx.demo,
    labels: eventLabels(ctx),
  }));
  // The name shown for an event received through the API or a webhook (empty: back to its technical name).
  r("put", "/api/automation/event-labels", (ctx, req) => {
    requirePermission(ctx.role, "editNewsletters");
    return { labels: setEventLabel(ctx, req.body?.name, req.body?.label) };
  });
  r("put", "/api/automation/sources/:source", (ctx, req) =>
    setSource(ctx, req.params.source, { enabled: req.body?.enabled === true, events: Array.isArray(req.body?.events) ? req.body.events : undefined }),
  );
  r("get", "/api/automation/sources/posthog/names", async (ctx) => ({ names: await posthogNames(ctx) }));
  // Poll a source right now (on-screen button).
  r("post", "/api/automation/sources/:source/poll", async (ctx, req) => {
    requirePermission(ctx.role, "manageIntegrations");
    const row = sourceRow(ctx, req.params.source);
    if (!row?.enabled) throw new UserError(AUTOMATION_ERR.sourceUnknown, 404, "notFound");
    const res = await pollSource(ctx, row);
    void kickAutomation(ctx);
    return { ...res, sources: sourcesState(ctx) };
  });
  // Development and demo: fake Stripe and PostHog events (read by the poll, cursor included) or
  // an API event. Not found in production outside the demo.
  r("post", "/api/automation/dev/emit", async (ctx, req) => {
    if (ctx.runtime.production && !ctx.demo) throw new UserError(API_ERR.routeNotFound, 404, "notFound");
    const b = req.body ?? {};
    const source = String(b.source ?? "api");
    const email = String(b.email ?? "")
      .trim()
      .toLowerCase();
    const now = ctx.deps.now().toISOString();
    if (source === "stripe" || source === "posthog") {
      const name = source === "stripe" ? (AUTOMATION.sources.stripe[String(b.type)] ?? "") : `posthog.${String(b.type ?? SIMULATED_POSTHOG_NAMES[0])}`;
      if (!name) throw new UserError(AUTOMATION_ERR.eventName, 400, "invalidEventName");
      emitSimulated(ctx.scope.workspaceId, source, {
        name,
        email: email || null,
        properties: b.properties ?? {},
        occurredAt: b.occurredAt ?? now,
        dedupKey: `${source}:sim_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      });
      const row = sourceRow(ctx, source);
      const res = row?.enabled ? await pollSource(ctx, row) : null;
      void kickAutomation(ctx);
      return { queued: true, polled: res };
    }
    const r2 = ingestEvent(
      ctx,
      { name: String(b.name ?? ""), email, properties: b.properties ?? {}, occurredAt: b.occurredAt ?? null, dedupKey: b.dedupKey ?? null },
      "test",
    );
    void kickAutomation(ctx);
    return r2;
  });

  // ---------- Workflows ----------
  const groupsOf = (ctx: Ctx, id: string, cohorts: string) => {
    const rows = ctx.scope.all(T.apiModelVersions, eq(T.apiModelVersions.modelId, id));
    const at = (cohortId: string) => {
      const i = cohorts.indexOf(`"${cohortId}"`);
      return i < 0 ? Number.MAX_SAFE_INTEGER : i;
    };
    const sorted = rows.sort((a, b) => at(a.cohortId) - at(b.cohortId));
    const groups = sorted.map((v) => ({ cohortId: v.cohortId, name: v.cohortName, subject: v.subject }));
    // Web addresses written in its versions: offered by the "A cliqué sur le lien" condition (clicked the link).
    const links = offeredLinks(sorted.flatMap((v) => [...v.content.matchAll(/https?:\/\/[^\s"'<>()[\]\\]+/g)].map((m) => m[0].replace(/[.,;:!?]+$/, ""))));
    return { subject: groups[0]?.subject ?? "", groups: groups.map(({ cohortId, name }) => ({ cohortId, name })), links };
  };
  // Templates offered in the editor (kind, variables, groups that read the company) and known event names.
  const editorData = (ctx: Ctx) => {
    const company = Object.values(ENRICH.attrs) as string[];
    const templates = ctx.scope
      .prepare("SELECT id, name, kind, variables, cohorts FROM api_models WHERE workspace_id = @ws AND archived_at IS NULL ORDER BY created_at DESC")
      .all<{ id: string; name: string; kind: string; variables: string; cohorts: string }>()
      .map((m) => ({
        id: m.id,
        name: m.name,
        kind: m.kind,
        variables: JSON.parse(m.variables),
        usesCompany: company.some((a) => m.cohorts.includes(`"${a}"`)),
        // Its groups in their order, and the first one's subject: what the canvas card and the step panel show.
        ...groupsOf(ctx, m.id, m.cohorts),
      }));
    const seen = eventNames(ctx).filter((n) => !isWebhookEventName(n.name));
    const names = new Set<string>([...seen.map((n) => n.name), ...Object.values(AUTOMATION.sources.stripe), ...Object.values(AUTOMATION.sources.internal)]);
    // Triggers offered on the canvas, by origin: the connected sources (on or off), the names received through the API.
    const sources = sourcesState(ctx);
    const state = (id: string) => sources.find((x) => x.id === id);
    const stripe = state("stripe");
    const posthog = state("posthog");
    const triggers = {
      stripe: {
        enabled: !!stripe?.enabled,
        connected: !!stripe?.connected,
        names: (stripe?.events.length ? stripe.events : Object.keys(AUTOMATION.sources.stripe)).map((type) => AUTOMATION.sources.stripe[type]).filter(Boolean),
      },
      posthog: {
        enabled: !!posthog?.enabled,
        connected: !!posthog?.connected,
        names: [...new Set([...(posthog?.events ?? []).map((n) => `posthog.${n}`), ...seen.filter((n) => n.source === "posthog").map((n) => n.name)])],
      },
      internal: { enabled: !!state("internal")?.enabled, connected: true, names: Object.values(AUTOMATION.sources.internal) },
      api: { names: seen.filter((n) => n.source === "api" || n.source === "mcp" || n.source === "test").map((n) => n.name) },
    };
    // Characteristics known in the workspace (contacts, the API's contacts): offered by the fields that name one.
    // Properties each event usually carries: a send step's variables of the same name are filled by them.
    const eventProperties = Object.fromEntries([...names].map((n) => [n, eventPropertyNames(ctx, n)]).filter(([, l]) => l.length));
    return {
      templates,
      eventNames: [...names],
      eventLabels: eventLabels(ctx),
      eventProperties,
      traitNames: wf.contactFieldNames(ctx),
      triggers,
      enrichAuto: autoEnabled(ctx),
      enrichAvailable: !!lookupFor(ctx),
      direct: directReady(ctx),
      provider: sendSetup(ctx).row?.provider ?? null,
    };
  };
  r("get", "/api/workflows", (ctx) => ({ data: wf.listWorkflows(ctx), ...editorData(ctx) }));
  r("post", "/api/workflows", (ctx, req) => wf.createWorkflow(ctx, req.body ?? {}));
  // "Describe your workflow": draft proposed by the AI, never activated.
  r("post", "/api/workflows/draft", (ctx, req) => draftWorkflow(ctx, (req.body ?? {}).text, editorData(ctx)));
  r("get", "/api/workflows/runs/:runId", (ctx, req) => wf.runLog(ctx, req.params.runId));
  r("get", "/api/workflows/:id", (ctx, req) => ({ ...wf.getWorkflow(ctx, req.params.id), checklist: wf.checklist(ctx, req.params.id), ...editorData(ctx) }));
  r("patch", "/api/workflows/:id", (ctx, req) => {
    const out = wf.updateWorkflow(ctx, req.params.id, req.body ?? {});
    return { ...out, checklist: wf.checklist(ctx, out.id) };
  });
  r("delete", "/api/workflows/:id", (ctx, req) => wf.archiveWorkflow(ctx, req.params.id));
  r("post", "/api/workflows/:id/activate", (ctx, req) => wf.activateWorkflow(ctx, req.params.id));
  r("post", "/api/workflows/:id/pause", (ctx, req) => wf.pauseWorkflow(ctx, req.params.id));
  r("post", "/api/workflows/:id/resume", (ctx, req) => {
    const out = wf.resumeWorkflow(ctx, req.params.id);
    void kickAutomation(ctx);
    return out;
  });
  r("post", "/api/workflows/:id/simulate", async (ctx, req) => {
    const out = await wf.simulateWorkflow(ctx, req.params.id, req.body ?? {});
    return { ...out, checklist: wf.checklist(ctx, req.params.id) };
  });
  r("get", "/api/workflows/:id/results", (ctx, req) => wf.workflowResults(ctx, req.params.id));
  r("get", "/api/workflows/:id/runs", (ctx, req) => ({
    data: wf.workflowRuns(ctx, req.params.id, {
      email: req.query?.email ? String(req.query.email) : undefined,
      status: req.query?.status ? String(req.query.status) : undefined,
    }),
  }));
  r("get", "/api/workflows/:id/revisions", (ctx, req) => wf.workflowRevisions(ctx, req.params.id));
  // Incoming address (trigger by webhook): view, new secret, revocation, options.
  r("get", "/api/workflows/:id/hook", (ctx, req) => hooks.hookView(ctx, req.params.id));
  r("post", "/api/workflows/:id/hook/rotate", (ctx, req) => hooks.rotateHook(ctx, req.params.id));
  r("post", "/api/workflows/:id/hook/revoke", (ctx, req) => hooks.revokeHook(ctx, req.params.id));
  r("patch", "/api/workflows/:id/hook", (ctx, req) => hooks.setHookOptions(ctx, req.params.id, req.body ?? {}));
  // Contact card: events, journeys, automated emails received.
  r("get", "/api/automation/contact", (ctx, req) => wf.contactAutomation(ctx, String(req.query?.email ?? "")));
}

// Incoming addresses of workflows (trigger by webhook): no session, no browser origin (a third-party tool calls them).
// Protected by the secret in the address, an optional signature and a rate per workflow (webhook-trigger.ts). The
// body is read as is, bounded (the signature is computed on the received bytes).
export function registerAutomationPublicRoutes(app: FastifyInstance, s: Services) {
  app.register(async (pub) => {
    pub.removeAllContentTypeParsers();
    pub.addContentTypeParser("*", { parseAs: "string", bodyLimit: AUTOMATION.webhookTrigger.bodyBytes }, (_req, body, done) => done(null, body));
    // A body too large is still answered by the address (counted in its log), never by a generic error.
    pub.setErrorHandler(async (err: { statusCode?: number; code?: string }, req: any, reply) => {
      if (err.statusCode === 413 || err.code === "FST_ERR_CTP_BODY_TOO_LARGE") {
        const r = await hooks.receiveHookCall(s, {
          hookId: String(req.params?.hookId ?? ""),
          secret: String(req.params?.secret ?? ""),
          raw: "",
          headers: {},
          tooLarge: true,
        });
        return reply.status(r.status === 404 ? 404 : 413).send(r.body);
      }
      throw err;
    });
    pub.post(`${API.basePath}${AUTOMATION.webhookTrigger.path}/:hookId/:secret`, async (req: any, reply) => {
      const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v[0] : (v as string | undefined)]));
      const r = await hooks.receiveHookCall(s, {
        hookId: String(req.params.hookId),
        secret: String(req.params.secret),
        raw: typeof req.body === "string" ? req.body : "",
        headers,
      });
      if (r.status === 429 && typeof r.body.retryAfter === "number") reply.header("retry-after", String(r.body.retryAfter));
      return reply.status(r.status).header("cache-control", "no-store").send(r.body);
    });
  });
}
