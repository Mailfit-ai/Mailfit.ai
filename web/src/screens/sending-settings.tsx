import * as React from "react";
import { ProviderMark } from "../components/provider-mark";
import { Check, CircleAlert, History, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import {
  Combobox,
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  Textarea,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
import { api, type ContactStatus, type SendingSettings } from "../lib/api";
import { useData, useSession } from "../lib/session";
import { cn } from "../lib/utils";
import { badgeLabel, fmt, formatDate, num, provider, reasonText, sentWithLabel, t } from "../i18n";
import { CONTACT_STATUSES, LIMITS, PRODUCT } from "../../../shared/config";
import { Link, PATHS } from "../lib/router";
import { useEditionAllows } from "../lib/edition";
import { PublicAddressCard } from "./instance-settings";
import { CopyIconButton } from "../components/copy";

const S = t.settings.sending;

// Settings > Sending: default sender, domain verification, time zone, subscribers (direct send),
// product mention, contact book and provider notifications.
export function SendingTab() {
  const { account } = useSession();
  const data = useData(() => api.sending());
  const canManage = !!account?.permissions?.manageIntegrations;
  if (data.error) return <ErrorState message={data.error} onRetry={() => void data.reload()} retryLabel={t.common.retry} />;
  if (!data.data) return <Skeleton className="h-64" />;
  const s = data.data;
  const reload = async () => void (await data.reload());
  return (
    <div className="grid gap-6" data-testid="sending-tab">
      <PublicAddressCard />
      <SenderCard s={s} canManage={canManage} onSaved={reload} />
      <TimezoneCard s={s} canManage={canManage} onSaved={reload} />
      <BadgeCard s={s} canManage={canManage} onSaved={reload} />
      {s.direct && <SubscribersCard s={s} canManage={canManage} onSaved={reload} />}
      {s.direct && <AddressBookCard />}
      {s.webhook && <WebhookCard s={s} canManage={canManage} onSaved={reload} />}
    </div>
  );
}

function Status({ ok, children }: { ok: boolean | null; children: React.ReactNode }) {
  return (
    <span className={cn("flex items-center gap-1.5 text-sm", ok === false && "text-destructive", ok === null && "text-muted-foreground")}>
      {ok ? <Check className="size-4 text-success" /> : ok === false ? <X className="size-4" /> : <CircleAlert className="size-4" />}
      {children}
    </span>
  );
}

function SenderCard({ s, canManage, onSaved }: { s: SendingSettings; canManage: boolean; onSaved: () => Promise<void> }) {
  const { refresh } = useSession();
  const [form, setForm] = React.useState(s.sender);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => setForm(s.sender), [s.sender]);
  const name = s.platform ? provider(s.platform.provider).name : "";
  const r = s.report;
  const sameAsFrom = s.platform?.delivery.replyTo === "sameAsFrom";
  const identities = r?.identities ?? null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{S.senderTitle}</CardTitle>
        <CardDescription>{S.senderHint}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        {!s.platform && (
          <Alert variant="warning">
            <AlertDescription>{S.noPlatform}</AlertDescription>
          </Alert>
        )}
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              await api.updateSending({ sender: { ...form, replyTo: sameAsFrom ? "" : form.replyTo } });
              await Promise.all([onSaved(), refresh()]);
              toast.success(t.common.saved);
            } catch (err) {
              toast.error((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="grid gap-4 md:grid-cols-3">
            <Field label={t.editor.fromName} htmlFor="ss-name">
              <Input id="ss-name" disabled={!canManage} value={form.fromName} onChange={(e) => setForm({ ...form, fromName: e.target.value })} />
            </Field>
            <Field label={t.editor.fromEmail} htmlFor="ss-email">
              <Combobox
                id="ss-email"
                type="email"
                disabled={!canManage}
                value={form.fromEmail}
                onChange={(v) => setForm({ ...form, fromEmail: v })}
                options={(identities ?? []).filter((i) => i.verified && i.kind === "email").map((i) => ({ value: i.value }))}
              />
            </Field>
            {sameAsFrom ? (
              <p className="self-end pb-2 text-xs text-muted-foreground">{fmt(S.replyToSame, { name })}</p>
            ) : (
              <Field label={t.editor.replyTo} htmlFor="ss-reply">
                <Input id="ss-reply" type="email" disabled={!canManage} value={form.replyTo} onChange={(e) => setForm({ ...form, replyTo: e.target.value })} />
              </Field>
            )}
          </div>
          {canManage && (
            <Button type="submit" className="w-fit" loading={busy} data-testid="save-sending-sender">
              {t.common.save}
            </Button>
          )}
        </form>
        {r?.consumer && (
          <Alert variant="destructive">
            <CircleAlert />
            <AlertDescription>{S.consumer}</AlertDescription>
          </Alert>
        )}
        {s.platform && r && !r.consumer && (
          <div className="grid gap-4 rounded-lg border p-4 md:grid-cols-2">
            <div className="grid content-start gap-2">
              <span className="text-sm font-medium">{fmt(S.identities, { name })}</span>
              {identities === null ? (
                <span className="text-sm text-muted-foreground">{fmt(S.identitiesUnknown, { name })}</span>
              ) : identities.length === 0 ? (
                <span className="text-sm text-muted-foreground">{fmt(S.identitiesNone, { name })}</span>
              ) : (
                <ul className="grid gap-1">
                  {identities.map((i) => (
                    <li key={i.value} className="flex items-center gap-2 text-sm">
                      <span className="truncate">{i.value}</span>
                      <Badge variant={i.verified ? "success" : "warning"}>{i.verified ? S.verified : S.pending}</Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {r.auth && (
              <div className="grid content-start gap-2" data-testid="domain-auth">
                <span className="text-sm font-medium">{fmt(S.auth, { domain: r.auth.domain })}</span>
                <Status ok={r.auth.spf === "ok"}>{fmt(S.spf[r.auth.spf], { name })}</Status>
                <Status ok={r.auth.dkim === "ok" ? true : r.auth.dkim === "missing" ? false : null}>{S.dkim[r.auth.dkim]}</Status>
                <Status ok={r.auth.dmarc === "ok"}>{fmt(S.dmarc[r.auth.dmarc], { policy: r.auth.dmarcPolicy ?? "" })}</Status>
                <span className="text-xs text-muted-foreground">{S.authHint}</span>
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function TimezoneCard({ s, canManage, onSaved }: { s: SendingSettings; canManage: boolean; onSaved: () => Promise<void> }) {
  const zones = React.useMemo(() => {
    const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [s.timezone];
    return all.includes(s.timezone) ? all : [s.timezone, ...all];
  }, [s.timezone]);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{S.timezone}</CardTitle>
        <CardDescription>{S.timezoneHint}</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="max-w-sm">
          <Select
            value={s.timezone}
            disabled={!canManage}
            onValueChange={async (tz) => {
              try {
                await api.updateSending({ timezone: tz });
                await onSaved();
                toast.success(t.common.saved);
              } catch (e) {
                toast.error((e as Error).message);
              }
            }}
            options={zones.map((z) => ({ value: z, label: z.replace(/_/g, " ") }))}
          />
        </div>
      </CardContent>
    </Card>
  );
}

// Product mention (emails and unsubscribe page). Free plan: checked and locked (the server also refuses
// to turn it off); paid plans: up to the workspace.
function BadgeCard({ s, canManage, onSaved }: { s: SendingSettings; canManage: boolean; onSaved: () => Promise<void> }) {
  const [busy, setBusy] = React.useState(false);
  const allows = useEditionAllows();
  const b = s.badge;
  return (
    <Card data-testid="badge-card">
      <CardHeader>
        <CardTitle className="text-base">{fmt(S.badgeTitle, { product: PRODUCT.name })}</CardTitle>
        <CardDescription>{fmt(S.badgeHint, { label: badgeLabel(), sent: sentWithLabel() })}</CardDescription>
      </CardHeader>
      {/* Local edition: always shown, no setting. */}
      {allows("removableBadge") && (
        <CardContent className="grid gap-3">
          <label className="flex items-center gap-3 text-sm">
            <Switch
              checked={b.shown}
              disabled={b.locked || !canManage || busy}
              aria-label={S.badgeSwitch}
              data-testid="badge-toggle"
              onCheckedChange={async (on) => {
                setBusy(true);
                try {
                  await api.updateSending({ badge: on });
                  await onSaved();
                  toast.success(t.common.saved);
                } catch (e) {
                  toast.error((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            />
            <span className="font-medium">{S.badgeSwitch}</span>
          </label>
          {b.locked && (
            <p className="text-xs text-muted-foreground" data-testid="badge-locked">
              {S.badgeLockedHint}{" "}
              <Link to={PATHS.settings("billing")} className="underline">
                {S.badgePlans}
              </Link>
            </p>
          )}
        </CardContent>
      )}
    </Card>
  );
}

function SubscribersCard({ s, canManage, onSaved }: { s: SendingSettings; canManage: boolean; onSaved: () => Promise<void> }) {
  const conns = useData(() => api.connections());
  const [connectionId, setConnectionId] = React.useState(s.rule?.connectionId ?? "");
  const [field, setField] = React.useState(s.rule?.field ?? "");
  const [values, setValues] = React.useState((s.rule?.values ?? []).join("\n"));
  const [busy, setBusy] = React.useState(false);
  const options = conns.data ?? [];
  React.useEffect(() => {
    if (!connectionId && options[0]) setConnectionId(options[0].id);
  }, [connectionId, options]);
  return (
    <Card data-testid="subscribers-card">
      <CardHeader>
        <CardTitle className="text-base">{S.subscribersTitle}</CardTitle>
        <CardDescription>{S.subscribersHint}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          {CONTACT_STATUSES.map((k) => (
            <div key={k} className="grid gap-0.5 rounded-lg border px-3 py-2">
              <span className="text-xs text-muted-foreground">{S.counts[k]}</span>
              <span className="text-lg font-semibold tabular-nums">{num(s.counts[k])}</span>
            </div>
          ))}
        </div>
        {!s.rule && (
          <Alert variant="warning">
            <CircleAlert />
            <AlertDescription>{S.ruleMissing}</AlertDescription>
          </Alert>
        )}
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              const list = values
                .split("\n")
                .map((v) => v.trim())
                .filter(Boolean);
              await api.setSubscriberRule({ connectionId, field: field.trim() || null, values: field.trim() ? list : [] });
              await onSaved();
              const after = await api.sending();
              toast.success(fmt(S.ruleSaved, { n: after.counts.subscribed }));
            } catch (err) {
              toast.error((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="grid gap-4 md:grid-cols-3">
            <Field label={S.ruleSource}>
              <Select
                value={connectionId}
                disabled={!canManage}
                onValueChange={setConnectionId}
                options={options.map((c) => ({ value: c.id, label: c.label }))}
              />
            </Field>
            <Field label={S.ruleField} htmlFor="rule-field" hint={field.trim() ? undefined : S.ruleFieldNone}>
              <Input id="rule-field" disabled={!canManage} value={field} placeholder="newsletter_optin" onChange={(e) => setField(e.target.value)} />
            </Field>
            {field.trim() && (
              <Field label={S.ruleValues} htmlFor="rule-values">
                <Textarea
                  id="rule-values"
                  rows={2}
                  disabled={!canManage}
                  value={values}
                  placeholder={"true\noui"}
                  onChange={(e) => setValues(e.target.value)}
                />
              </Field>
            )}
          </div>
          {canManage && (
            <Button type="submit" className="w-fit" loading={busy} disabled={!connectionId} data-testid="save-rule">
              {S.ruleSave}
            </Button>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

function AddressBookCard() {
  const { account } = useSession();
  const [q, setQ] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [offset, setOffset] = React.useState(0);
  const [history, setHistory] = React.useState<string | null>(null);
  const book = useData(() => api.subscribers(q, status, offset), [q, status, offset]);
  const confirm = useConfirm();
  const canManage = !!account?.permissions?.manageIntegrations;
  const variant = (k: ContactStatus) => (k === "subscribed" ? "success" : k === "unsubscribed" ? "warning" : k === "excluded" ? "secondary" : "destructive");
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{S.bookTitle}</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4">
        <div className="flex flex-wrap gap-3">
          <Input className="max-w-xs" placeholder={S.bookSearch} value={q} onChange={(e) => (setOffset(0), setQ(e.target.value))} />
          <div className="w-48">
            <Select
              value={status || "all"}
              onValueChange={(v) => (setOffset(0), setStatus(v === "all" ? "" : v))}
              options={[{ value: "all", label: S.bookAll }, ...CONTACT_STATUSES.map((k) => ({ value: k, label: S.status[k] }))]}
            />
          </div>
        </div>
        {!book.data ? (
          <Skeleton className="h-40" />
        ) : book.data.items.length === 0 ? (
          <EmptyState title={S.bookEmpty} />
        ) : (
          <div className="overflow-x-auto rounded-xl border">
            <Table>
              <THead>
                <TR>
                  <TH>{t.settings.team.email}</TH>
                  <TH>{S.statusColumn}</TH>
                  <TH />
                </TR>
              </THead>
              <TBody>
                {book.data.items.map((c) => (
                  <TR key={c.email}>
                    <TD className="font-medium">{c.email}</TD>
                    <TD>
                      <Badge variant={variant(c.status)}>{S.status[c.status]}</Badge>
                    </TD>
                    <TD className="w-24 text-right">
                      <Button variant="ghost" size="icon" aria-label={S.history} onClick={() => setHistory(c.email)} data-testid="open-history">
                        <History />
                      </Button>
                      {canManage && (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={S.erase}
                          onClick={async () => {
                            const ok = await confirm.ask({
                              title: fmt(S.eraseConfirm, { email: c.email }),
                              confirmLabel: S.erase,
                              destructive: true,
                              action: () => api.eraseContact(c.email),
                            });
                            if (ok === null) return;
                            toast.success(S.erased);
                            await book.reload();
                          }}
                        >
                          <Trash2 />
                        </Button>
                      )}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
        {book.data && (offset > 0 || book.data.items.length === 50) && (
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - LIMITS.addressBookPage))}>
              {t.contacts.previous}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={book.data.items.length < LIMITS.addressBookPage}
              onClick={() => setOffset(offset + LIMITS.addressBookPage)}
            >
              {t.contacts.more}
            </Button>
          </div>
        )}
      </CardContent>
      <HistoryDialog email={history} onClose={() => setHistory(null)} />
      {confirm.element}
    </Card>
  );
}

function HistoryDialog({ email, onClose }: { email: string | null; onClose: () => void }) {
  const events = useData(() => (email ? api.contactHistory(email) : Promise.resolve([])), [email]);
  return (
    <Dialog open={!!email} onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {S.history} · {email}
          </DialogTitle>
        </DialogHeader>
        <ul className="grid gap-2 text-sm">
          {(events.data ?? []).map((e) => (
            <li key={e.id} className="flex items-baseline justify-between gap-3">
              <span>
                <span className="font-medium">{S.status[e.toStatus] ?? e.toStatus}</span>
                <span className="text-muted-foreground"> · {reasonText(e.reason)}</span>
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">{formatDate(e.at)}</span>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

function WebhookCard({ s, canManage, onSaved }: { s: SendingSettings; canManage: boolean; onSaved: () => Promise<void> }) {
  const w = s.webhook!;
  const name = provider(s.platform?.provider ?? "").name;
  const [secret, setSecret] = React.useState("");
  const [topicArn, setTopicArn] = React.useState(w.topicArn);
  const [busy, setBusy] = React.useState(false);
  return (
    <Card data-testid="webhook-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2.5 text-base">
          {s.platform && <ProviderMark id={s.platform.provider} size={16} className="size-7 rounded-md" />}
          {fmt(S.webhookTitle, { name })}
        </CardTitle>
        <CardDescription>{S.webhookHint}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        <ol className="grid list-decimal gap-1 pl-5 text-sm text-muted-foreground">
          {(S.webhookSteps[s.platform?.provider ?? ""] ?? S.webhookSteps[w.kind] ?? []).map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ol>
        <Field label={fmt(S.webhookUrl, { name })} htmlFor="wh-url">
          <div className="flex gap-2">
            <Input id="wh-url" readOnly value={w.url} className="font-mono text-xs" />
            <CopyIconButton text={w.url} tolerant={false} type="button" variant="outline" />
          </div>
        </Field>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              await api.updateWebhook(w.kind === "sns" ? { topicArn } : { secret });
              setSecret("");
              await onSaved();
              toast.success(S.webhookSaved);
            } catch (err) {
              toast.error((err as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {w.kind === "basic" ? (
            // Postmark, Mailjet: nothing to type, the address carries the id and the password.
            <p className="text-sm text-muted-foreground">{S.webhookBasicHint}</p>
          ) : w.kind !== "sns" ? (
            <Field
              label={w.kind === "ecdsa" ? S.webhookPublicKey : w.kind === "hmac" ? S.webhookSigningKey : S.webhookSecret}
              htmlFor="wh-secret"
              hint={w.hasSecret ? S.webhookSecretSet : undefined}
            >
              <Input id="wh-secret" type="password" autoComplete="off" disabled={!canManage} value={secret} onChange={(e) => setSecret(e.target.value)} />
            </Field>
          ) : (
            // prettier-ignore
            <Field label={S.webhookTopic} htmlFor="wh-topic">
              <Input id="wh-topic" disabled={!canManage} value={topicArn} placeholder="arn:aws:sns:eu-west-3:123456789012:ses-events" onChange={(e) => setTopicArn(e.target.value)} />{/* i18n-ignore */}
            </Field>
          )}
          <div className="flex flex-wrap items-center gap-3">
            {canManage && w.kind !== "basic" && (
              <Button type="submit" loading={busy} disabled={w.kind === "sns" ? !topicArn.trim() : !secret.trim()}>
                {S.webhookSave}
              </Button>
            )}
            <span className="text-xs text-muted-foreground">
              {[
                w.confirmedAt && fmt(S.webhookConfirmed, { date: formatDate(w.confirmedAt) }),
                w.lastEventAt ? fmt(S.webhookLast, { date: formatDate(w.lastEventAt) }) : S.webhookNever,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
