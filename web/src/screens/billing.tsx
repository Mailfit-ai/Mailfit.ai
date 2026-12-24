import { capture } from "../lib/analytics";
import * as React from "react";
import { AlertTriangle, CreditCard, ExternalLink, FileText, Receipt, TrendingUp } from "lucide-react";
import { toast } from "sonner";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Progress,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../components/ui";
import { api, type BillingOverview, type BillingSummary } from "../lib/api";
import { useLocation, navigate, PATHS } from "../lib/router";
import { useData, useSession } from "../lib/session";
import { eur, fmt, badgeLabel, formatDate, num, t } from "../i18n";
import { nextPlanOf, PLANS, UI_TIMING } from "../../../shared/config";

// "Offre et facturation" (plan and billing) screen (owners and admins).
// Amounts and volumes come from PLANS; the plan only changes on the Stripe webhook.

const B = t.billing;
const planOf = (id: string | null | undefined) => PLANS.find((p) => p.id === id) ?? null;

// Opens the Stripe page (Checkout or portal): we leave the application.
function useGo() {
  const [busy, setBusy] = React.useState<string | null>(null);
  const go = async (key: string, fn: () => Promise<{ url: string }>) => {
    setBusy(key);
    try {
      const { url } = await fn();
      window.location.assign(url);
    } catch (e) {
      toast.error((e as Error).message);
      setBusy(null);
    }
  };
  return { busy, go };
}

