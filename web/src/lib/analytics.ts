// In-browser audience measurement (PostHog, posthog-js). Loaded separately (dynamic import) and only if
// the server provides a key in /api/meta: without POSTHOG_KEY, nothing is downloaded or sent.
// Everything goes through the relay on our domain (ANALYTICS.relayPath): the security policy stays "'self'".
// Never a secret nor a client's contact: masked inputs, addresses masked in texts, contacts and
// secrets screens marked ph-no-capture (neither recorded nor captured on click), network bodies never read.
import type { PostHog } from "posthog-js";
import { ANALYTICS } from "../../../shared/config";
import { originParams, redactDeep, redactText, redactUrl } from "../../../shared/analytics";

export interface AnalyticsMeta {
  key: string;
  apiHost: string;
  uiHost: string;
  environment: string;
}

let ph: PostHog | null = null;
let loading: Promise<PostHog | null> | null = null;
// Events requested before loading: sent as soon as it is done.
const pending: ((p: PostHog) => void)[] = [];

function run(fn: (p: PostHog) => void) {
  try {
    if (ph) fn(ph);
    else if (loading) pending.push(fn);
  } catch {
    // never surface an error to the interface
  }
}

// Person properties allowed to keep an address: only the identified user's.
const KEEP = ["$set.email", "$set_once.email"];

// Exported for its test: a masked event must keep the project's public key, without which PostHog rejects it.
export function scrub(event: any) {
  if (!event) return event;
  const identify = event.event === "$identify" || event.event === "$set";
  // posthog-js stores the project's public key in "properties.token": masking would take it for a secret
  // (property name "token") and PostHog would answer 401. It is put back as is, and only it.
  const projectKey = event.properties?.token;
  event.properties = redactDeep(event.properties ?? {}, { keep: identify ? KEEP : [] });
  if (typeof projectKey === "string" && ANALYTICS.keyPattern.test(projectKey)) event.properties.token = projectKey;
  if (event.$set) event.$set = redactDeep(event.$set, { keep: ["email"] });
  if (event.$set_once) event.$set_once = redactDeep(event.$set_once, { keep: ["email"] });
  for (const k of ["$current_url", "$pathname", "$referrer", "$initial_current_url"]) {
    if (typeof event.properties[k] === "string") event.properties[k] = redactUrl(event.properties[k], ANALYTICS.readerPaths);
  }
  return event;
}

export function startAnalytics(meta: AnalyticsMeta | null | undefined): void {
  if (!meta || ph || loading || !ANALYTICS.keyPattern.test(meta.key)) return;
  loading = import("posthog-js")
    .then(({ default: posthog }) => {
      posthog.init(meta.key, {
        api_host: meta.apiHost,
        ui_host: meta.uiHost,
        defaults: "2026-08-30",
        person_profiles: "identified_only",
        capture_pageview: "history_change",
        capture_pageleave: true,
        autocapture: true,
        rageclick: true,
        capture_dead_clicks: true,
        capture_heatmaps: true,
        capture_performance: { network_timing: true, web_vitals: true },
        capture_exceptions: true,
        enable_recording_console_log: true,
        session_recording: {
          maskAllInputs: true,
          maskTextFn: (text: string) => redactText(text),
          blockClass: ANALYTICS.noCaptureClass,
          recordHeaders: false,
          recordBody: false,
          maskCapturedNetworkRequestFn: (req: any) => {
            req.name = redactUrl(String(req.name ?? ""), ANALYTICS.readerPaths);
            delete req.requestBody;
            delete req.responseBody;
            delete req.requestHeaders;
            delete req.responseHeaders;
            return req;
          },
        },
        before_send: scrub,
      } as any);
      posthog.register({ environment: meta.environment, app: "interface" });
      const origin = originParams(window.location.search, ANALYTICS.originParams, ANALYTICS.originPrefixes, ANALYTICS.originMaxChars);
      if (Object.keys(origin).length) posthog.register_once(Object.fromEntries(Object.entries(origin).map(([k, v]) => [`origin_${k}`, v])));
      ph = posthog;
      for (const fn of pending.splice(0)) run(fn);
      return posthog;
    })
    .catch(() => null);
}

export interface Identity {
  user: { id: string; name: string; email: string };
  organization?: { id: string; name: string; type: string } | null;
  workspace?: { id: string; name: string } | null;
  role?: string | null;
  plan?: string | null;
}

let identified = "";

// The signed-in person and their two groups (organization, workspace). The landing's origin parameters are
// set only once on the person.
export function identify(who: Identity): void {
  const key = `${who.user.id}|${who.organization?.id ?? ""}|${who.workspace?.id ?? ""}`;
  if (key === identified) return;
  identified = key;
  run((p) => {
    const once = Object.fromEntries(Object.entries(p.persistence?.props ?? {}).filter(([k, v]) => k.startsWith("origin_") && typeof v === "string")) as Record<
      string,
      string
    >;
    p.identify(who.user.id, { email: who.user.email, name: who.user.name, role: who.role ?? null, plan: who.plan ?? null }, once);
    if (who.organization)
      p.group(ANALYTICS.groups.organization, who.organization.id, { name: who.organization.name, org_type: who.organization.type, plan: who.plan ?? null });
    if (who.workspace) p.group(ANALYTICS.groups.workspace, who.workspace.id, { name: who.workspace.name });
  });
}

// Sign-out: the next person on this browser starts again with a fresh id.
export function resetAnalytics(): void {
  identified = "";
  run((p) => p.reset());
}

// Interface event (welcome step, plans page): with no typed value.
export function capture(event: "onboarding_step" | "pricing_viewed", props: Record<string, string | number | boolean | null> = {}): void {
  run((p) => p.capture(event, props));
}

export const NO_CAPTURE = ANALYTICS.noCaptureClass;
