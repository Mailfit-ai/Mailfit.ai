import { languageOf } from "../../shared/locales.js";
import { measureStep } from "../analytics/connectors.js";
import { trackVersionsCounted } from "../analytics/events.js";
import { and, eq } from "drizzle-orm";
import { DEFAULT_TIMEZONE as SEND_TZ_DEFAULT, SEND, TIME, TRUNCATE } from "../../shared/config.js";
import { ERR } from "../../shared/messages.js";
import { schema, type Db } from "../db/index.js";
import { BUILDING_SHOWCASES, Scope, T } from "../db/scope.js";
import type { CampaignContent } from "../connectors/types.js";
import { freezeRecipients, loadExclusions, newsletterStatus, progressOf, requeueFailed, runSend, setNewsletterStatus, type FrozenRecipient } from "./engine.js";
import { finishCampaigns, initCampaignSends, runCampaigns, type CohortPayload } from "./campaigns.js";
import { finalizeVersion, requiredMarkers, sendSetup, type SendSetup, freeKeys } from "./prepare.js";
import { cohortLanguage } from "../ai/tasks.js";
import { brokenLinks, check, contentChecks, hasPostalAddress, linksOf, type Check } from "./checks.js";
import { domainOf, quotaState, recordVersions, versionsToConsume, type FreeKeys } from "../billing/quota.js";
import { isConsumerDomain } from "../dns/detect.js";
import { findTags, varsFor } from "../render/merge.js";
import { countAudit, recordAudit } from "../accounts/audit.js";
import { UserError, type Ctx, type Services } from "../context.js";
import { memberContext, requirePermission } from "../accounts/service.js";
import { syncConnection } from "../connections/service.js";
import { sendableAudience } from "../audience/service.js";
import { senderReport } from "./deliverability.js";
import { getRule, subscribedEmails, syncAddressBook } from "../subscribers/service.js";
import { tokenFor, unsubscribeUrl } from "../unsubscribe/service.js";
import { categoryOf, hasCategories } from "../categories/service.js";
import { billableCohorts, cohortMembers, effectiveSender, getNlRow, listVersions, openQuestions, parsed, type NlRow } from "../newsletters/service.js";
import { HOLDOUT, IMAGES, LOCAL_SENDING, OUR_UNSUBSCRIBE_TAG, type TimingMode } from "../../shared/config.js";
import { imagesWeight } from "../media/service.js";
import { localAddressIssues, localCoverage } from "./local-address.js";
import { inlineImages, inlineLimitBytes } from "./inline-images.js";
import { localReadiness, pollLocalFeedback } from "./local-feedback.js";
import type { TestCheck } from "../connectors/types.js";
import { platformSpec } from "../../shared/integrations.js";
import { holdoutState } from "../holdout/state.js";
import { getOptions } from "./options.js";
import {
  campaignKey,
  campaignsNeeded,
  cohortOfKey,
  computeDues,
  hasDueWork,
  nextWave,
  previewDistribution,
  timingSupport,
  waveOfKey,
  writePlan,
  type ModeSupport,
  type PlannedRecipient,
} from "./waves.js";
import type { Due } from "../timing/plan.js";
import { loadAudience } from "../audience/service.js";
import { timingByEmail } from "../timing/contacts.js";
import { nowIso } from "../lib/time.js";
import { EMAIL_ADDRESS, fromHeader } from "../lib/email.js";

// The holdout version only counts toward the quota if the configuration says so (a single setting).
const quotaIds = (ids: string[]) => ids.filter((id) => HOLDOUT.countsInQuota || id !== HOLDOUT.cohortId);
// Versions written by the client's AI: never counted (read at counting time, version as it is).
const billedIds = (ctx: Ctx, newsletterId: string, ids: string[]) => billableCohorts(ctx, newsletterId, quotaIds(ids));

// Send: pre-send checks, test send, launch (immediate or scheduled) in campaigns or direct mode,
// pause, resume, resend of failures, decision on uncertain sends.
// The engine does not assume that a send is a newsletter launched by hand: it takes a frozen list of
// recipients and versions; a send triggered by an event (sequences, later) will plug into it.

interface Plan {
  row: NlRow;
  setup: SendSetup;
  sender: { fromEmail: string; fromName: string; replyTo: string };
  lang: string;
  active: ReturnType<typeof listVersions>;
  problems: string[];
  checks: Check[];
  recipients: (FrozenRecipient & PlannedRecipient)[];
  notSubscribed: number;
  keys: FreeKeys;
  // Each person's own time.
  mode: TimingMode;
  support: Record<TimingMode, ModeSupport>;
  dues: Map<string, Due>;
  holdoutCount: number;
}

