import { readEnrichEnv } from "../../server/enrich/service.js";

// Name of the default enrichment provider, read from its URL (server/env.ts). The tests check that it
// never appears in front of a client unless they write it themselves.
export const ENRICH_PROVIDER_NAME = new URL(readEnrichEnv({}).apiUrl).hostname.split(".").at(-2)!;
export const ENRICH_PROVIDER = new RegExp(ENRICH_PROVIDER_NAME, "i");
