import { PLATFORM_CONNECTORS } from "../../server/connectors/registry.js";
import { PLATFORMS, platformSpec, type PlatformSpec } from "../../shared/integrations.js";

// Test entry in CLOSED beta (closedBeta): no real tool has been in it since 22/12/2026, the mechanism stays for
// a future tool. The entry copies an existing tool (fields, capabilities, connector) under another identifier, for the
// duration of a test; the registry is restored afterwards.
export const BETA_FIXTURE_ID = "beta_fixture";

export function addClosedBetaFixture(base: string): { spec: PlatformSpec; remove: () => void } {
  const source = platformSpec(base)!;
  const connector = PLATFORM_CONNECTORS.find((c) => c.id === base)!;
  const spec: PlatformSpec = { ...source, id: BETA_FIXTURE_ID, availability: "beta", closedBeta: true, unverified: undefined, featured: undefined };
  PLATFORMS.push(spec);
  PLATFORM_CONNECTORS.push({ ...connector, id: BETA_FIXTURE_ID });
  return {
    spec,
    remove() {
      const i = PLATFORMS.findIndex((p) => p.id === BETA_FIXTURE_ID);
      if (i >= 0) PLATFORMS.splice(i, 1);
      const j = PLATFORM_CONNECTORS.findIndex((p) => p.id === BETA_FIXTURE_ID);
      if (j >= 0) PLATFORM_CONNECTORS.splice(j, 1);
    },
  };
}
