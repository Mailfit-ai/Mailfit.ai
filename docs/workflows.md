# Workflows

**Works with Amazon SES or Resend.** A workflow sends [transactional emails](api-emails.md) on its own when a person
does something: a sign-up, a payment that fails, a trial that ends. Each email has one version per
group of readers, chosen for the person when it goes out.

Until Amazon SES or Resend is connected, the Workflows screen shows a banner with a button to connect one, and no
workflow can be turned on.

## What starts a workflow

An event, chosen in the workflow. Events come from:

| Source | Events |
|---|---|
| Your product | `POST /v1/events` (API) or the `mailfit_track_event` tool (MCP): any name, for example `user.signed_up`. See [docs/api-emails.md](api-emails.md#events) |
| Stripe (data source) | `stripe.customer_created`, `stripe.subscription_started`, `stripe.subscription_canceled`, `stripe.subscription_changed`, `stripe.payment_failed`, `stripe.trial_ending`, read every 5 minutes |
| PostHog (data source) | the event names seen over the last 30 days, read every 5 minutes |
| Mailfit | `mailfit.contact_created`, `mailfit.email_opened`, `mailfit.link_clicked`, `mailfit.unsubscribed` |

The Events tab lists the latest events received and the names seen. Events are kept 90 days. A trigger can add
conditions on the event's properties (`event.plan`) and on the person.

An event older than the workflow's tolerance (two hours by default, a day at most) starts nothing: after an outage,
nobody gets a welcome email three days late.

## Steps

| Step | Does |
|---|---|
| Send | sends a transactional email, with values for its variables |
| Wait | a duration (minutes, hours, days, up to a year); or until a date read on the person, with an offset; or until an event, with a second exit when it does not come in time |
| Condition | up to 8 branches, each with its conditions on the person or the event, and a default branch |
| Update | writes a value on the person's record |
| Exit | the journey ends |

## Settings

- **Entry**: once per person, again after a number of days (30 by default), or every time.
- **Goal**: an event that ends the journey wherever the person is (the purchase, for a reminder sequence).
- **Sending window** for marketing emails: hours and days, in the person's time zone when it is known.
- **Entries per hour**: 200 by default.
- **People who enter agreed to receive your marketing emails**: off by default. Marketing emails reach
  subscribed people only; the others skip the step.

Across all workflows, a person gets at most 2 automatic marketing emails a day and 5 a week. Transactional emails
are not counted. On resume after a pause or an outage, a send late by more than 6 hours is skipped.

## Before turning on

Turning a workflow on checks that a direct sending tool is connected, that an event starts it, that it has a first
step, that each send has a valid email, that each exit leads somewhere, that no loop runs without a wait, and that
a simulation of this revision succeeded. The simulation runs the journey of a person you describe (address,
fields): versions are chosen as for a real send, nothing is sent.

Each change makes a new revision; the history keeps them. The workflow's log shows each journey, step by step.

## Safety

The limits of transactional emails apply to workflows too ([docs/api-emails.md](api-emails.md#limits)). When bounces or
complaints run high, every automatic send of the workspace pauses, workflows included, until an owner resumes them.