export function BillingTab() {
  const { refresh } = useSession();
  const { query } = useLocation();
  const back = query.get("paiement");
  React.useEffect(() => capture("pricing_viewed"), []);
  const data = useData(() => api.billing());
  const { busy, go } = useGo();
  const before = React.useRef<string | null>(null);

  // Back from Stripe: the plan follows the webhook, we poll for a few seconds.
  React.useEffect(() => {
    if (!back || back === "annule") return;
    let n = 0;
    const timer = window.setInterval(async () => {
      n += 1;
      const o = await api.billing().catch(() => null);
      if (!o) return;
      if (before.current === null)
        before.current = `${o.quota.plan}|${o.subscription?.planId}|${o.subscription?.cancelAtPeriodEnd}|${o.subscription?.pendingPlanId}`;
      const now = `${o.quota.plan}|${o.subscription?.planId}|${o.subscription?.cancelAtPeriodEnd}|${o.subscription?.pendingPlanId}`;
      if (now !== before.current || n > UI_TIMING.billingReturnMaxPolls) {
        window.clearInterval(timer);
        await data.reload();
        await refresh();
      }
    }, UI_TIMING.billingReturnPollMs);
    return () => window.clearInterval(timer);
  }, [back]);

  if (data.error) return <ErrorState message={data.error} onRetry={() => void data.reload()} retryLabel={t.common.retry} />;
  if (!data.data) return <Skeleton className="h-96" />;
  const o = data.data;
  return (
    <div className="grid gap-6" data-testid="billing">
      {back && (
        <Alert variant={back === "annule" ? "default" : "success"} data-testid="billing-return">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            {back === "annule" ? B.returnCancel : back === "ok" ? B.returnOk : B.returnChange}
            <Button variant="ghost" size="sm" onClick={() => navigate(PATHS.settings("billing"), { replace: true })}>
              {t.common.close}
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {!o.enabled && (
        <Alert data-testid="billing-closed">
          <CreditCard />
          <AlertDescription>{o.demo ? t.demo.billing : B.closed}</AlertDescription>
        </Alert>
      )}
      <PastDueAlert summary={o} canPay onPay={() => void go("payment", () => api.billingPortal("payment"))} busy={busy === "payment"} />
      <CurrentPlan o={o} busy={busy} go={go} />
      <Suggestion o={o} busy={busy} go={go} />
      <PlansTable o={o} busy={busy} go={go} />
      <Invoices o={o} />
    </div>
  );
}

function PastDueAlert({ summary, canPay, onPay, busy }: { summary: BillingSummary; canPay: boolean; onPay: () => void; busy?: boolean }) {
  if (!summary.pastDue) return null;
  const text = summary.pastDue.expired ? B.pastDueExpired : canPay ? fmt(B.pastDue, { date: formatDate(summary.pastDue.graceUntil, false) }) : B.pastDueMember;
  return (
    <Alert variant="destructive" data-testid="billing-past-due">
      <AlertTriangle />
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-pretty">{text}</span>
        {canPay && summary.enabled && (
          <Button variant="outline" size="sm" loading={busy} onClick={onPay}>
            {B.updatePayment}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

type GoProps = { o: BillingOverview; busy: string | null; go: (key: string, fn: () => Promise<{ url: string }>) => Promise<void> };

function CurrentPlan({ o, busy, go }: GoProps) {
  const plan = planOf(o.quota.plan);
  const sub = o.subscription;
  const pending = planOf(sub?.pendingPlanId);
  const freeLabel = badgeLabel();
  return (
    <Card data-testid="billing-current">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1.5">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            {B.current}
            {plan?.free && <Badge variant="secondary">{B.free}</Badge>}
            {sub && <Badge variant={sub.status === "past_due" ? "destructive" : "success"}>{B.status[sub.status] ?? sub.status}</Badge>}
            {o.mode === "test" && <Badge variant="warning">{B.testMode}</Badge>}
          </CardTitle>
          <CardDescription>
            {fmt(B.planName, { n: num(o.quota.limit) })}
            {plan && !plan.free && ` · ${fmt(B.price, { price: eur(plan.priceMonthlyEurHT) })}`}
            {plan?.free && ` · ${fmt(B.freeHint, { label: freeLabel })}`}
          </CardDescription>
        </div>
        {sub && o.enabled && (
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              loading={busy === "manage"}
              onClick={() => void go("manage", () => api.billingPortal("manage"))}
              data-testid="billing-manage"
            >
              <ExternalLink />
              {B.manage}
            </Button>
            {!sub.cancelAtPeriodEnd && (
              <Button
                variant="ghost"
                size="sm"
                loading={busy === "cancel"}
                onClick={() => void go("cancel", () => api.billingPortal("cancel"))}
                data-testid="billing-cancel"
              >
                {B.cancel}
              </Button>
            )}
          </div>
        )}
      </CardHeader>
      <CardContent className="grid gap-3">
        <div className="flex items-center gap-3">
          <Progress value={(o.quota.used / o.quota.limit) * 100} />
          <span className="shrink-0 text-sm tabular-nums" data-testid="billing-usage">
            {fmt(B.usage, { used: num(o.quota.used), limit: num(o.quota.limit) })}
          </span>
        </div>
        <p className="text-sm text-muted-foreground" data-testid="billing-renewal">
          {sub?.cancelAtPeriodEnd && sub.periodEnd
            ? fmt(B.endsOn, { date: formatDate(sub.cancelAt ?? sub.periodEnd, false) })
            : pending && sub?.pendingAt
              ? fmt(B.changesOn, { n: num(pending.personalizationsPerMonth), date: formatDate(sub.pendingAt, false) })
              : o.quota.periodKind === "billing" && o.quota.periodEnd
                ? fmt(B.renewsOn, { date: formatDate(o.quota.periodEnd, false) })
                : o.quota.periodEnd && fmt(B.resetsOn, { date: formatDate(o.quota.periodEnd, false) })}
        </p>
        <p className="text-xs text-muted-foreground">{B.unitHint}</p>
      </CardContent>
    </Card>
  );
}

function Suggestion({ o, busy, go }: GoProps) {
  const s = o.suggestion;
  const next = s ? planOf(s.planId) : null;
  if (!s || !next) return null;
  return (
    <Alert variant="warning" data-testid="billing-suggestion">
      <TrendingUp />
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-pretty">{s.over ? B.over : fmt(B.near, { used: num(o.quota.used), limit: num(o.quota.limit) })}</span>
        {o.enabled && (
          <Button size="sm" loading={busy === `plan-${next.id}`} onClick={() => void go(`plan-${next.id}`, () => api.billingCheckout(next.id))}>
            {fmt(B.upgradeTo, { n: num(next.personalizationsPerMonth), price: eur(next.priceMonthlyEurHT) })}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

function PlansTable({ o, busy, go }: GoProps) {
  const current = o.quota.plan;
  return (
    <section className="grid gap-3">
      <h2 className="text-base font-semibold">{B.plansTitle}</h2>
      <div className="overflow-x-auto rounded-xl border">
        <Table data-testid="billing-plans">
          <THead>
            <TR>
              <TH>{B.plansVolume}</TH>
              <TH className="text-right">{B.plansPrice}</TH>
              <TH className="w-40" />
            </TR>
          </THead>
          <TBody>
            {PLANS.map((p) => {
              const isCurrent = p.id === current;
              return (
                <TR key={p.id} aria-current={isCurrent || undefined} className={isCurrent ? "bg-primary/5 font-medium" : undefined}>
                  <TD>
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="tabular-nums">{num(p.personalizationsPerMonth)}</span>
                      {p.free && <Badge variant="secondary">{B.free}</Badge>}
                      {isCurrent && <Badge>{B.current}</Badge>}
                    </span>
                  </TD>
                  <TD className="text-right tabular-nums">{p.free ? eur(0) : fmt(B.priceShort, { price: eur(p.priceMonthlyEurHT) })}</TD>
                  <TD className="text-right">
                    {!p.free && !isCurrent && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!o.enabled}
                        loading={busy === `plan-${p.id}`}
                        onClick={() => void go(`plan-${p.id}`, () => api.billingCheckout(p.id))}
                        data-testid={`billing-choose-${p.id}`}
                      >
                        {B.choose}
                      </Button>
                    )}
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </div>
      <p className="text-xs text-muted-foreground">{B.automation}</p>
      <p className="text-xs text-muted-foreground">{B.contacts}</p>
      <p className="text-xs text-muted-foreground">{B.rules}</p>
    </section>
  );
}

function Invoices({ o }: { o: BillingOverview }) {
  return (
    <section className="grid gap-3">
      <h2 className="text-base font-semibold">{B.invoices}</h2>
      {o.invoices.length === 0 ? (
        <EmptyState icon={<Receipt />} title={B.invoicesEmpty} description={B.invoicesEmptyHint} />
      ) : (
        <div className="overflow-hidden rounded-xl border">
          <Table data-testid="billing-invoices">
            <THead>
              <TR>
                <TH>{B.colDate}</TH>
                <TH>{B.colNumber}</TH>
                <TH className="text-right">{B.colAmount}</TH>
                <TH>{B.colStatus}</TH>
                <TH className="w-32" />
              </TR>
            </THead>
            <TBody>
              {o.invoices.map((i) => (
                <TR key={i.id}>
                  <TD className="whitespace-nowrap text-sm">{formatDate(i.created, false)}</TD>
                  <TD className="font-mono text-xs">{i.number ?? ""}</TD>
                  <TD className="text-right tabular-nums">{eur(i.total / 100)}</TD>
                  <TD>
                    <Badge variant={i.status === "paid" ? "success" : i.status === "open" ? "warning" : "secondary"}>
                      {B.invoiceStatus[i.status ?? ""] ?? i.status}
                    </Badge>
                  </TD>
                  <TD className="text-right">
                    <span className="flex justify-end gap-1">
                      {i.hostedUrl && (
                        <Button asChild variant="ghost" size="sm">
                          <a href={i.hostedUrl} target="_blank" rel="noreferrer noopener">
                            <ExternalLink />
                            {B.invoiceView}
                          </a>
                        </Button>
                      )}
                      {i.pdfUrl && (
                        <Button asChild variant="ghost" size="sm">
                          <a href={i.pdfUrl} target="_blank" rel="noreferrer noopener">
                            <FileText />
                            {B.invoicePdf}
                          </a>
                        </Button>
                      )}
                    </span>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
    </section>
  );
}

// Banner at the top of the application: failed payment (everyone), quota close to the limit (whoever can pay).
export function BillingBanner() {
  const { account } = useSession();
  const { path } = useLocation();
  const b = account?.billing;
  const canPay = !!account?.permissions?.manageBilling;
  if (!b || path.startsWith(PATHS.settings("billing"))) return null;
  if (b.pastDue)
    return (
      <div className="border-b border-destructive/30 bg-destructive-soft px-4 py-2.5 sm:px-8 text-sm text-destructive" data-testid="billing-banner">
        <span className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
          <span className="flex items-center gap-2 text-pretty">
            <AlertTriangle className="size-4 shrink-0" />
            {b.pastDue.expired ? B.pastDueExpired : canPay ? fmt(B.pastDue, { date: formatDate(b.pastDue.graceUntil, false) }) : B.pastDueMember}
          </span>
          {canPay && (
            <Button variant="outline" size="sm" onClick={() => navigate(PATHS.settings("billing"))}>
              {B.bannerAction}
            </Button>
          )}
        </span>
      </div>
    );
  const next = b.suggestion ? nextPlanOf(PLANS, account?.quota?.plan) : null;
  if (b.suggestion && canPay && next && account?.quota)
    return (
      <div className="border-b border-warning/30 bg-warning-soft px-4 py-2.5 sm:px-8 text-sm text-warning" data-testid="billing-banner">
        <span className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
          <span className="flex items-center gap-2 text-pretty">
            <TrendingUp className="size-4 shrink-0" />
            {b.suggestion.over ? B.over : fmt(B.near, { used: account.quota.used, limit: account.quota.limit })}
          </span>
          <Button variant="outline" size="sm" onClick={() => navigate(PATHS.settings("billing"))}>
            {B.bannerSee}
          </Button>
        </span>
      </div>
    );
  return null;
}
