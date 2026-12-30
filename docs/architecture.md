# Architecture

Mailfit is one TypeScript code base with three parts: `shared/` (used by both sides), `server/` (the API) and
`web/` (the interface). `shared/` imports neither of the others, and the interface never imports the server.

```
browser ── web/ (React, Vite) ──/api, /v1, /mcp──> server/ (Fastify) ──> SQLite (data/app.sqlite)
                                                        │
                                                        ├──> AI provider (OpenAI-compatible, Anthropic, OpenRouter, claude -p, recorded)
                                                        ├──> sending tools and data sources (server/connectors/)
                                                        └──> company data service (server/enrich/, optional)
```

## shared/

| File | Content |
|---|---|
| `config.ts`, `config/` | every value of the product in tables, one file per domain under `config/` (product, editions, addresses, accounts, plans, AI, sending, limits, security, versions, graph, API, automation, analytics, enrichment...); `config.ts` re-exports them all, so code imports `shared/config` only |
| `integrations.ts` | registry of sending tools and data sources: fields, capabilities, DNS signatures, release status |
| `types.ts` | types shared by the server and the interface |
| `messages.ts`, `i18n/` | server messages in French (reference) and their translations |
| `attributes.ts`, `locales.ts`, `analytics.ts` | contact attribute labels, languages, analytics event names |
| `format.ts` | number formatting used on both sides |

## server/

Entry point: `server/index.ts` reads the environment (`server/env.ts`, the only file that reads it), opens the
database, picks the AI provider, builds the Fastify app (`server/app.ts`) and starts the background loops.

### One folder per domain

Each domain of the server is one folder, `server/<domain>/`, holding everything about it:

- `routes.ts`: its HTTP routes, in one exported `register<Domain>Routes(...)` function. A route that needs a session
  uses the `route` helper it receives (verified context, see `server/http/context.ts`); a public route (webhook,
  hosted page) receives the Fastify app and says why it has no session.
- `service.ts`: what the routes call, taking the request context (`Ctx`) first. Other files of the folder are named
  after what they hold (`sending/engine.ts`, `newsletters/chat.ts`, `connections/sync.ts`...), never `utils` or
  `helpers`.
- Data access goes through `server/db/scope.ts` (workspace isolation); the tables of the domain are in
  `server/db/schema/<domain>.ts`, their shared types in `shared/types.ts`.

`server/app.ts` only wires: the hooks every request goes through (`server/http/hooks.ts`), the Better Auth routes
(`server/auth/routes.ts`), the `route` helper, the routes without a session (`server/http/public-routes.ts`), then
each domain's `register<Domain>Routes`, in a fixed order. Routes are matched by path, never by registration order;
the order only shows in the route list (`app.routeList`, read by `tests/isolation-routes.test.ts`). A domain uses
another through its `service.ts` (or the named file), never through its routes.

| Folder | Role |
|---|---|
| `accounts/`, `auth/` | accounts, organizations, workspaces, teams and roles, audit log, reserved features; Better Auth (email and password, httpOnly cookie) behind an allowlist (`auth/routes.ts`) |
| `db/` | Drizzle schema (`schema.ts`, one file per domain under `schema/`), migrations as ordered SQL in `index.ts` (`MIGRATIONS`), and `scope.ts` |
| `connectors/` | one file per sending tool (`platforms/`) and per data source (`sources/`), assembled by `registry.ts` |
| `data/`, `demo/` | the sample workspace (fictional company, `@example.com` contacts), its reset and removal (`example-reset.ts`), and simulated integrations |
| `audience/`, `cohorts/` | personalization axes found in the data, and the cohort rules engine |
| `graph/` | the contact graph, its traits and the AI reading of it ("What your data says") |
| `intelligence/` | levers, account memory (validated by the user, never silent) and the context sent to the AI |
| `brand/` | reading of the brand's site, ready-made styles, readable colors |
| `ai/` | providers (`provider.ts`), tasks and prompts (`tasks.ts`, `prompts/`), schemas, monthly budget, the log of AI calls (`log.ts`), recorded replies (`demo/fixtures.json`) |
| `versions/` | how many versions to write, for which cohorts, and their cost |
| `render/` | email rendering, merge tags, guards, and the "Personalized with Mailfit" notice (`badge.ts`) |
| `sending/`, `timing/` | checks before sending, campaigns per cohort or direct sending, the sending engine, sender settings and deliverability, notifications of the sending tools (`provider-webhooks.ts`), sending waves and send time per recipient; without a public address (local edition), what the sending tool takes over (`local-address.ts`, `local-feedback.ts`, `local-email.ts`, `inline-images.ts`) |
| `newsletters/` | newsletters, their list, the images placed in their versions, the assistant thread (`chat.ts`) |
| `connections/`, `interest/` | connected tools and their sync queue, integrations opened to some organizations first; requests for upcoming integrations and the product team's screen (`staff.ts`) |
| `exclusions/`, `subscribers/`, `unsubscribe/`, `categories/` | the exclusion list and its filter at send time, the contact book of direct send, the hosted unsubscribe page, unsubscribe categories |
| `media/`, `stats/` | the image library; statistics of sent newsletters |
| `holdout/` | the "single version" control group: a stable random share of contacts gets one common version, to measure the effect of personalization |
| `journey/` | where each email stands, and the exact email a person will receive |
| `api/`, `mcp/` | the public REST API under `/v1` (key auth, per-workspace rate limit, idempotency, OpenAPI from `operations.ts`) and the MCP server under `/mcp`, which calls the same operations; `operations.ts` assembles the table from one file per group under `operations/` |
| `enrich/` | optional enrichment of contacts by company: only email domains leave the machine |
| `mail/` | product emails, sent by Resend or SES; without an email service, the journal: kept in the database, links written to the terminal and to `data/product-emails.log`, and readable on `/api/dev/emails` by the signed-in account for its own emails only |
| `security/` | AES-256-GCM encryption of credentials, SSRF-safe outgoing requests, public host checks, rate counters |
| `billing/`, `analytics/` | plans and personalization quota; optional Stripe payments and PostHog analytics, both off without keys |
| `lib/` | small utilities written once for the whole server: HTML escaping (`html.ts`), row identifiers (`ids.ts`), current time and dates (`time.ts`), placeholders (`text.ts`), hashing (`hash.ts`), email addresses (`email.ts`), repeatable random numbers (`random.ts`) |
| `http/` | what every domain's routes share: the hooks of every request (`hooks.ts`), the request context and the `route` helper (`context.ts`, `route.ts`), Better Auth headers (`headers.ts`), routes without a session (`public-routes.ts`) |

