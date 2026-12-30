# Transactional emails through the API

**Works with Amazon SES or Resend.** A transactional email is made from a newsletter: one frozen version
per group of readers. Your product sends it to one person at a time (a welcome email, a receipt, a reminder); Mailfit
picks the version of the person's group, without calling the AI, fills in the variables and sends it through your
direct sending tool. Sending tools that work by campaign (Brevo, Mailchimp...) cannot send them.

The same emails are used by [workflows](workflows.md).

## 1. Connect Amazon SES or Resend

Settings > Integrations, then Settings > Sending for the sender. Until one is connected, the Transactional emails and
Workflows screens show a banner with a button to connect one.

## 2. Create a transactional email

In the interface: **Transactional emails > New email**. Choose a newsletter whose versions are written, a name and a
kind:

| Kind | What applies |
|---|---|
| `transactional` | bounces, complaints and manual exclusions always; marketing unsubscribes do not |
| `marketing` | every unsubscribe rule, the email's own unsubscribe category if you give one |

Declare the variables the email uses (`{{order_number}}` in the text). Types: `text`, `number`, `date`, `amount`,
`link` (with the domains allowed in links). A variable can carry an example and a fallback value. The person's own
fields are always known: `{{prenom}}`, `{{nom}}`, `{{email}}`, `{{entreprise}}`. Any other tag without a fallback
makes the email invalid.

Creating a transactional email uses one personalization of the quota per group, once (versions you wrote yourself
excepted). Sending it uses one when Mailfit's AI adapts it to the person ([personalization](personalization.md)), and
nothing when it leaves in the group's version. With no personalization left, emails keep going out in the group's
version.

Through the API, `POST /v1/templates` takes exactly one of `newsletterId` (versions written and validated) or
`brief` (Mailfit's AI writes the versions; if it has questions, the answer is `409 templateNotReady` with the
`newsletterId` to answer them).

## 3. Create an API key

**Settings > API and MCP > New key.** The key (`mf_live_...`) is shown once. Permissions:

| Permission | Allows |
|---|---|
| `read` | reading contacts, newsletters, transactional emails and results |
| `write` | creating and changing (transactional emails, contacts...) |
| `send` | sending newsletters and transactional emails |
| `templates` | sending transactional emails only: nothing else is readable or sendable with it |
| `events` | `POST /v1/events` only |

For a key placed in your product's code, give `templates` and `events`, and restrict it to the emails it sends
and, if you can, to your servers' IP addresses (both on the key's form).

## 4. Send

```sh
curl https://mailfit.example.com/v1/templates/mdl_XXXX/send \
  -H "Authorization: Bearer $MAILFIT_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: order-1042" \
  -d '{
    "email": "jeanne@example.com",
    "traits": { "plan": "team" },
    "variables": { "order_number": "1042" }
  }'
```

- `email`: the recipient.
- `traits` (optional): what you know of the person, used to choose the version.
- `variables`: the values of the declared variables; an undeclared one is refused (`422 variableUnknown`).
- `allowDuplicate` (optional): see below.

The answer gives the send, the `messageId` of the sending tool and the version chosen, with the reason:
`{ id, status, to, messageId, version: { cohortId, name, subject, reason } }`.

`POST /v1/templates/{id}/choose` takes the same `email` and `traits` and says which version would go, without
sending anything. `GET /v1/templates/{id}/results` gives sends, opens, clicks and bounces per version.

The Transactional emails screen shows the same call, filled in for each email, and a trial send.

### Idempotency key

`Idempotency-Key` is required on a send: the same key never sends twice. The first answer is kept 24 hours and
replayed (`Idempotent-Replayed: true`). The same key with another body: `422 idempotencyConflict`; while the first
call is still running: `409 idempotencyInFlight`. Use your own id of the action (the order, the sign-up).

Without a new key, the same email, recipient and variables within 10 minutes are refused
(`409 duplicateSend`), unless `allowDuplicate` is `true`.

## Limits

