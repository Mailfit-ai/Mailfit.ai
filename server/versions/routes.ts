import type { Ctx } from "../context.js";
import { contactDetail, liveProgress, previewFor, recipientTimeline, searchAudience, searchRecipients } from "../journey/journey.js";
import { cumulativeReport, measuredReport } from "../holdout/results.js";
import { getOptions, setOptions } from "../sending/options.js";
import { axesView, chooseAxis, changesAgainst, membersPage, setVersionCount, startFromGraph, versionCost } from "./choice.js";
import { listVersions } from "../newsletters/service.js";
import { nextWaveOf } from "../sending/service.js";
import { ensureTiming } from "../timing/contacts.js";
import { holdoutState } from "../holdout/state.js";
import { HOLDOUT } from "../../shared/config.js";
import type { Route } from "../http/route.js";

// Choice of versions (axis, number, cost), single version, each recipient's own send time, journey of each email.

// Single version: possible or not (audience too small), and how many people would receive it.
function withHoldoutInfo(ctx: Ctx, id: string, o: ReturnType<typeof getOptions>) {
  const h = holdoutState(ctx, id);
  return {
    ...o,
    holdoutInfo: {
      available: h.available,
      active: h.active,
      audience: h.audience,
      count: h.count,
      minAudience: HOLDOUT.minAudience,
      countsInQuota: HOLDOUT.countsInQuota,
    },
  };
}

export function registerVersionRoutes(route: Route) {
  // Choice of versions
  route("get", "/api/newsletters/:id/axes", (ctx, req) => axesView(ctx, req.params.id));
  route("post", "/api/newsletters/:id/axes", (ctx, req) => chooseAxis(ctx, req.params.id, Array.isArray(req.body?.ids) ? req.body.ids : []));
  // Audience chosen in the graph ("Écrire à ces contacts", write to these contacts).
  route("post", "/api/newsletters/:id/from-graph", (ctx, req) => startFromGraph(ctx, req.params.id, req.body ?? {}));
  route("get", "/api/newsletters/:id/cost", (ctx, req) => versionCost(ctx, req.params.id));
  route("post", "/api/newsletters/:id/version-count", (ctx, req) => setVersionCount(ctx, req.params.id, Number(req.body?.count)), { ai: true });
  route("get", "/api/newsletters/:id/cohorts/:cohortId/members", (ctx, req) =>
    membersPage(ctx, req.params.id, req.params.cohortId, { page: Number(req.query?.page) || 0, q: String(req.query?.q ?? "") }),
  );
  route("get", "/api/newsletters/:id/changes", (ctx, req) =>
    changesAgainst(
      listVersions(ctx, req.params.id)
        .filter((x) => x.version && !x.cohort.skip)
        .map((x) => ({ cohortId: x.cohort.id, name: x.cohort.name, count: x.cohort.count, differences: x.cohort.differences, content: x.version!.content })),
      req.query?.ref ? String(req.query.ref) : null,
    ),
  );
  // Options: single version and send time
  route("get", "/api/newsletters/:id/options", (ctx, req) => withHoldoutInfo(ctx, req.params.id, getOptions(ctx, req.params.id)));
  route("patch", "/api/newsletters/:id/options", (ctx, req) => {
    const b = req.body ?? {};
    // The axis is changed through its own route (the groups re-form); never here.
    delete b.axis;
    return withHoldoutInfo(ctx, req.params.id, setOptions(ctx, req.params.id, b));
  });
  // Single version: results
  route("get", "/api/newsletters/:id/holdout", (ctx, req) => measuredReport(ctx, req.params.id));
  route("get", "/api/holdout/summary", (ctx) => cumulativeReport(ctx));
  // Journey
  route("get", "/api/newsletters/:id/progress", (ctx, req) => ({ ...liveProgress(ctx, req.params.id), nextWave: nextWaveOf(ctx, req.params.id) }));
  route("get", "/api/newsletters/:id/recipients", (ctx, req) => searchRecipients(ctx, req.params.id, String(req.query?.q ?? "")));
  route("get", "/api/newsletters/:id/recipients/timeline", (ctx, req) => recipientTimeline(ctx, req.params.id, String(req.query?.email ?? "")));
  route("get", "/api/newsletters/:id/audience/search", (ctx, req) => searchAudience(ctx, req.params.id, String(req.query?.q ?? "")));
  route("get", "/api/newsletters/:id/preview-for", (ctx, req) => {
    ensureTiming(ctx);
    return previewFor(ctx, req.params.id, String(req.query?.email ?? ""));
  });
  route("get", "/api/contacts/detail", (ctx, req) => {
    ensureTiming(ctx);
    return contactDetail(ctx, String(req.query?.email ?? ""));
  });
}