// Network-free part: what goes out, to whom, and what blocks.
function plan(ctx: Ctx, id: string, forLaunch = false): Plan {
  const row = getNlRow(ctx, id);
  const p = parsed(row);
  const setup = sendSetup(ctx);
  const sender = effectiveSender(ctx, row);
  const lang = p.brief.languages[0] ?? languageOf(ctx.workspace.language);
  const checks: Check[] = [];
  const block = (id: string, params: Record<string, string | number> = {}) => checks.push(check(id, "block", params));
  if (!setup.row || !setup.connector) block("noPlatform");
  if (!sender.fromEmail || !EMAIL_ADDRESS.test(sender.fromEmail)) block("noFrom");
  const domain = domainOf(sender.fromEmail);
  if (domain && isConsumerDomain(domain)) block("senderConsumerDomain", { domain });
  if (openQuestions(p.cohorts, p.questions).length) block("openQuestions");
  const versions = listVersions(ctx, id);
  const active = versions.filter((x) => !x.cohort.skip && x.cohort.count > 0);
  if (active.length === 0) block("noRecipients");
  if (active.some((x) => !x.version)) block("missingVersions");
  if (active.some((x) => x.version && x.version.blockingFigures.length)) block("unvalidatedFigures");
  if (active.some((x) => x.version && x.version.blockingLinks.length)) block("unvalidatedLinks");
  // Launch at the set time or resume: control is already taken (status "launching").
  if (row.status !== "draft" && !(forLaunch && row.status === "launching")) block("alreadyLaunched");
  // Categories: as soon as the workspace has an active one, every newsletter carries its own (unsubscribe per category).
  if (hasCategories(ctx.scope)) {
    const cat = categoryOf(ctx.scope, row.categoryId);
    if (!cat || cat.archivedAt) block("noCategory");
  }
  // Direct send: only the people designated as subscribers receive it.
  const direct = setup.direct;
  let subscribed: Set<string> | null = null;
  if (direct) {
    if (!getRule(ctx)) block("noSubscriberRule");
    else subscribed = subscribedEmails(ctx.scope);
  }
  // Fields that the provider (campaigns) or our data (direct) know.
  const knownFields = direct
    ? new Set(["prenom", "email", ...sendableAudience(ctx).profiles.flatMap((x) => Object.keys(x.attrs))])
    : setup.delivery?.mergeTags === "ours"
      ? null
      : new Set(setup.fields.keys());
  for (const x of active) {
    if (!x.version) continue;
    // Language of each version: that of its cohort (product mention in that language).
    const markers = requiredMarkers(setup, cohortLanguage(x.cohort, p.brief));
    const c = x.version.content;
    const rawText = JSON.stringify(c.blocks);
    checks.push(
      ...contentChecks(
        {
          cohortId: x.cohort.id,
          cohortName: x.cohort.name,
          subject: c.subject,
          preheader: c.preheader,
          html: x.version.html,
          rawText,
          hasUnsubscribe: x.version.hasUnsubscribe,
        },
        { knownFields, requiredMarkers: markers },
      ),
    );
  }
  // Weight of each version's images (loaded by the email client).
  for (const x of active) {
    if (!x.version) continue;
    const w = imagesWeight(ctx, x.version.html);
    if (w.heavy)
      checks.push(
        check(
          "imagesHeavy",
          "warn",
          { cohort: x.cohort.name, kb: Math.ceil(w.bytes / 1024), max: Math.round(IMAGES.emailImagesWarnBytes / 1024) },
          x.cohort.id,
        ),
      );
  }
  if (active.length && !hasPostalAddress(setup.brand.footerText ?? "")) checks.push(check("noPostalAddress", "warn"));
  // Local edition without a public address: nothing real leaves with a dead unsubscribe link, broken images or
  // bounces that never come back, unless the sending tool takes the point over (delivery.withoutPublicAddress).
  // The example platform sends nothing for real.
  checks.push(...(real(setup) && active.length ? localChecks(ctx, setup, active) : []));
  // Recipients: frozen at launch, with their personal fields (direct send).
  const groups = cohortMembers(ctx, p.cohorts, row.categoryId);
  const recipients: (FrozenRecipient & PlannedRecipient)[] = [];
  let notSubscribed = 0;
  // A share of the readers, drawn at random from all the groups, receives the holdout version.
  const hs = holdoutState(ctx, id, groups);
  const holdoutItem = active.find((x) => x.cohort.id === HOLDOUT.cohortId);
  const fieldsOf = (c: { subject: string; preheader: string; blocks: unknown }) =>
    findTags(`${c.subject}\n${c.preheader}\n${JSON.stringify(c.blocks)}`).map((t) => t.name);
  const holdoutFields = holdoutItem?.version ? fieldsOf(holdoutItem.version.content) : [];
  for (const x of active) {
    if (!x.version || x.cohort.id === HOLDOUT.cohortId) continue;
    const fields = fieldsOf(x.version.content);
    for (const person of groups.get(x.cohort.id) ?? []) {
      if (subscribed && !subscribed.has(person.email)) {
        notSubscribed++;
        continue;
      }
      if (hs.active && holdoutItem?.version && hs.emails.has(person.email)) {
        recipients.push({
          email: person.email,
          cohortId: HOLDOUT.cohortId,
          originCohortId: x.cohort.id,
          versionId: holdoutItem.version.id,
          ...(direct ? { vars: varsFor(holdoutFields, person.attrs, person.email) } : {}),
        });
        continue;
      }
      recipients.push({
        email: person.email,
        cohortId: x.cohort.id,
        originCohortId: x.cohort.id,
        versionId: x.version.id,
        ...(direct ? { vars: varsFor(fields, person.attrs, person.email) } : {}),
      });
    }
  }
  // Each person's own time. A mode that the sending software does not allow blocks, with the reason.
  const opts = getOptions(ctx, id);
  const dues = computeDues(ctx, recipients, opts);
  const support = timingSupport(setup, opts.timing.mode === "local" ? campaignsNeeded(recipients, dues) : 0);
  if (!support[opts.timing.mode].ok) block("timingUnavailable", { reason: support[opts.timing.mode].reason ?? "" });
  if (direct && subscribed && recipients.length === 0 && active.length) block("noRecipients");
  const keys = freeKeys(setup, sender.fromEmail);
  const quota = quotaState(ctx.db, ctx.orgId, ctx.deps.now(), keys);
  const consume = versionsToConsume(
    ctx.db,
    row.id,
    billedIds(
      ctx,
      row.id,
      active.map((x) => x.cohort.id),
    ),
  );
  if (row.status === "draft" && consume > quota.remaining) block(quota.shared ? "freeQuotaShared" : "quotaExceeded");
  const problems = [...new Set(checks.filter((c) => c.level === "block").map((c) => c.id))];
  const holdoutCount = recipients.filter((r) => r.cohortId === HOLDOUT.cohortId).length;
  return { row, setup, sender, lang, active, problems, checks, recipients, notSubscribed, keys, mode: opts.timing.mode, support, dues, holdoutCount };
}

const real = (setup: SendSetup): setup is SendSetup & { row: NonNullable<SendSetup["row"]> } => !!setup.row && !platformSpec(setup.row.provider)?.example;

// What would point to this computer, per version, and what the provider's mechanisms require of the content.
function localChecks(ctx: Ctx, setup: SendSetup, active: Plan["active"]): Check[] {
  const out: Check[] = [];
  const provider = setup.row?.provider;
  const oursUnsubscribe = setup.delivery?.unsubscribe === "ours";
  const general = localAddressIssues(ctx, { provider, oursUnsubscribe, html: "" });
  if (general?.missing.includes("unsubscribe")) out.push(check("localUnsubscribe", "block", { url: general.base }));
  if (general?.missing.includes("bounces")) out.push(check("localWebhooks", "block"));
  const coverage = localCoverage(ctx, provider);
  for (const x of active) {
    if (!x.version) continue;
    const issues = localAddressIssues(ctx, { provider, oursUnsubscribe: false, html: x.version.html });
    if (issues?.missing.includes("images")) out.push(check("localImages", "block", { cohort: x.cohort.name, url: issues.base }, x.cohort.id));
    else if (issues && coverage?.images) {
      const max = inlineLimitBytes(coverage);
      const bytes = imagesWeight(ctx, x.version.html).bytes;
      if (bytes > max)
        out.push(check("localImagesTooHeavy", "block", { cohort: x.cohort.name, kb: Math.ceil(bytes / 1024), max: Math.floor(max / 1024) }, x.cohort.id));
    }
    // The provider replaces its tag a limited number of times (SES: two): every unsubscribe link must be one of them.
    if (general?.needs.includes("unsubscribe") && coverage?.unsubscribe) {
      const n = unsubscribeTags(x.version.html) + unsubscribeTags(x.version.text);
      if (n > coverage.unsubscribe.maxTags)
        out.push(check("localUnsubscribeTags", "block", { cohort: x.cohort.name, n, max: coverage.unsubscribe.maxTags }, x.cohort.id));
    }
  }
  if (general && !general.missing.length && (coverage?.unsubscribe || coverage?.bounces))
    out.push(check("localFeedback", "warn", { provider: setup.row?.label ?? "", minutes: LOCAL_SENDING.pollMinutes }));
  return out;
}

const unsubscribeTags = (s: string) => s.split(OUR_UNSUBSCRIBE_TAG).length - 1;