| Limit | Value | Answer |
|---|---|---|
| Requests per workspace, all keys, `/v1` and `/mcp` together | per minute, given by `GET /v1/me` | `429 rateLimited` |
| Transactional email sends per workspace | per hour, given by `GET /v1/me` | `429 templateSendRate` |
| Sends of one email to one person | 5 per day | `429 recipientCap` |
| Transactional email sends per workspace | 2,000 per day | `429 dailyCap` |
| Bounces or complaints over 24 hours (after 50 sends) | above 5 % or 0.3 % | `409 automationPaused`: every automatic send of the workspace stops until an owner resumes them |

Every answer carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds). A `429` carries
`details.retryAfter`. Values: `API.rateLimits` and `AUTOMATION` in `shared/config/`. In the self edition, the two
rates are 600 requests per minute and 10,000 transactional email sends per hour; `API_REQUESTS_PER_MINUTE` and
`API_TEMPLATE_SENDS_PER_HOUR` change them.

## Errors

Every error has the same shape, with a stable code:

```json
{ "error": { "code": "excluded", "message": "...", "details": {} } }
```

| Status | Codes |
|---|---|
| 400 | `invalidInput` (with the paths of the wrong fields), `idempotencyRequired`, `idempotencyInvalid`, `invalidEmail`, `variablesInvalid` |
| 401 | `missingKey`, `invalidKey`, `keyOwnerGone` |
| 403 | `scopeMissing` (the permission is in `details.scope`), `ipNotAllowed`, `planRequired` (hosted service, free plan: transactional emails and workflows are in the paid plans) |
| 404 | `notFound`, `routeNotFound` |
| 409 | `excluded`, `duplicateSend`, `automationPaused`, `templateArchived`, `templateInvalid`, `templateNotReady`, `templateNotDirect`, `templateNoSender`, `localAddress`, `idempotencyInFlight` |
| 422 | `variableUnknown`, `variableMissing`, `variableInvalid`, `variableTooLong`, `variableNotLink`, `templateNoVersion`, `idempotencyConflict` |
| 429 | `rateLimited`, `templateSendRate`, `recipientCap`, `dailyCap` |
| 502 | `sendUncertain`: the sending tool did not answer clearly. Do not send again with a new key: replay the same `Idempotency-Key` |

`localAddress`: the email would point to an address of the computer Mailfit runs on (unsubscribe, images), which
readers cannot open. See [Sending without a public address](../README.md#sending-without-a-public-address).

## Events

`POST /v1/events` records what a person did in your product. It starts the [workflows](workflows.md) waiting for
that event.

```sh
curl https://mailfit.example.com/v1/events \
  -H "Authorization: Bearer $MAILFIT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "user.signed_up",
    "email": "jeanne@example.com",
    "properties": { "plan": "team" },
    "dedupKey": "signup-8812"
  }'
```

- `name`: letters, digits and `_ . : $ -` and spaces, 80 characters at most.
- `properties` (optional): 50 at most; texts are cut at 1,000 characters.
- `traits` (optional): merged into the contact.
- `dedupKey` (optional): your id of the event, recorded once. Without it, the same name, person and properties
  within a minute are one event.
- `occurredAt` (optional): ISO 8601; default now. More than 5 minutes in the future: the reception time is used.
  Workflows ignore an event older than their tolerance (two hours by default).
- `subscribe` (optional): `true` only if your product collected the person's agreement to marketing emails. An
  unknown person is added to the contacts without being subscribed otherwise, and nobody unsubscribed is
  subscribed again.

Answer `202`: `{ id, duplicate, personCreated, subscribed, occurredAt }`.

## MCP server

The same functions are tools of the MCP server (`/mcp`, same key, same permissions and limits):
`mailfit_create_template`, `mailfit_send_template` and `mailfit_track_event`. Without an idempotency key, an MCP
send gets one drawn from its content: the same call made again within 10 minutes does not send twice. Settings >
API and MCP shows how to connect an assistant.

## Full reference

`GET /v1/openapi.json` lists every operation, its fields, permission and errors.
