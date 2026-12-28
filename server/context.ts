// Languages: the server's text tables follow the request's language (installed on the first import).
import "./i18n.js";
import type { Db } from "./db/index.js";
import type { Scope } from "./db/scope.js";
import type { Auth } from "./auth/auth.js";
import type { AiProvider } from "./ai/provider.js";
import type { ConnectorDeps } from "./connectors/types.js";
import type { OrgType, Role } from "../shared/config.js";
import type { LocaleCode } from "../shared/locales.js";
import type { Runtime } from "./env.js";
import type { MediaStorage } from "./media/storage.js";
import type { ProductMail } from "./mail/product.js";
import type { BillingRuntime } from "./billing/service.js";
import type { EnrichRuntime } from "./enrich/service.js";
import type { FlagEvaluator } from "./accounts/features.js";

// What exists once for the whole server.
export interface Services {
  db: Db;
  auth: Auth;
  masterKey: string;
  ai: AiProvider;
  deps: ConnectorDeps;
  // Settings read from the environment (addresses, proxies, production): server/env.ts.
  runtime: Runtime;
  outboxDir?: string;
  // Image storage (server/media/storage.ts; in memory if absent).
  media?: MediaStorage;
  // Product emails (verification, invitations, send alerts). Absent: nothing is sent.
  mail?: ProductMail;
  // Stripe payment (null or absent: payment closed, no call).
  billing?: BillingRuntime | null;
  // Enrichment of contacts by their company (server/enrich; absent: simulated outside production).
  enrich?: EnrichRuntime;
  // Restricted features: flag evaluation replaced (tests). Absent: PostHog (server/accounts/features.ts).
  flags?: FlagEvaluator;
  // Replaced event readers (tests): absent, real connectors or simulator (server/automation/sources.ts).
  eventReaders?: Partial<Record<string, import("./automation/sources.js").EventReader>>;
}

export interface WorkspaceInfo {
  id: string;
  name: string;
  teamId: string;
  fromName: string | null;
  fromEmail: string | null;
  replyTo: string | null;
  // Languages: workspace language ("fr-FR"), default language of its newsletters and of its graph.
  language: LocaleCode;
}

// What belongs to one request: built in a single place (server/http/context.ts) from
// the session. `scope` is the only access to the active workspace's data.
export interface Ctx extends Services {
  scope: Scope;
  userId: string;
  userName: string;
  orgId: string;
  orgType: OrgType;
  role: Role;
  workspace: WorkspaceInfo;
  // Demo organization (simulated connectors, no network call).
  demo?: boolean;
  // Demo client in a real organization: neither personalization quota nor AI cap used up.
  demoClient?: boolean;
  // The shared showcase opened by this session (server/demo/showcase.ts): read-only.
  showcase?: boolean;
}

export class UserError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code?: string,
  ) {
    super(message);
  }
}