// The provider settings the local coverage needs (contact list, Easy DKIM, suppression list): each one missing blocks.
function readinessChecks(found: TestCheck[] | null): Check[] {
  return (found ?? []).filter((c) => c.level === "error").map((c) => check(c.id, "block", c.vars ?? {}));
}

// Network part: sending account, verified sender, DNS, links. A read that fails warns without blocking.
async function networkChecks(ctx: Ctx, pl: Plan): Promise<Check[]> {
  const out: Check[] = [];
  const { setup, sender } = pl;
  if (!setup.row || !setup.connector || !sender.fromEmail || !EMAIL_ADDRESS.test(sender.fromEmail)) return out;
  const direct = setup.connector.direct;
  if (direct?.account) {
    try {
      const a = await direct.account(setup.config, ctx.deps);
      if (a.sandbox) out.push(check("sesSandbox", "block"));
      if (a.sendingEnabled === false) out.push(check("accountPaused", "block"));
      if (typeof a.max24h === "number" && a.max24h > 0 && typeof a.sent24h === "number") {
        const left = Math.max(0, Math.floor(a.max24h - a.sent24h));
        if (left < pl.recipients.length) out.push(check("accountQuota", "block", { left, count: pl.recipients.length }));
      }
    } catch {
      // The account cannot be read: the send will say so, and will pause without losing anything.
    }
  }
  // Local edition without a public address: the settings the provider's mechanisms need, read now.
  if (real(setup) && pl.active.length && localAddressIssues(ctx, { provider: setup.row.provider, oursUnsubscribe: false, html: "" }) !== null)
    out.push(...readinessChecks(await localReadiness(ctx, sender.fromEmail, true)));
  const report = await senderReport(ctx, sender.fromEmail).catch(() => null);
  if (report && !report.consumer) {
    const provider = setup.row.label;
    if (report.verified === false) out.push(check("senderNotVerified", "block", { email: sender.fromEmail, provider }));
    else if (report.verified === null && report.senderCapability === "read") out.push(check("senderUnknown", "warn", { email: sender.fromEmail }));
    const a = report.auth;
    if (a) {
      if (a.spf === "missing") out.push(check("spfMissing", "warn", { domain: a.domain }));
      else if (a.spf === "otherProvider" && setup.delivery?.unsubscribe === "ours") out.push(check("spfOther", "warn", { domain: a.domain }));
      if (a.dkim === "missing") out.push(check("dkimMissing", "warn", { domain: a.domain }));
      if (a.dmarc === "missing") out.push(check("dmarcMissing", "warn", { domain: a.domain }));
    }
  }
  // Links checked once each, across all versions; our own links (free plan
  // mention, unsubscribe) are not checked.
  if (ctx.deps.checkLinks !== false) {
    const ours = (u: string) => u.startsWith(pl.setup.landingUrl) || u.startsWith(ctx.runtime.publicUrl) || u.startsWith(pl.setup.linksBase);
    const where = new Map<string, string[]>();
    for (const x of pl.active) {
      if (!x.version) continue;
      for (const u of linksOf(x.version.html)) if (!ours(u)) where.set(u, [...(where.get(u) ?? []), x.cohort.name]);
    }
    for (const b of await brokenLinks([...where.keys()], ctx.deps))
      out.push(check("linkBroken", "warn", { cohort: [...new Set(where.get(b.url))].join(", "), url: b.url, status: b.status }));
  }
  return out;
}

export async function preflight(ctx: Ctx, id: string) {
  const pl = plan(ctx, id);
  const net = await networkChecks(ctx, pl);
  const checks = [...pl.checks, ...net];
  const problems = [...new Set(checks.filter((c) => c.level === "block").map((c) => c.id))];
  const quota = quotaState(ctx.db, ctx.orgId, ctx.deps.now(), pl.keys);
  const consume = versionsToConsume(
    ctx.db,
    pl.row.id,
    billedIds(
      ctx,
      pl.row.id,
      pl.active.map((x) => x.cohort.id),
    ),
  );
  const counts = new Map<string, number>();
  for (const r of pl.recipients) counts.set(r.cohortId, (counts.get(r.cohortId) ?? 0) + 1);
  const recap = pl.active.map((x) => ({
    cohortId: x.cohort.id,
    name: x.cohort.name,
    count: counts.get(x.cohort.id) ?? 0,
    subject: x.version?.content.subject ?? "",
  }));
  const versions = listVersions(ctx, id);
  return {
    ok: problems.length === 0,
    problems,
    checks,
    recap,
    figures: pl.active
      .filter((x) => x.version && x.version.blockingFigures.length)
      .map((x) => ({ cohortId: x.cohort.id, name: x.cohort.name, figures: x.version!.blockingFigures })),
    links: pl.active
      .filter((x) => x.version && x.version.blockingLinks.length)
      .map((x) => ({ cohortId: x.cohort.id, name: x.cohort.name, domains: x.version!.blockingLinks })),
    recipientCount: pl.recipients.length,
    notSubscribed: pl.notSubscribed,
    skippedCohorts: versions.filter((x) => x.cohort.skip).map((x) => ({ name: x.cohort.name, count: x.cohort.count })),
    excluded: sendableAudience(ctx, pl.row.categoryId).excluded,
    platform:
      pl.setup.row && pl.setup.spec
        ? { provider: pl.setup.row.provider, label: pl.setup.row.label, mode: pl.setup.spec.capabilities.send, sendTest: pl.setup.spec.capabilities.sendTest }
        : null,
    from: pl.sender.fromEmail ? fromHeader(pl.sender.fromName, pl.sender.fromEmail) : "",
    replyTo: pl.sender.replyTo,
    badge: pl.setup.badge,
    badgeLocked: pl.setup.free,
    timezone: workspaceTimezone(ctx),
    quota: { ...quota, consume, after: quota.remaining - consume },
    // Holdout version and each person's own time (spread of departures before validating).
    holdout: { count: pl.holdoutCount, countsInQuota: HOLDOUT.countsInQuota },
    timing: { mode: pl.mode, support: pl.support, distribution: previewDistribution(pl.dues) },
  };
}

function campaignContent(
  row: NlRow,
  sender: Plan["sender"],
  cohortName: string,
  v: { subject: string; preheader: string; html: string; text: string; replyTo?: string },
): CampaignContent {
  return {
    name: `${row.name} - ${cohortName}`,
    subject: v.subject,
    preheader: v.preheader,
    html: v.html,
    text: v.text,
    fromName: sender.fromName,
    fromEmail: sender.fromEmail,
    replyTo: v.replyTo || sender.replyTo,
  };
}

