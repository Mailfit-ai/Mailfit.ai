import net from "node:net";
import { IMAGES } from "../../shared/config.js";
import { EDITION_TEXT } from "../../shared/messages.js";
import { UserError, type Services } from "../context.js";
import type { Db } from "../db/index.js";
import { editionAllows } from "../env.js";
import { deleteSetting, readSetting, writeSetting } from "../instance/settings.js";
import { platformSpec, type LocalCoverage } from "../../shared/integrations.js";

// The address readers' mail clients use for what Mailfit serves itself: the unsubscribe page, the images, the
// notifications of the sending tool. In the hosted edition it is PUBLIC_URL. In the self-hosted edition it is the public
// address set in Settings > Sending (or LINKS_PUBLIC_URL), else the local address of the interface, which nobody
// outside this computer can reach: real sends that would depend on it are blocked (server/sending/service.ts).

export function publicAddress(s: Pick<Services, "db" | "runtime">): string {
  if (!editionAllows("localAddressGuard")) return s.runtime.publicUrl;
  return readSetting<{ url: string }>(s.db, "publicAddress")?.url || s.runtime.linksUrl || s.runtime.publicUrl;
}

// This computer or its local network: loopback, private ranges, link-local, .local and .localhost names.
function isLocalAddress(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return true;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host === "0.0.0.0") return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split(".").map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0;
  }
  if (net.isIPv6(host)) return host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80");
  return !host.includes(".");
}

// What a real send would make point to this computer: the unsubscribe link (Mailfit's own page, direct sending), the
// images uploaded to Mailfit, and the provider's notifications (bounces, complaints) received by webhook.
type LocalNeed = "unsubscribe" | "images" | "bounces";

export interface LocalAddressIssues {
  // The address the email would point to.
  base: string;
  // What would point there, and what of it the sending tool does not take over (shared/integrations.ts,
  // delivery.withoutPublicAddress). Empty `missing`: the send can go out, through the provider's mechanisms.
  needs: LocalNeed[];
  missing: LocalNeed[];
}

// The coverage in force: only in the local edition, when the address readers would see is this computer.
// Null everywhere else (hosted edition, public address set): nothing changes.
export function localCoverage(s: Pick<Services, "db" | "runtime">, provider: string | null | undefined): LocalCoverage | null {
  if (!editionAllows("localAddressGuard") || !isLocalAddress(publicAddress(s))) return null;
  return platformSpec(provider ?? "")?.capabilities.delivery.withoutPublicAddress ?? {};
}

const COVERED: Record<LocalNeed, (c: LocalCoverage) => boolean> = {
  unsubscribe: (c) => !!c.unsubscribe,
  images: (c) => !!c.images,
  bounces: (c) => c.bounces === "polled",
};

// oursUnsubscribe: the unsubscribe link is Mailfit's own page (direct sending); a campaign tool (Brevo,
// Mailchimp...) hosts its own and needs nothing here. The provider's notifications only matter in direct sending.
export function localAddressIssues(
  s: Pick<Services, "db" | "runtime">,
  input: { provider?: string | null; oursUnsubscribe: boolean; html: string },
): LocalAddressIssues | null {
  const coverage = localCoverage(s, input.provider);
  if (!coverage) return null;
  const spec = platformSpec(input.provider ?? "");
  const needs: LocalNeed[] = [];
  if (input.oursUnsubscribe) needs.push("unsubscribe");
  if (input.html.includes(`${IMAGES.path}/`)) needs.push("images");
  if (spec?.capabilities.delivery.bounces === "webhook") needs.push("bounces");
  if (!needs.length) return null;
  return { base: publicAddress(s), needs, missing: needs.filter((n) => !COVERED[n](coverage)) };
}

// ---------- The setting (Settings > Sending, self-hosted edition) ----------

export function publicAddressView(s: Pick<Services, "db" | "runtime">) {
  const saved = readSetting<{ url: string }>(s.db, "publicAddress")?.url ?? "";
  const current = publicAddress(s);
  return { saved, current, local: isLocalAddress(current) };
}

// An https origin without path; empty: back to the default (LINKS_PUBLIC_URL, else this computer).
export function savePublicAddress(db: Db, raw: unknown, now: Date) {
  const v = String(raw ?? "")
    .trim()
    .replace(/\/+$/, "");
  if (!v) return deleteSetting(db, "publicAddress");
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new UserError(EDITION_TEXT.publicAddressInvalid, 400, "publicAddressInvalid");
  }
  if (u.protocol !== "https:" || u.pathname !== "/" || u.search || u.hash || u.username || u.password || isLocalAddress(u.origin))
    throw new UserError(EDITION_TEXT.publicAddressInvalid, 400, "publicAddressInvalid");
  writeSetting(db, "publicAddress", { url: u.origin }, { masterKey: "", now });
}
