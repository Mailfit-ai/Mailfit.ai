import { IMAGES } from "../../shared/config.js";
import { platformSpec } from "../../shared/integrations.js";
import type { Ctx } from "../context.js";
import type { InlineImage } from "../connectors/types.js";
import { imagesWeight } from "../media/service.js";
import { check } from "./checks.js";
import { inlineImages, inlineLimitBytes } from "./inline-images.js";
import { localAddressIssues, localCoverage } from "./local-address.js";
import { localReadiness } from "./local-feedback.js";
import type { SendSetup } from "./prepare.js";

// A transactional email (API template, workflow step) in the local edition without a public address: the same rules as a
// newsletter (server/sending/service.ts). Null where nothing changes (hosted edition, public address set, example tool).
export async function prepareLocalEmail(
  ctx: Ctx,
  setup: SendSetup,
  email: { html: string; text: string; unsub?: string; fromEmail: string; label: string },
): Promise<{ problems: string[]; html: string; text: string; hosted: boolean; attachments?: InlineImage[] } | null> {
  const provider = setup.row?.provider;
  if (!provider || platformSpec(provider)?.example) return null;
  // Only an email that carries Mailfit's unsubscribe link needs one hosted elsewhere (a transactional email
  // without it goes out without the provider's list management, so an unsubscribed reader still receives it).
  const unsub = email.unsub && (email.html.includes(email.unsub) || email.text.includes(email.unsub)) ? email.unsub : undefined;
  const issues = localAddressIssues(ctx, { provider, oursUnsubscribe: !!unsub, html: email.html });
  if (!issues) return null;
  const blocked = (problems: string[]) => ({ problems, html: email.html, text: email.text, hosted: false });
  const missing = issues.missing.map((n) =>
    n === "unsubscribe"
      ? check("localUnsubscribe", "block", { url: issues.base })
      : n === "images"
        ? check("localImages", "block", { cohort: email.label, url: issues.base })
        : check("localWebhooks", "block"),
  );
  if (missing.length) return blocked(missing.map((c) => c.message));
  const coverage = localCoverage(ctx, provider)!;
  const ready = (await localReadiness(ctx, email.fromEmail)) ?? [];
  const notReady = ready.filter((c) => c.level === "error").map((c) => check(c.id, "block", c.vars ?? {}).message);
  if (notReady.length) return blocked(notReady);
  let { html, text } = email;
  const hosted = !!(unsub && coverage.unsubscribe);
  if (hosted) {
    const tag = coverage.unsubscribe!.tag;
    html = html.split(unsub!).join(tag);
    text = text.split(unsub!).join(tag);
    const n = html.split(tag).length - 1 + (text.split(tag).length - 1);
    if (n > coverage.unsubscribe!.maxTags)
      return blocked([check("localUnsubscribeTags", "block", { cohort: email.label, n, max: coverage.unsubscribe!.maxTags }).message]);
  }
  if (!html.includes(`${IMAGES.path}/`)) return { problems: [], html, text, hosted };
  const max = inlineLimitBytes(coverage);
  const bytes = imagesWeight(ctx, html).bytes;
  if (bytes > max)
    return blocked([check("localImagesTooHeavy", "block", { cohort: email.label, kb: Math.ceil(bytes / 1024), max: Math.floor(max / 1024) }).message]);
  try {
    const inlined = await inlineImages(ctx, html);
    return { problems: [], html: inlined.html, text, hosted, attachments: inlined.attachments };
  } catch {
    return blocked([check("localImages", "block", { cohort: email.label, url: issues.base }).message]);
  }
}