// Test send: a single address, never counted in the quota nor linked to the real send. Limited per hour and
// per organization (SEND.testsPerHourPerOrg); each attempt is recorded in the audit log (who, when, to whom).
// The HTML is the one that will go out (product mention included), personalized for one person of the cohort.
export async function sendTest(ctx: Ctx, id: string, cohortId: string, to: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const row = getNlRow(ctx, id);
  const address = String(to ?? "")
    .trim()
    .toLowerCase();
  if (address.length > 254 || !EMAIL_ADDRESS.test(address)) throw new UserError(ERR.oneEmail);
  const setup = sendSetup(ctx);
  if (!setup.row || !setup.connector || !setup.spec) throw new UserError(ERR.noPlatform);
  const sender = effectiveSender(ctx, row);
  if (!sender.fromEmail || !EMAIL_ADDRESS.test(sender.fromEmail)) throw new UserError(ERR.noSender, 400, "noSender");
  const item = listVersions(ctx, id).find((x) => x.cohort.id === cohortId);
  if (!item?.version) throw new UserError(ERR.noVersion);
  if (item.cohort.skip) throw new UserError(ERR.noTestVersion);
  const v = item.version;
  const { connector, config, spec } = setup;
  if (!spec.capabilities.sendTest) throw new UserError(ERR.testUnavailable);
  // Check and record in the same synchronous block, before any call to the provider.
  const hourAgo = new Date(ctx.deps.now().getTime() - TIME.hourMs);
  if (countAudit(ctx.db, ctx.orgId, "send.test", hourAgo) >= SEND.testsPerHourPerOrg) throw new UserError(ERR.testLimit, 429, "testLimit");
  recordAudit(ctx, "send.test", `${address} (${row.name}, ${item.cohort.name})`);
  const lang = cohortLanguage(item.cohort, parsed(row).brief);
  const replyTo = v.replyTo || sender.replyTo || undefined;
  if (connector.direct) {
    // The test shows the personalization of a real person of the cohort, and an inert unsubscribe link.
    const first = (cohortMembers(ctx, parsed(row).cohorts, row.categoryId).get(cohortId) ?? [])[0];
    const fields = findTags(JSON.stringify(v.content)).map((t) => t.name);
    const sample = first ? varsFor(fields, first.attrs, first.email) : {};
    const fin = finalizeVersion(setup, v.render, lang, sample);
    const testUnsub = `${setup.linksBase}/api/u/test`;
    const html = fin.previewHtml.split(fin.unsubscribeTag).join(testUnsub);
    const text = fin.text.split(fin.unsubscribeTag).join(testUnsub);
    const direct = connector.direct;
    const res = await measureStep(setup.row.provider, "platform", "send_test", { userId: ctx.userId, orgId: ctx.orgId, workspaceId: ctx.workspace.id }, () =>
      direct.send(
        config,
        {
          to: address,
          from: fromHeader(sender.fromName, sender.fromEmail),
          replyTo,
          subject: `[Test] ${fin.subject}`,
          html,
          text,
          idempotencyKey: `test:${row.id}:${cohortId}:${Date.now()}`,
        },
        ctx.deps,
      ),
    );
    return { ok: true, messageId: res.messageId, to: address };
  }
  const ops = connector.campaigns!;
  if (!ops.sendTest) throw new UserError(ERR.testUnavailable);
  const fin = finalizeVersion(setup, v.render, lang);
  const content = campaignContent(row, sender, `${item.cohort.name} (test)`, { ...fin, replyTo });
  // One test campaign per cohort, reused: never the campaign of the real send.
  const existing = ctx.scope.one(T.testCampaigns, and(eq(T.testCampaigns.newsletterId, id), eq(T.testCampaigns.cohortId, cohortId))!);
  let campaignId = existing?.campaignId;
  if (campaignId && ops.updateCampaign) await ops.updateCampaign(config, ctx.deps, campaignId, content);
  if (!campaignId || !ops.updateCampaign) {
    campaignId = (await ops.createCampaign(config, ctx.deps, content, null)).campaignId;
    ctx.scope.upsert(
      T.testCampaigns,
      { newsletterId: id, cohortId, campaignId, updatedAt: nowIso() },
      [T.testCampaigns.newsletterId, T.testCampaigns.cohortId],
      { campaignId, updatedAt: nowIso() },
    );
    if (ops.setContent) await ops.setContent(config, ctx.deps, campaignId, content);
  }
  await ops.sendTest(config, ctx.deps, campaignId, address);
  return { ok: true, campaignId, to: address };
}

const runners = new Map<string, Promise<unknown>>();

