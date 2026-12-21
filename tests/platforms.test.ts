import { pullResult } from "../server/connectors/types.js";
import { describe, expect, it } from "vitest";
import { EXAMPLE } from "../shared/config.js";
import { hasConnector, PLATFORMS, SOURCES } from "../shared/integrations.js";
import { PLATFORM_CONNECTORS, SOURCE_CONNECTORS } from "../server/connectors/registry.js";
import { resendPlatform } from "../server/connectors/platforms/resend.js";
import { header, mockFetch } from "./helpers/http.js";

const content = {
  name: "N - C",
  subject: "Objet",
  preheader: "Pré",
  html: "<p>h</p>",
  text: "t",
  fromName: "Marque",
  fromEmail: "news@example.com",
  replyTo: "",
};

describe("catalog and connectors: the declared capabilities are the implemented ones", () => {
  it("each newsletter tool", () => {
    for (const spec of PLATFORMS.filter(hasConnector)) {
      const c = PLATFORM_CONNECTORS.find((x) => x.id === spec.id);
      expect(c, spec.id).toBeTruthy();
      const cap = spec.capabilities;
      expect(!!c!.readAudience, `${spec.id} readAudience`).toBe(cap.readAudience !== "no");
      expect(!!c!.pastCampaigns, `${spec.id} pastCampaigns`).toBe(cap.pastCampaigns !== "no");
      if (cap.send === "direct") expect(c!.direct, spec.id).toBeTruthy();
      if (cap.send === "campaigns") expect(c!.campaigns?.sendCampaign, spec.id).toBeTruthy();
      // Manual mode: never a simulated send.
      if (cap.send === "manual") expect(c!.campaigns && !c!.campaigns.sendCampaign).toBe(true);
      if (cap.sendTest) expect(!!(c!.direct || c!.campaigns?.sendTest), spec.id).toBe(true);
      expect(!!c!.stats, `${spec.id} stats`).toBe(cap.stats.length > 0);
    }
    expect(PLATFORM_CONNECTORS).toHaveLength(PLATFORMS.filter(hasConnector).length);
    // The "coming soon" providers have no connector.
    for (const spec of PLATFORMS.filter((p) => !hasConnector(p))) expect(PLATFORM_CONNECTORS.find((x) => x.id === spec.id)).toBeUndefined();
  });
  it("each source, and Pipedrive is only a source", () => {
    for (const spec of SOURCES)
      expect(
        SOURCE_CONNECTORS.find((x) => x.id === spec.id),
        spec.id,
      ).toBeTruthy();
    expect(SOURCE_CONNECTORS).toHaveLength(SOURCES.length);
    expect(PLATFORMS.some((p) => p.id.includes("pipedrive"))).toBe(false);
  });
});

describe("Resend (HTTP simulated from resend.com/docs)", () => {
  it("User-Agent required, paginated contacts, statistics by message identifiers", async () => {
    const { deps, calls } = mockFetch((url) => {
      if (url.pathname === "/contacts" && !url.searchParams.get("after"))
        return { body: { data: [{ id: "c1", email: "a@example.com", unsubscribed: false }], has_more: true } };
      if (url.pathname === "/contacts") return { body: { data: [{ id: "c2", email: "b@example.com", unsubscribed: true }], has_more: false } };
      if (url.pathname === "/emails/metrics")
        return { body: { totals: { sent: 2, delivered: 2, unique_opened: 1, unique_clicked: 0, unsubscribed: 0, bounced: 0 } } };
      return { status: 404, body: {} };
    });
    const aud = await resendPlatform.readAudience!({ apiKey: "re" }, deps);
    expect(aud.records).toHaveLength(2);
    expect(aud.unsubscribed).toEqual(["b@example.com"]);
    expect(calls[1].url.searchParams.get("after")).toBe("c1");
    expect(header(calls[0].init, "User-Agent")).toBeTruthy();
    const stats = await resendPlatform.stats!({ apiKey: "re" }, deps, { messageIds: ["m1", "m2"] });
    expect(stats).toMatchObject({ sent: 2, delivered: 2, opens: 1, clicks: 0 });
    // Repeated parameters without brackets (resend.com/docs/api-reference/emails/get-metrics).
    expect(calls.at(-1)!.url.searchParams.getAll("email_id")).toEqual(["m1", "m2"]);
    expect(calls.at(-1)!.url.searchParams.get("metrics")).toContain("unique_opened");
  });
});
