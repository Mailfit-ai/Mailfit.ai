import type { Runtime } from "../env.js";
import { editionAllows } from "../env.js";

// Closed beta: a "beta" tool (shared/integrations.ts) only connects in the organizations listed in
// BETA_ORGS. The others see it as "coming soon".
export function betaOpenFor(runtime: Pick<Runtime, "betaOrgs"> | undefined, orgId: string | null | undefined): boolean {
  // Local edition: every tool in closed beta is open (EDITION_CAPABILITIES.betaOpen).
  return !!orgId && (editionAllows("betaOpen") || !!runtime?.betaOrgs?.includes(orgId));
}