function startRunner(ctx: Ctx, id: string) {
  if (runners.has(id)) return;
  const row = getNlRow(ctx, id);
  const setup = sendSetup(ctx);
  if (!setup.row || !setup.connector) throw new UserError(ERR.noPlatform);
  const sender = effectiveSender(ctx, row);
  const nl = parsed(row);
  // Language of each version: that of its cohort (unsubscribe page and mention in that language).
  const langOf = (cohortId: string) => {
    const cohort = nl.cohorts.find((c) => c.id === cohortId);
    return cohort ? cohortLanguage(cohort, nl.brief) : (nl.brief.languages[0] ?? languageOf(ctx.workspace.language));
  };
  // Versions frozen at launch (final HTML, as it goes out).
  const frozen = ctx.scope.all(T.versions, eq(T.versions.newsletterId, id));
  let job: Promise<unknown>;
  if (setup.connector.direct) {
    const versionsById = new Map(
      frozen.map((v) => {
        const c = JSON.parse(v.content) as { subject: string };
        const lang = langOf(v.cohortId);
        return [v.id, { subject: c.subject, html: v.html, text: v.textBody, replyTo: v.replyTo ?? undefined, lang, mustContain: requiredMarkers(setup, lang) }];
      }),
    );
    const ours = setup.delivery?.unsubscribe === "ours";
    // Local edition without a public address, provider covering everything: its unsubscribe and embedded images.
    const coverage = real(setup) ? localCoverage(ctx, setup.row.provider) : null;
    const hosted = ours && coverage?.unsubscribe ? coverage.unsubscribe.tag : undefined;
    job = runSend({
      scope: ctx.scope,
      newsletterId: id,
      direct: setup.connector.direct,
      config: setup.config,
      deps: ctx.deps,
      from: fromHeader(sender.fromName, sender.fromEmail),
      replyTo: sender.replyTo || undefined,
      unsubscribeUrl: ours && !hosted ? (email, lang) => unsubscribeUrl(setup.linksBase, tokenFor(ctx.scope, email), lang, row.categoryId) : undefined,
      ...(hosted ? { hostedUnsubscribe: hosted } : {}),
      ...(coverage?.images ? { inline: (html: string) => inlineImages(ctx, html) } : {}),
      contactListName: setup.config.contactListName || undefined,
      versionsById,
      // Measurement: one send_wave event aggregated per pass (PostHog), tool and workspace.
      telemetry: setup.row ? { provider: setup.row.provider, userId: ctx.userId, orgId: ctx.orgId, workspaceId: ctx.workspace.id } : undefined,
    });
  } else {
    const delegated = ctx.scope
      .prepare("SELECT email, cohort_id FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'delegated'")
      .all<{ email: string; cohort_id: string }>({ nl: id });
    // Exclusions read again on every pass (as in direct send, batch by batch): a person unsubscribed or excluded
    // since the launch is never added to a list not yet filled (next wave, resume); their row
    // becomes "skipped". A list already filled at the provider is not touched (the provider drops its
    // own unsubscribed people at send time).
    const exclusions = loadExclusions(ctx.scope, row.categoryId);
    const unfilled = new Set(
      ctx.scope
        .all(T.campaignSends, eq(T.campaignSends.newsletterId, id))
        .filter((r) => r.status === "pending" || r.status === "list_created")
        .map((r) => r.cohortId),
    );
    const skip = ctx.scope.prepare(
      "UPDATE sends SET status = 'skipped', error = @reason, updated_at = @now WHERE workspace_id = @ws AND newsletter_id = @nl AND email = @email AND status = 'delegated'",
    );
    const keep = (key: string, email: string) => {
      if (!unfilled.has(key)) return true;
      const reason = exclusions.reason(email);
      if (!reason) return true;
      skip.run({ reason, now: nowIso(), nl: id, email });
      return false;
    };
    const p = parsed(row);
    // One campaign per row (version, or version and wave); the holdout version has its own.
    const waves = new Map(
      ctx.scope
        .prepare("SELECT email, wave FROM send_plan WHERE workspace_id = @ws AND newsletter_id = @nl")
        .all<{ email: string; wave: string }>({ nl: id })
        .map((r) => [r.email, r.wave]),
    );
    const byVersion = new Map(frozen.map((v) => [v.cohortId, v]));
    const cohorts: CohortPayload[] = ctx.scope
      .all(T.campaignSends, eq(T.campaignSends.newsletterId, id))
      .map((r) => r.cohortId)
      .filter(
        (key) => byVersion.has(cohortOfKey(key)) && (cohortOfKey(key) === HOLDOUT.cohortId || p.cohorts.some((c) => c.id === cohortOfKey(key) && !c.skip)),
      )
      .map((key) => {
        const cohortId = cohortOfKey(key);
        const wave = waveOfKey(key);
        const v = byVersion.get(cohortId)!;
        const c = JSON.parse(v.content) as { subject: string; preheader: string };
        const base = cohortId === HOLDOUT.cohortId ? "Version unique" : (p.cohorts.find((x) => x.id === cohortId)?.name ?? cohortId);
        const name = wave ? `${base} ${wave.slice(0, 16).replace("T", " ")} UTC` : base;
        return {
          cohortId: key,
          // Unique name: a list with the same name from another send is never reused.
          listName: `${row.name} - ${name} (${id.slice(-6)})`,
          emails: delegated.filter((d) => d.cohort_id === cohortId && (!wave || waves.get(d.email) === wave) && keep(key, d.email)).map((d) => d.email),
          content: campaignContent(row, sender, name, {
            subject: c.subject,
            preheader: c.preheader,
            html: v.html,
            text: v.textBody,
            replyTo: v.replyTo ?? undefined,
          }),
          ...(wave ? { dueAt: wave } : {}),
        };
      });
    job = runCampaigns({ scope: ctx.scope, newsletterId: id, ops: setup.connector.campaigns!, config: setup.config, deps: ctx.deps, cohorts });
  }
  const p = job
    .catch((e) => {
      setNewsletterStatus(ctx.scope, id, "paused", undefined, `error|${String((e as Error).message).slice(0, TRUNCATE.shortErrorChars)}`);
      console.error(`Envoi interrompu (${id}) : ${(e as Error).message}`);
    })
    .finally(() => runners.delete(id));
  runners.set(id, p);
}

export function waitForRunner(id: string): Promise<unknown> {
  return runners.get(id) ?? Promise.resolve();
}

// Reserves the launch in one synchronous block (no await before it): status and versions counted in the
// quota (free plan: quota shared by the sender domain and the sending account). Two simultaneous
// launches therefore never exceed the quota. Keeps who launches (rights checked again at the set time) and the confirmed
// number of recipients.
function reserveLaunch(
  ctx: Ctx,
  id: string,
  cohortIds: string[],
  platformConnectionId: string,
  keys: FreeKeys,
  status: "launching" | "scheduled",
  scheduledAt: string | null,
  confirmedCount: number,
) {
  ctx.scope.transaction(() => {
    const row = getNlRow(ctx, id);
    if (row.status !== "draft") throw new UserError(ERR.alreadyLaunched, 409);
    const quota = quotaState(ctx.db, ctx.orgId, ctx.deps.now(), keys);
    // Versions written by the client's AI: left out here, in the same block as the reservation (a version no longer
    // changes once the newsletter has left the draft state).
    const billed = billableCohorts(ctx, id, cohortIds);
    if (versionsToConsume(ctx.db, id, billed) > quota.remaining) {
      if (quota.shared) throw new UserError(ERR.freeQuotaShared, 409, "freeQuotaShared");
      throw new UserError(ERR.quotaExceeded, 409, "quotaExceeded");
    }
    // Quota: each version sent counts once (a resume does not count again).
    recordVersions(ctx.db, { orgId: ctx.orgId, workspaceId: ctx.workspace.id, newsletterId: id, cohortIds: billed, now: ctx.deps.now(), keys });
    trackVersionsCounted(ctx, { status, active: cohortIds.length, billed: billed.length, client: cohortIds.length - billed.length });
    ctx.scope.update(
      T.newsletters,
      { status, sentAt: null, scheduledAt, pauseReason: null, platformConnectionId, launchedBy: ctx.userId, confirmedCount, updatedAt: nowIso() },
      eq(T.newsletters.id, id),
    );
  });
}

// Gives the versions back and becomes a draft again, only if the newsletter is still in the expected state AND
// no email has gone out (none in progress, none uncertain, no campaign started at the provider). Otherwise nothing
// changes: a send that went out keeps its history and its quota, on every path.
function releaseLaunch(ctx: Ctx, id: string, from: "scheduled" | "launching"): boolean {
  return ctx.scope.transaction(() => {
    if (getNlRow(ctx, id).status !== from) return false;
    const gone = ctx.scope
      .prepare("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status NOT IN ('pending', 'delegated', 'skipped')")
      .get<{ n: number }>({ nl: id })?.n;
    const started = ctx.scope
      .prepare("SELECT COUNT(*) AS n FROM campaign_sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status != 'pending'")
      .get<{ n: number }>({ nl: id })?.n;
    if (gone || started) return false;
    ctx.db.delete(schema.versionUsage).where(eq(schema.versionUsage.newsletterId, id)).run();
    ctx.scope.delete(T.sends, eq(T.sends.newsletterId, id));
    ctx.scope.delete(T.campaignSends, eq(T.campaignSends.newsletterId, id));
    ctx.scope.update(T.newsletters, { status: "draft", sentAt: null, scheduledAt: null, confirmedCount: null, updatedAt: nowIso() }, eq(T.newsletters.id, id));
    return true;
  });
}

// Pauses again a launch that could not go out (no alert: the person is in front of the screen).
function backToPaused(ctx: Ctx, id: string, reason: string | null) {
  ctx.scope
    .prepare(
      "UPDATE newsletters SET status = 'paused', pause_reason = @reason, updated_at = @now WHERE workspace_id = @ws AND id = @nl AND status = 'launching'",
    )
    .run({ reason, now: nowIso(), nl: id });
}

