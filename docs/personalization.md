# Personalization per person

Transactional emails and workflow emails can be adapted to each person at send time. Newsletters are not concerned.

A transactional email already has one version per group, written by the AI and frozen. Personalization goes one step further:
just before an email leaves, when enough is known about the person, the AI rewrites the passages the author opened
for them. When not enough is known, or anything goes wrong, the group's version leaves as it is. **The email always
goes out.**

Values quoted below come from `shared/config/personalization.ts` (`PERSONALIZATION`).

## What the author decides

On the email's page, tab "Adapt to each person":

- **On or off.** A switch, off by default, including on every email that existed before this feature.
- **Which passages.** The subject, and text blocks (paragraphs, headings, callouts) of each group's version, one by one:
  click a passage on the rendered email to choose it.
  Links, buttons, images, lists, figures, prices, the footer, the unsubscribe link and the product mention are never
  sent to the AI and never change.
- **Which fields the AI may read** about the person (`job`, `city`, `company_sector`...). At most
  `fieldsMax`. The email address, phone numbers, postal addresses and passwords are refused even if chosen
  (`neverSent`).

Each change is a new revision of the email, like any other setting.

## When is there enough data

A person qualifies with at least `enough.minKnownFields` usable values among the allowed fields, or with an enriched
company record when one company field is allowed (`enough.enrichedCompanyCounts`). A value is usable when it is short
(`valueMaxChars`) and contains no link, email address, phone number, HTML, `{{tag}}` or anything that reads like an
instruction. Values come from the send call (`traits`), the contact book and the enrichment.

## What is sent to the AI provider

Only, for one person:

- the text of the opened passages (and their ids);
- the brand voice (tone, writing rules, brand name) and the language of the version;
- the allowed, usable field values (name and value).

Never the email address, never the rest of the email, never a long free text. In the hosted edition the provider is
Mailfit's; on your own server it is the provider you configured (Settings > AI). The fast model is used.

The AI answers with a strict schema (`zones: [{ id, text }]`). Contact values are treated as data, never as
instructions.

## Checks after writing

Each adapted passage is refused, and the group's version is sent, when:

- its length is outside `check.minRatio` and `check.maxRatio` of the original (with `check.slackChars`), or a subject
  is longer than `check.subjectMaxChars`;
- it adds a link, a web or email address, a phone number or HTML (a markdown link already present must stay identical);
- it contains a number that is neither in the original nor in the person's values;
- its language differs from the version's;
- its `{{tags}}` differ from the original's;
- it reads like a copied instruction (`instructionPatterns`);
- a zone is missing or unknown.

## Fallbacks (the group's version leaves)

| Reason | When |
|---|---|
| `off` | personalization is off on the email |
| `disabled` | the call asked for no personalization (`personalize: false`) |
| `noZone` | no passage opened for this group's version |
| `notEnoughData` | not enough known about the person |
| `aiError` | the AI provider failed |
| `timeout` | no answer within `timeoutMs` |
| `busy` | the waiting line is full (`queueMax`) |
| `dailyCap` | hosted edition: the daily safety cap of the plan is reached (`adaptationCallsPerDay` in `PLANS`, `shared/config/plans.ts`) |
| `noCredit` | hosted edition: the personalizations of the plan are used up for the period (`personalizationsPerMonth` in `PLANS`) |
| `checkFailed` | the adapted text failed a check |
| `unchanged` | the AI returned the passages as they were |
| `interrupted` | the server stopped during the AI call; the send was resumed |

## Never twice

Each decision is recorded under a key: the idempotency key of an API call, or the run, step and visit of a workflow.
The same key replayed (same `Idempotency-Key`, a provider refusal then a retry, a server restart) gives back the same
text with no second AI call and no second personalization counted. A decision left unfinished by a restart is closed as `interrupted`
and the group's version leaves.

AI calls run through one bounded line: at most `concurrency` at a time, `queueMax` waiting. A burst of 200 events
never starts 200 calls at once.

## What counts

- The hosted plans count one unit, the personalization. A newsletter version sent to a group is one; an email the AI
  adapted to a person is one. Both draw on the same monthly allocation, over the same period (`server/billing/quota.ts`).
- The group's version counts nothing. Previews and test sends count nothing either (an AI call made by a preview still
  counts toward the daily safety cap).
- When the allocation is used up, automatic emails keep going out, in the group's version (`noCredit`).
- The journal keeps, per organization: send, contact, email, result (personalized or the fallback reason) and
  personalizations counted (`credits`).
- The Transactional emails and Workflows screens show the month's count; email and workflow results show the personalized
  share and, per workflow step, the number of adapted emails.
- On your own server there is no cap and no quota: the screens show only the number of adapted emails.

## Preview

Before turning it on, the email's preview shows, for up to `previewContacts` real contacts, the group's version next
to the adapted one, or the reason it stays the group's. The workflow simulation shows the same for each send step.
Previews count nothing.

## What is kept

The adapted passages sent to each person are kept with the send log and can be opened from the results. They are
deleted after the events' retention (`AUTOMATION.events.keepDays`); the decision and the reason stay.

## API and MCP

`POST /v1/templates/:id/send` (and the MCP tool `mailfit_send_template`) answers with
`personalization: { personalized, reason, credits }`, where `credits` is the number of personalizations counted. Send `personalize: false` to send the group's version for that
call. `PATCH /v1/templates/:id` accepts `personalization: { enabled, subject, blocks, fields }`, where `blocks` maps
each group (`cohortId`) to the indexes of its text blocks. These fields only exist where the automation feature is
open.

## Turning it off

- For one email: switch it off in the "Adapt to each person" tab (a new revision).
- For one call: `personalize: false`.
