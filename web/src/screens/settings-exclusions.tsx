import * as React from "react";
import { Search, ShieldBan, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
  Textarea,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
import { api } from "../lib/api";
import { accountApi } from "../lib/account-api";
import { useData } from "../lib/session";
import { fmt, formatDate, plural, reasonText, t } from "../i18n";

// Settings > Exclusions: addresses and domains that never receive a newsletter.

const S = t.settings;
const EX = t.exclusionsTab;

const errorOf = (e: unknown) => (e as Error).message;

export function ExclusionsTab() {
  const list = useData(() => api.exclusions());
  const confirm = useConfirm();
  const [kind, setKind] = React.useState<"email" | "domain">("email");
  const [values, setValues] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [query, setQuery] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  if (list.error) return <ErrorState message={list.error} onRetry={() => void list.reload()} retryLabel={t.common.retry} />;
  const q = query.trim().toLowerCase();
  const shown = (list.data ?? []).filter((x) => !q || x.value.toLowerCase().includes(q));
  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">{S.exclusions.title}</CardTitle>
          <CardDescription>{S.exclusions.hint}</CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-3"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              try {
                const res = await accountApi.addExclusions(
                  kind,
                  values
                    .split(/\n|,|;/)
                    .map((v) => v.trim())
                    .filter(Boolean),
                  reason,
                );
                toast.success([plural(res.added, EX.added), res.skipped ? plural(res.skipped, EX.skipped) : ""].filter(Boolean).join(" · "));
                setValues("");
                setReason("");
                await list.reload();
              } catch (err) {
                setError(errorOf(err));
              } finally {
                setBusy(false);
              }
            }}
          >
            <div className="grid gap-3 sm:grid-cols-[180px_1fr]">
              <Field label={S.exclusions.kind}>
                <Select
                  value={kind}
                  aria-label={S.exclusions.kind}
                  onValueChange={(v) => setKind(v as "email" | "domain")}
                  options={(["email", "domain"] as const).map((k) => ({ value: k, label: S.exclusions.kinds[k] }))}
                />
              </Field>
              <Field label={S.exclusions.reason} htmlFor="ex-reason">
                <Input id="ex-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
            </div>
            <Field label={S.exclusions.values} htmlFor="ex-values" hint={kind === "domain" ? S.exclusions.domainHint : EX.emailHint} error={error ?? undefined}>
              <Textarea
                id="ex-values"
                rows={3}
                value={values}
                onChange={(e) => {
                  setValues(e.target.value);
                  setError(null);
                }}
              />
            </Field>
            <Button type="submit" className="w-fit" disabled={!values.trim()} loading={busy}>
              {S.exclusions.add}
            </Button>
          </form>
        </CardContent>
      </Card>
      {!list.data ? (
        <Skeleton className="h-40" />
      ) : list.data.length === 0 ? (
        <EmptyState icon={<ShieldBan />} title={S.exclusions.empty} description={EX.emptyText} />
      ) : (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground">{fmt(S.exclusions.count, { n: list.data.length })}</p>
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" className="pl-9" placeholder={EX.search} aria-label={EX.search} value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </div>
          {shown.length === 0 ? (
            <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">{EX.noMatch}</p>
          ) : (
            <ul className="max-h-[480px] divide-y overflow-y-auto rounded-xl border bg-card">
              {shown.map((x) => (
                <li key={x.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                  <span className="min-w-0 flex-1 basis-48 truncate font-medium">{x.value}</span>
                  <Badge variant={x.kind === "unsubscribed" ? "warning" : x.kind === "bounced" || x.kind === "complained" ? "destructive" : "secondary"}>
                    {S.exclusions.kinds[x.kind]}
                  </Badge>
                  {x.reason && <span className="text-xs text-muted-foreground">{reasonText(x.reason)}</span>}
                  <span className="text-xs text-muted-foreground">{formatDate(x.createdAt, false)}</span>
                  {x.kind === "unsubscribed" || x.kind === "complained" ? (
                    <span className="sr-only">{S.exclusions.locked}</span>
                  ) : (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`${t.common.delete}${t.common.colon}${x.value}`}
                      onClick={() =>
                        void confirm
                          .ask({
                            title: fmt(EX.deleteTitle, { value: x.value }),
                            description: x.kind === "domain" ? EX.deleteDomainText : EX.deleteText,
                            confirmLabel: t.common.delete,
                            destructive: true,
                            action: () => api.deleteExclusion(x.id),
                          })
                          .then((ok) => {
                            if (ok === null) return;
                            toast.success(EX.removed);
                            void list.reload();
                          })
                      }
                    >
                      <Trash2 />
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {confirm.element}
    </div>
  );
}

// ---------- Account ----------