const errReason = (e: unknown) => `error|${String((e as Error).message).slice(0, 280)}`;

// Before each launch and each resume: provider unsubscribes read again, contact book aligned.
// In campaigns mode, the provider drops its unsubscribed people itself: nothing to read again.
async function refreshUnsubscribes(ctx: Ctx) {
  const setup = sendSetup(ctx);
  if (setup.delivery?.unsubscribe !== "ours" || !setup.row) return;
  const spec = setup.spec;
  if (spec && spec.capabilities.readAudience !== "no" && setup.connector?.readAudience) await syncConnection(ctx, setup.row.id).catch(() => null);
  // Local edition without a public address: unsubscribes, bounces and complaints read back at the provider. A read
  // that fails stops the launch: without it, someone who unsubscribed could be written to again.
  await pollLocalFeedback(ctx);
  syncAddressBook(ctx);
}

// Freezes the versions and the recipients, then starts the send. Called on immediate launch, at the set time or on
// resume of a send never frozen, ALWAYS with control already taken (status "launching"). After the last
// wait, the status is read again: a pause during preparation stops everything, nothing goes out (null).
async function freezeAndStart(ctx: Ctx, id: string, pl: Plan) {
  if (newsletterStatus(ctx.scope, id) !== "launching") return null;
  const direct = !!pl.setup.connector!.direct;
  const suppressed = new Set(
    direct && pl.setup.connector!.direct!.suppressedEmails ? await pl.setup.connector!.direct!.suppressedEmails(pl.setup.config, ctx.deps) : [],
  );
  // No more waiting until the start: the check and everything after it form a single synchronous block.
  if (newsletterStatus(ctx.scope, id) !== "launching") return null;
  for (const x of pl.active) {
    if (!x.version) continue;
    const fin = finalizeVersion(pl.setup, x.version.render, cohortLanguage(x.cohort, parsed(pl.row).brief));
    ctx.scope.update(T.versions, { html: fin.html, textBody: fin.text }, eq(T.versions.id, x.version.id));
  }
  const frozen = freezeRecipients(ctx.scope, id, pl.recipients, loadExclusions(ctx.scope, pl.row.categoryId), suppressed, direct ? "pending" : "delegated");
  // Plan of each recipient (time, wave, campaign, reasons), frozen at launch.
  const dues = computeDues(ctx, pl.recipients, getOptions(ctx, id), ctx.deps.now());
  const aud = loadAudience(ctx);
  const attrs = new Map(aud.profiles.map((x) => [x.email, x.attrs]));
  const pii = new Set(aud.dictionary.entries.filter((e) => e.pii).map((e) => e.name));
  const timing = timingByEmail(ctx);
  writePlan(
    ctx.scope,
    id,
    pl.recipients,
    dues,
    parsed(pl.row).cohorts,
    (e) => attrs.get(e) ?? {},
    (e) => timing.get(e)?.events ?? 0,
    ctx.deps.now(),
    pii,
  );
  if (!direct) {
    // Local time: one campaign per version and per wave; otherwise one per version.
    const perWave = pl.mode === "local";
    const counts = new Map<string, number>();
    for (const r of ctx.scope
      .prepare(
        "SELECT s.cohort_id AS c, p.wave AS w, COUNT(*) AS n FROM sends s LEFT JOIN send_plan p ON p.newsletter_id = s.newsletter_id AND p.email = s.email WHERE s.workspace_id = @ws AND s.newsletter_id = @nl AND s.status = 'delegated' GROUP BY s.cohort_id, p.wave",
      )
      .all<{ c: string; w: string | null; n: number }>({ nl: id })) {
      const key = campaignKey(r.c, perWave ? r.w : null);
      counts.set(key, (counts.get(key) ?? 0) + r.n);
    }
    const keys = perWave ? [...counts.keys()] : pl.active.map((x) => x.cohort.id);
    initCampaignSends(
      ctx.scope,
      id,
      keys.map((k) => ({ cohortId: k, recipients: counts.get(k) ?? 0 })),
    );
  }
  ctx.scope
    .prepare(
      "UPDATE newsletters SET status = 'sending', sent_at = @now, scheduled_at = NULL, updated_at = @now WHERE workspace_id = @ws AND id = @nl AND status = 'launching'",
    )
    .run({ now: nowIso(), nl: id });
  try {
    startRunner(ctx, id);
  } catch (e) {
    // Frozen but not started: paused with the reason, the resume starts again from the frozen list.
    setNewsletterStatus(ctx.scope, id, "paused", "sending", errReason(e));
  }
  return frozen;
}

async function checkedPlan(ctx: Ctx, id: string, expectedCount: number, forLaunch = false) {
  await refreshUnsubscribes(ctx);
  const pl = plan(ctx, id, forLaunch);
  const net = await networkChecks(ctx, pl);
  const blocking = [...pl.checks, ...net].filter((c) => c.level === "block");
  if (blocking.length) {
    const quota = blocking.find((c) => c.id === "quotaExceeded" || c.id === "freeQuotaShared");
    if (quota) throw new UserError(quota.id === "freeQuotaShared" ? ERR.freeQuotaShared : ERR.quotaExceeded, 409, quota.id);
    throw new UserError(`${ERR.sendBlocked}${blocking.map((c) => c.message).join(" ")}`, 409, "sendBlocked");
  }
  if (expectedCount >= 0 && Number(expectedCount) !== pl.recipients.length) throw new UserError(ERR.countChanged, 409, "countChanged");
  return pl;
}

export async function launchSend(ctx: Ctx, id: string, input: { confirm: boolean; expectedCount: number }) {
  requirePermission(ctx.role, "sendNewsletters");
  if (input.confirm !== true) throw new UserError(ERR.confirmRequired);
  const pl = await checkedPlan(ctx, id, Number(input.expectedCount));
  reserveLaunch(ctx, id, quotaIds(pl.active.map((x) => x.cohort.id)), pl.setup.row!.id, pl.keys, "launching", null, pl.recipients.length);
  let frozen: Awaited<ReturnType<typeof freezeAndStart>>;
  try {
    frozen = await freezeAndStart(ctx, id, pl);
  } catch (e) {
    // This call made the reservation and nothing went out: it is given back. Otherwise, pause with the reason.
    if (!releaseLaunch(ctx, id, "launching")) setNewsletterStatus(ctx.scope, id, "paused", "launching", errReason(e));
    throw e;
  }
  recordAudit(ctx, "send.launch", `${pl.row.name} (${pl.recipients.length} destinataires, ${pl.active.length} versions)`);
  return frozen ?? { pending: 0, skipped: 0 };
}

// ---------- Scheduling ----------

function workspaceTimezone(ctx: Ctx): string {
  const w = ctx.db.select({ tz: schema.workspaces.timezone }).from(schema.workspaces).where(eq(schema.workspaces.id, ctx.workspace.id)).get();
  return w?.tz || SEND_TZ_DEFAULT;
}

