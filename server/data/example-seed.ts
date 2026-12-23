import { eq } from "drizzle-orm";
import { COHORTS, HOLDOUT } from "../../shared/config.js";
import type { Cohort, VersionContent } from "../../shared/types.js";
import { T } from "../db/scope.js";
import type { Ctx } from "../context.js";
import { ruleText } from "../cohorts/engine.js";
import { generateExamplePeople, newId as exampleCampaignId } from "./example.js";
import { PAST_NEWSLETTERS, pastRecipients, ratio } from "./example-history.js";
import { uuidId } from "../lib/ids.js";

// Example data: three newsletters already sent with a single version, so that the results,
// the cumulative gain, the journey and the contact page have something to show from the home page. Only once
// per workspace (found by their name), never on a workspace that does not use the example platform.


function content(subject: string, text: string): VersionContent {
  return {
    subject,
    preheader: "",
    blocks: [
      { type: "paragraph", text, title: "", url: "", items: [] },
      { type: "button", text: "Voir le détail", title: "", url: "https://example.com", items: [] },
    ],
  };
}

export function seedExampleHistory(ctx: Ctx, platformConnectionId: string) {
  const existing = new Set(ctx.scope.all(T.newsletters).map((n) => n.name));
  if (PAST_NEWSLETTERS.every((p) => existing.has(p.name))) return 0;
  const people = generateExamplePeople();
  const attrs = new Map(people.map((p) => [p.email, p.customer ?? {}]));
  let created = 0;
  ctx.scope.transaction(() => {
    for (const nl of PAST_NEWSLETTERS) {
      if (existing.has(nl.name)) continue;
      const nlId = uuidId("nl");
      const cohorts: Cohort[] = [
        ...nl.groups.map((g) => ({ id: g.id, name: g.name, rule: { groups: [g.rule] }, angle: g.subject, isFallback: false, skip: false, status: "accepted" as const })),
        { id: COHORTS.fallbackId, name: COHORTS.fallbackName, rule: { groups: [] }, angle: "", isFallback: true, skip: true },
      ];
      ctx.scope.insert(T.newsletters, {
        id: nlId,
        name: nl.name,
        brief: JSON.stringify({ text: nl.brief, mainLink: "https://example.com", languages: ["fr"] }),
        cohorts: JSON.stringify(cohorts),
        questions: "[]",
        status: "done",
        platformConnectionId,
        fromEmail: null,
        fromName: null,
        replyTo: null,
        sentAt: nl.sentAt,
        scheduledAt: null,
        pauseReason: null,
        senderCustom: 0,
        createdBy: ctx.userId,
        createdAt: nl.sentAt,
        updatedAt: nl.sentAt,
      });
      ctx.scope.insert(T.newsletterOptions, {
        newsletterId: nlId,
        countReason: null,
        versionTarget: null,
        holdoutEnabled: 1,
        holdoutShare: nl.sharePm,
        holdoutSeed: nlId,
        windowDays: nl.windowDays,
        timingMode: "same",
        localTime: "09:00",
        localDay: null,
        bestStart: null,
        bestWindowDays: 2,
        axis: null,
        updatedAt: nl.sentAt,
      });
      const recipients = pastRecipients(nl, people);
      const versionIds = new Map<string, string>();
      const groups = [...nl.groups.map((g) => ({ id: g.id, subject: g.subject })), { id: HOLDOUT.cohortId, subject: nl.holdoutSubject }];
      for (const g of groups) {
        const vid = uuidId("vr");
        versionIds.set(g.id, vid);
        const c = content(g.subject, nl.brief);
        ctx.scope.insert(T.versions, { id: vid, newsletterId: nlId, cohortId: g.id, content: JSON.stringify(c), html: "", textBody: nl.brief, validatedFigures: "[]", validatedLinks: "[]", replyTo: null, updatedAt: nl.sentAt });
      }
      const insertSend = ctx.scope.prepare(
        "INSERT INTO sends (workspace_id, newsletter_id, email, cohort_id, version_id, status, attempts, updated_at) VALUES (@ws, @nl, @email, @c, @v, 'delegated', 1, @at)",
      );
      const insertPlan = ctx.scope.prepare(
        "INSERT INTO send_plan (workspace_id, newsletter_id, email, due_at, wave, holdout, origin_cohort_id, reason) VALUES (@ws, @nl, @email, @due, @due, @h, @origin, @reason)",
      );
      for (const r of recipients) {
        const versionCohort = r.holdout ? HOLDOUT.cohortId : r.groupId;
        insertSend.run({ nl: nlId, email: r.email, c: versionCohort, v: versionIds.get(versionCohort), at: nl.sentAt });
        const group = cohorts.find((c) => c.id === r.groupId)!;
        const a = attrs.get(r.email) ?? {};
        const fields = [...new Set(group.rule.groups.flat().map((p) => p.attr))];
        insertPlan.run({
          nl: nlId,
          email: r.email,
          due: nl.sentAt,
          h: r.holdout ? 1 : 0,
          origin: r.groupId,
          reason: JSON.stringify({
            cohortId: r.groupId,
            cohortName: group.name,
            rule: ruleText(group),
            values: Object.fromEntries(fields.map((f) => [f, a[f] ?? null])),
            routedFrom: null,
            holdout: r.holdout,
            timing: { kind: "same", tz: "Europe/Paris", tzSource: "workspace", local: "", dow: 0, events: 0 },
          }),
        });
      }
      // One campaign per version, sent, with its statistics (opens and clicks a bit higher for the
      // personalized versions).
      for (const g of groups) {
        const n = recipients.filter((r) => (r.holdout ? HOLDOUT.cohortId : r.groupId) === g.id).length;
        if (!n) continue;
        const campaignId = exampleCampaignId("ex-camp", n);
        ctx.scope.insert(T.campaignSends, { id: uuidId("cs"), newsletterId: nlId, cohortId: g.id, status: "sent", listId: exampleCampaignId("ex-list", n), campaignId, recipients: n, missing: 0, error: null, updatedAt: nl.sentAt });
        const holdout = g.id === HOLDOUT.cohortId;
        const delivered = Math.round(n * 0.98);
        const opens = Math.round(delivered * (holdout ? 0.34 : 0.42 + 0.06 * ratio(g.id, nl.key)));
        const clicks = Math.round(opens * (holdout ? 0.09 : 0.16 + 0.05 * ratio(g.id, `${nl.key}:c`)));
        const data = JSON.stringify({ sent: n, delivered, opens, clicks, unsubscribes: Math.round(delivered * 0.003), bounces: n - delivered });
        ctx.scope.insert(T.campaignStats, { newsletterId: nlId, cohortId: g.id, data, fetchedAt: nl.sentAt });
      }
      created++;
    }
  });
  return created;
}

export function hasExampleHistory(ctx: Ctx): boolean {
  return ctx.scope.all(T.newsletters, eq(T.newsletters.name, PAST_NEWSLETTERS[0].name)).length > 0;
}