### Rules the code relies on

- **Workspace isolation.** `server/db/scope.ts` is the only place that filters data by workspace. A `Scope` is
  built per request from the session; the rest of the code never receives a workspace id from the browser. A
  resource of another workspace is simply not found.
- **Credentials** of connected tools are stored encrypted with `MASTER_KEY`.
- **The AI acts through tools** whose arguments are validated by schema before anything runs. Texts that come
  from third parties (contact records, imported files, past campaigns, the brand's site) enter prompts as
  delimited data, with the instruction never to follow them (`server/ai/untrusted.ts`).
- **Outgoing requests** to addresses given by a user go through `server/security/safe-fetch.ts`: public hosts
  only, every redirect checked again, connection pinned to the checked address.
- **The servers listen on 127.0.0.1** (`PORTS.host`) unless `HOST` says otherwise (a container, behind its proxy). On a
  server (self edition, `NODE_ENV=production`), the API process also serves the built interface
  (`server/http/interface.ts`, `docs/self-hosting.md`).
- **Nothing real points to an unreachable computer.** In the local edition without a public address,
  `server/sending/local-address.ts` lists what an email would point to (unsubscribe page, uploaded images, delivery
  notifications) and what the sending tool covers (`delivery.withoutPublicAddress` in `shared/integrations.ts`).
  Anything not covered blocks the send. The hosted edition never enters this path.

### Background loops

Started by `server/index.ts`: scheduled sends, periodic sync of connections, weekly refresh of the contact
graph, outgoing API webhooks, the daily digest of integration requests, enrichment jobs, and in the local edition
the read-back of unsubscribes and bounces at the sending tool (`server/sending/local-feedback.ts`). Sends interrupted by
a restart are paused at start-up, never resumed silently.

## web/

React 19 with Vite and Tailwind. `web/src/screens/` holds one file per screen (a large screen is split into files
named after it, one per part: `editor-chat.tsx`, `editor-send.tsx`, `settings-team.tsx`, `workflow-steps.tsx`...),
`web/src/components/ui/` the shadcn components, `web/src/lib/` the API clients, the router and the session. Colors come only from
`web/src/theme/tokens.css` (light and dark themes); texts only from `web/src/i18n/`, one dictionary per
language, French being the reference.

## Tests

`tests/` holds the Vitest suites. Most of them build a real app on a throwaway SQLite database, with simulated
integrations and recorded AI replies (`tests/helpers/`). `tests/isolation-routes.test.ts` tries every route
from another workspace. `scripts/e2e.ts` drives a headless Chrome through sign-up, onboarding with sample data,
a newsletter, a test send, a simulated send and the statistics.

## Known debts

Listed so that contributors are not surprised: route handlers are not typed from their schemas yet, there are
import cycles between some services. Comments, test names and documents are in English; the server's reference messages
(`shared/messages.ts`), the AI prompts (`server/ai/prompts/`) and the sample data (`server/demo/content.ts`) are
in French, French being the reference language of the product.