// Local date (YYYY-MM-DDTHH:MM) in a time zone -> UTC instant.
export function zonedToUtc(local: string, timeZone: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(local);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const offset = (t: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
        .formatToParts(new Date(t))
        .map((p) => [p.type, p.value]),
    );
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute)) - t;
  };
  const first = guess - offset(guess);
  const at = guess - offset(first);
  const back = new Date(at);
  return Number.isNaN(back.getTime()) ? null : back;
}

// Schedules the send at a local date and time (workspace time zone). The versions are counted right
// away; recipients and unsubscribes are read again at the set time.
export async function scheduleSend(ctx: Ctx, id: string, input: { confirm: boolean; expectedCount: number; at: string }) {
  requirePermission(ctx.role, "sendNewsletters");
  if (input.confirm !== true) throw new UserError(ERR.confirmRequired);
  const at = zonedToUtc(String(input.at ?? ""), workspaceTimezone(ctx));
  if (!at) throw new UserError(ERR.scheduleInvalid);
  if (at.getTime() < ctx.deps.now().getTime() + SEND.scheduleMinLeadMinutes * TIME.minuteMs) throw new UserError(ERR.scheduleTooSoon);
  const pl = await checkedPlan(ctx, id, Number(input.expectedCount));
  reserveLaunch(ctx, id, quotaIds(pl.active.map((x) => x.cohort.id)), pl.setup.row!.id, pl.keys, "scheduled", at.toISOString(), pl.recipients.length);
  recordAudit(ctx, "send.schedule", `${pl.row.name} (${at.toISOString()})`);
  return { scheduledAt: at.toISOString() };
}

// Cancelling a scheduled send. As soon as the server has taken control (status "launching"), cancelling is
// clearly refused: pausing is still possible and stops everything before the first email.
export function unscheduleSend(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const row = getNlRow(ctx, id);
  if (row.status === "launching") throw new UserError(ERR.launchInProgress, 409, "launchInProgress");
  if (row.status !== "scheduled") throw new UserError(ERR.nothingScheduled, 409);
  if (!releaseLaunch(ctx, id, "scheduled")) throw new UserError(ERR.launchInProgress, 409, "launchInProgress");
  recordAudit(ctx, "send.unschedule", row.name);
}

// List that has grown since the confirmation: tolerated margin (SEND.scheduleGrowthMaxShare and
// SEND.scheduleGrowthMinContacts, the larger of the two).
export function growthAllowance(confirmed: number): number {
  return Math.max(Math.ceil(confirmed * SEND.scheduleGrowthMaxShare), SEND.scheduleGrowthMinContacts);
}

// Server loop: launches the sends whose time has come. Each send is first taken over in one go
// (scheduled -> launching) BEFORE any wait: a second pass of the timer or a cancellation can no longer
// touch it. Then, on behalf of the person who scheduled it, rights read again now; number of recipients
// compared with the confirmed one. A check that blocks pauses the newsletter with the reason (nothing goes out
// silently, the versions stay counted).
export async function runDueSchedules(s: Services) {
  const due = s.db.$client
    .prepare(
      `SELECT id, workspace_id AS ws, COALESCE(launched_by, created_by) AS userId, confirmed_count AS confirmed FROM newsletters
       WHERE status = 'scheduled' AND scheduled_at <= ? AND workspace_id NOT IN ${BUILDING_SHOWCASES}`,
    )
    .all(s.deps.now().toISOString()) as { id: string; ws: string; userId: string | null; confirmed: number | null }[];
  for (const d of due) {
    const claimed = s.db.$client
      .prepare("UPDATE newsletters SET status = 'launching', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'scheduled'")
      .run(nowIso(), d.ws, d.id);
    if (claimed.changes !== 1) continue;
    const scope = new Scope(s.db, d.ws);
    const ctx = memberContext(s, d.ws, d.userId);
    if (!ctx) {
      setNewsletterStatus(scope, d.id, "paused", "launching", "author");
      continue;
    }
    try {
      const pl = await checkedPlan(ctx, d.id, -1, true);
      const grew = d.confirmed === null ? 0 : pl.recipients.length - d.confirmed;
      if (d.confirmed !== null && grew > growthAllowance(d.confirmed)) {
        setNewsletterStatus(scope, d.id, "paused", "launching", `listGrew|${grew}`);
        continue;
      }
      await freezeAndStart(ctx, d.id, pl);
    } catch (e) {
      // The versions stay counted: the newsletter waits for a decision (resume or cancel). The send
      // alert goes out: nobody is in front of the screen at the scheduled time.
      setNewsletterStatus(scope, d.id, "paused", "launching", errReason(e));
    }
  }
}

// Waves of each person's own time. A send "in progress" with a wave whose time has come starts again: the
// unsubscribes are read again before each wave. On behalf of whoever launched or resumed the send, rights read again.
// onlyWorkspace: a single workspace (building a demo in a real database: never the others).
export async function runDueWaves(s: Services, onlyWorkspace?: string) {
  const rows = (
    s.db.$client
      .prepare(
        `SELECT id, workspace_id AS ws, COALESCE(launched_by, created_by) AS userId FROM newsletters WHERE status = 'sending'${onlyWorkspace ? "" : ` AND workspace_id NOT IN ${BUILDING_SHOWCASES}`}`,
      )
      .all() as {
      id: string;
      ws: string;
      userId: string | null;
    }[]
  ).filter((r) => !onlyWorkspace || r.ws === onlyWorkspace);
  for (const r of rows) {
    if (runners.has(r.id)) continue;
    const scope = new Scope(s.db, r.ws);
    if (!hasDueWork(scope, r.id, s.deps.now())) continue;
    const ctx = memberContext(s, r.ws, r.userId);
    if (!ctx) {
      setNewsletterStatus(scope, r.id, "paused", "sending", "author");
      continue;
    }
    try {
      await refreshUnsubscribes(ctx);
      startRunner(ctx, r.id);
    } catch (e) {
      setNewsletterStatus(scope, r.id, "paused", "sending", errReason(e));
    }
  }
}

export function nextWaveOf(ctx: Ctx, id: string): string | null {
  return nextWave(ctx.scope, id, ctx.deps.now());
}

let schedulerTimer: NodeJS.Timeout | null = null;
export function startScheduler(s: Services) {
  if (schedulerTimer) return;
  // One pass at a time: a pass longer than SEND.schedulerPollMs is never overlapped by the next one.
  let busy = false;
  schedulerTimer = setInterval(() => {
    if (busy) return;
    busy = true;
    void Promise.allSettled([
      runDueSchedules(s).catch((e) => console.error("Programmation :", e)),
      runDueWaves(s).catch((e) => console.error("Vagues :", e)),
    ]).finally(() => {
      busy = false;
    });
  }, SEND.schedulerPollMs);
  schedulerTimer.unref?.();
}

// ---------- Pause, resume, failures, uncertain ----------

export function pauseSend(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const row = getNlRow(ctx, id);
  // During preparation ("launching") too: the preparation reads the status again and nothing goes out.
  if (row.status === "sending" || row.status === "launching") setNewsletterStatus(ctx.scope, id, "paused", row.status, "manual");
}

