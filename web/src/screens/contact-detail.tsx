import { NO_CAPTURE } from "../lib/analytics";
import * as React from "react";
import { ArrowLeft, BellRing, Clock, Mail, Sparkles, UserRound } from "lucide-react";
import { Badge, Button, EmptyState, ErrorState, PageHeader, Skeleton, Tip } from "../components/ui";
import { versionsApi, type ContactDetail } from "../lib/versions-api";
import { Link, PATHS, useLocation } from "../lib/router";
import { attrName, fmt, formatDate, t } from "../i18n";
import { EmailTimeline, valueText } from "./journey-panel";
// A single detail page, with the graph traits and their origin.
import { graphApi, type ContactCard } from "../lib/graph-api";
import { RESET_FIX, TraitList } from "../components/graph/contact-card";
import { ProviderMark } from "../components/provider-mark";
import { ContactEnrich } from "../components/enrich-panel";
import { useSession } from "../lib/session";
import { ContactAutomationPanel } from "./workflow-contact";

// A contact's detail page, the only one in the product: what the graph knows about them (traits and origin),
// their data, their time zone and time slot, every email received and why this version.

const C = t.versions.contact;

export function ContactDetailScreen() {
  const { query } = useLocation();
  const { account } = useSession();
  const email = query.get("email") ?? "";
  const [data, setData] = React.useState<ContactDetail | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const load = React.useCallback(() => {
    setError(null);
    versionsApi.contact(email).then(setData, (e) => setError((e as Error).message));
  }, [email]);
  React.useEffect(load, [load]);
  // Without a computed graph (no source, contact outside the graph), the page stays the sends one.
  const [card, setCard] = React.useState<ContactCard | null>(null);
  React.useEffect(() => {
    setCard(null);
    graphApi.contact({ email }).then(setCard, () => setCard(null));
  }, [email]);
  const fix = async (trait: string, value: string) => {
    await graphApi.setOverride(email, trait, value === RESET_FIX ? null : value);
    setCard(await graphApi.contact({ email }));
  };
  const back = (
    <Button variant="ghost" size="sm" className="justify-self-start" asChild>
      <Link to={PATHS.contacts}>
        <ArrowLeft />
        {C.back}
      </Link>
    </Button>
  );
  if (error)
    return (
      <div className="px-8 py-8">
        <ErrorState message={error} onRetry={load} retryLabel={t.common.retry} />
      </div>
    );
  if (!data)
    return (
      <div className="px-8 py-8">
        <Skeleton className="h-64" />
      </div>
    );
  const days = data.timing?.bestDays ? (data.timing.bestDays[0] === 6 ? C.days.weekend : C.days.week) : null;
  return (
    <div className={`grid gap-6 px-4 py-8 sm:px-8 ${NO_CAPTURE}`} data-testid="contact-detail">
      <PageHeader title={data.email} description={C.title} back={back} />
      <div className="grid gap-6 xl:grid-cols-[380px_minmax(0,1fr)]">
        <div className="grid content-start gap-4">
          {(data.subscriptions.unsubscribedAll || data.subscriptions.categories.length > 0) && (
            <section className="grid gap-2 rounded-xl border bg-background p-5" data-testid="contact-subscriptions">
              <h2 className="flex items-center gap-2 text-base font-semibold">
                <BellRing className="size-4 text-muted-foreground" />
                {C.subscriptions}
              </h2>
              {data.subscriptions.unsubscribedAll && (
                <div className="grid gap-1">
                  <Badge variant="destructive" className="justify-self-start">
                    {C.allOff}
                  </Badge>
                  <p className="text-xs text-muted-foreground">{C.allOffHint}</p>
                </div>
              )}
              {data.subscriptions.categories.length > 0 && (
                <ul className="grid gap-1.5 text-sm">
                  {data.subscriptions.categories.map((c) => (
                    <li key={c.id} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate">{c.name}</span>
                      {c.subscribed ? (
                        <Badge variant={data.subscriptions.unsubscribedAll ? "outline" : "success"}>{C.receives}</Badge>
                      ) : (
                        <Tip content={c.unsubscribedAt ? fmt(C.unsubscribedOn, { date: formatDate(c.unsubscribedAt) }) : C.unsubscribed}>
                          <span tabIndex={0} className="inline-flex rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            <Badge variant="warning">{C.unsubscribed}</Badge>
                          </span>
                        </Tip>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {card && (
            <section className="grid gap-2 rounded-xl border bg-background p-5" data-testid="contact-traits">
              <h2 className="flex items-center gap-2 text-base font-semibold">
                <Sparkles className="size-4 text-muted-foreground" />
                {t.graph.card.traits}
              </h2>
              {/* The known traits; the others are only named. */}
              <TraitList card={{ ...card, traits: card.traits.filter((tr) => tr.valueIndex !== null || tr.editable) }} onFix={(k, v) => void fix(k, v)} />
              {card.traits.some((tr) => tr.valueIndex === null && !tr.editable) && (
                <p className="text-xs text-muted-foreground">
                  {t.graph.card.unknown}
                  {t.common.colon}
                  {card.traits
                    .filter((tr) => tr.valueIndex === null && !tr.editable)
                    .map((tr) => tr.name)
                    .join(", ")}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted-foreground" data-testid="contact-sources">
                <span>
                  {t.graph.card.sources}
                  {t.common.colon}
                </span>
                {(card.sourceProviders ?? card.sources.map((label) => ({ label, provider: null }))).map((s) => (
                  <span key={s.label} className="inline-flex items-center gap-1.5 text-foreground">
                    {s.provider && <ProviderMark id={s.provider} size={14} className="size-6 rounded-md" />}
                    {s.label}
                  </span>
                ))}
              </div>
            </section>
          )}
          <section className="grid gap-2 rounded-xl border bg-background p-5">
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <UserRound className="size-4 text-muted-foreground" />
              {C.data}
            </h2>
            <ContactEnrich
              email={email}
              onDone={() => {
                load();
                void graphApi.contact({ email }).then(setCard, () => undefined);
              }}
            />
            <dl className="grid gap-1.5 text-sm">
              {data.attributes.map((a) => (
                <div key={a.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] gap-2">
                  <dt className="text-muted-foreground">{attrName(a.name)}</dt>
                  <dd className="break-words">{valueText(a.value, a.name)}</dd>
                </div>
              ))}
            </dl>
          </section>
          <section className="grid gap-2 rounded-xl border bg-background p-5">
            <h2 className="flex items-center gap-2 text-base font-semibold">
              <Clock className="size-4 text-muted-foreground" />
              {C.timing}
            </h2>
            {data.timing ? (
              <div className="grid gap-1 text-sm">
                <span>{fmt(C.timezone, { tz: data.timing.timezone, source: t.versions.why.tzSource[data.timing.tzSource] ?? data.timing.tzSource })}</span>
                {data.timing.bestHour !== null ? (
                  <span>
                    {fmt(C.bestHour, { hour: data.timing.bestHour })}
                    {days && `, ${days}`}
                  </span>
                ) : (
                  <span className="text-muted-foreground">{C.noActivity}</span>
                )}
              </div>
            ) : (
              <span className="text-sm text-muted-foreground">{C.noActivity}</span>
            )}
          </section>
          {/* Gated "automation" feature: panel absent without it. */}
          {account?.features?.includes("automation") && <ContactAutomationPanel email={email} />}
        </div>
        <section className="grid content-start gap-3">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <Mail className="size-4 text-muted-foreground" />
            {C.emails}
          </h2>
          {data.emails.length === 0 ? (
            <EmptyState icon={<Mail />} title={C.noEmails} />
          ) : (
            data.emails.map((e) => (
              <div key={e.newsletterId} className="rounded-xl border bg-background p-5">
                <EmailTimeline tl={e} showName />
              </div>
            ))
          )}
        </section>
      </div>
    </div>
  );
}