// Whoever restarts a send takes responsibility for it: the following waves go out in their name.
function takeOver(ctx: Ctx, id: string) {
  ctx.scope.update(T.newsletters, { launchedBy: ctx.userId }, eq(T.newsletters.id, id));
}

export async function resumeSend(ctx: Ctx, id: string, input: { expectedCount?: unknown } = {}) {
  requirePermission(ctx.role, "sendNewsletters");
  const row = getNlRow(ctx, id);
  if (row.status !== "paused") throw new UserError(ERR.nothingToResume, 409);
  // Scheduled then stopped at the set time: never frozen, we redo the full launch, with the number of
  // recipients confirmed again by the person who resumes.
  if (!ctx.scope.one(T.sends, eq(T.sends.newsletterId, id)) && !ctx.scope.one(T.campaignSends, eq(T.campaignSends.newsletterId, id))) {
    const expected = input.expectedCount === undefined || input.expectedCount === null || input.expectedCount === "" ? NaN : Number(input.expectedCount);
    if (!Number.isInteger(expected) || expected < 0) throw new UserError(ERR.resumeConfirmCount, 409, "confirmCount");
    // Taking control in one go, before any wait.
    const claimed = ctx.scope
      .prepare(
        "UPDATE newsletters SET status = 'launching', launched_by = @by, confirmed_count = @count, updated_at = @now WHERE workspace_id = @ws AND id = @nl AND status = 'paused'",
      )
      .run({ by: ctx.userId, count: expected, now: nowIso(), nl: id });
    if (claimed.changes !== 1) throw new UserError(ERR.nothingToResume, 409);
    try {
      const pl = await checkedPlan(ctx, id, expected, true);
      await freezeAndStart(ctx, id, pl);
    } catch (e) {
      backToPaused(ctx, id, row.pauseReason);
      throw e;
    }
    recordAudit(ctx, "send.launch", `${row.name} (${expected} destinataires, reprise)`);
    return;
  }
  await refreshUnsubscribes(ctx);
  takeOver(ctx, id);
  setNewsletterStatus(ctx.scope, id, "sending", "paused", null);
  startRunner(ctx, id);
}

// Failed sends (address refused...) go out again: another attempt, without resending to those already served.
export function retryFailed(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const row = getNlRow(ctx, id);
  if (!["done", "paused", "attention"].includes(row.status)) throw new UserError(ERR.nothingToRetry, 409);
  const n = requeueFailed(ctx.scope, id);
  if (n === 0) throw new UserError(ERR.nothingToRetry, 409);
  recordAudit(ctx, "send.retry", `${row.name} (${n})`);
  takeOver(ctx, id);
  setNewsletterStatus(ctx.scope, id, "sending", undefined, null);
  startRunner(ctx, id);
  return { requeued: n };
}

// Uncertain sends (connection cut, timeout): the person may have received the email. The user decides:
// "sent" (checked at the provider) or "resend" (send again, at the risk of a duplicate).
export function resolveUncertain(ctx: Ctx, id: string, decision: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const row = getNlRow(ctx, id);
  const rows = ctx.scope
    .prepare("SELECT COUNT(*) AS n FROM sends WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'uncertain'")
    .get<{ n: number }>({ nl: id });
  const campaigns = ctx.scope.all(T.campaignSends, and(eq(T.campaignSends.newsletterId, id), eq(T.campaignSends.status, "uncertain"))!);
  if (!rows?.n && !campaigns.length) throw new UserError(ERR.nothingUncertain, 409);
  if (decision === "resend") {
    ctx.scope
      .prepare("UPDATE sends SET status = 'pending', error = NULL, updated_at = @now WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'uncertain'")
      .run({ now: nowIso(), nl: id });
    // An uncertain campaign is never resent from here: it is checked at the provider.
    recordAudit(ctx, "send.resolve", `${row.name} : renvoi`);
    if (rows?.n) {
      takeOver(ctx, id);
      setNewsletterStatus(ctx.scope, id, "sending", undefined, null);
      startRunner(ctx, id);
    }
    return { ok: true };
  }
  ctx.scope
    .prepare(
      "UPDATE sends SET status = 'sent', error = 'confirmé par l''utilisateur', updated_at = @now WHERE workspace_id = @ws AND newsletter_id = @nl AND status = 'uncertain'",
    )
    .run({ now: nowIso(), nl: id });
  ctx.scope.update(
    T.campaignSends,
    { status: "sent", updatedAt: nowIso() },
    and(eq(T.campaignSends.newsletterId, id), eq(T.campaignSends.status, "uncertain"))!,
  );
  recordAudit(ctx, "send.resolve", `${row.name} : confirmé`);
  const p = progressOf(ctx.scope, id);
  if (row.status === "attention" && p.pending === 0) setNewsletterStatus(ctx.scope, id, "done", undefined, null);
  return { ok: true };
}

// HubSpot (manual mode): the user confirms they clicked "Envoyer" (Send) in their tool.
export function confirmProviderSent(ctx: Ctx, id: string) {
  requirePermission(ctx.role, "sendNewsletters");
  const row = getNlRow(ctx, id);
  if (row.status !== "awaiting_provider") throw new UserError(ERR.nothingToResume, 409);
  ctx.scope.update(
    T.campaignSends,
    { status: "sent", updatedAt: nowIso() },
    and(eq(T.campaignSends.newsletterId, id), eq(T.campaignSends.status, "draft_ready"))!,
  );
  setNewsletterStatus(ctx.scope, id, "done");
  finishCampaigns(ctx.scope, id);
}

// At server startup: a send "in progress" is paused with its reason; the resume is done by hand.
// At startup: an interrupted send (sends in progress, or a wave already due) pauses and says so;
// a newsletter that only waits for its future waves (each person's own time) keeps its schedule: the
// scheduler resumes it at the time of the next wave. The send alert goes out for each pause.
export function pauseInterruptedSends(db: Db, now: Date = new Date()) {
  // Interrupted preparation ("launching"): nothing could go out; paused, the resume redoes the launch.
  for (const r of db.$client.prepare("SELECT id, workspace_id AS ws FROM newsletters WHERE status = 'launching'").all() as { id: string; ws: string }[]) {
    setNewsletterStatus(new Scope(db, r.ws), r.id, "paused", "launching", "restart");
  }
  const rows = db.$client.prepare("SELECT id, workspace_id AS ws FROM newsletters WHERE status = 'sending'").all() as { id: string; ws: string }[];
  for (const r of rows) {
    const scope = new Scope(db, r.ws);
    const inFlight = db.$client.prepare("SELECT 1 FROM sends WHERE workspace_id = ? AND newsletter_id = ? AND status = 'sending' LIMIT 1").get(r.ws, r.id);
    const futureOnly = !inFlight && !hasDueWork(scope, r.id, now) && nextWave(scope, r.id, now) !== null;
    if (futureOnly) continue;
    setNewsletterStatus(scope, r.id, "paused", "sending", "restart");
  }
}
