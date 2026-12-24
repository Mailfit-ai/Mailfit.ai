import * as React from "react";
import { Building2, Download, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  ErrorState,
  Field,
  Input,
  PasswordInput,
  Progress,
  Select,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
// Plan, Stripe payment and invoices.
import { BillingTab } from "./billing";
import { api } from "../lib/api";
import { accountApi } from "../lib/account-api";
import { changeLocale } from "../lib/locale";
import { navigate, PATHS } from "../lib/router";
import { useData, useSession } from "../lib/session";
import { useEditionAllows } from "../lib/edition";
import { cn } from "../lib/utils";
import { availableLocales, fmt, badgeLabel, formatDate, formatMonth, locale, localeName, num, plural, t } from "../i18n";
import { PLANS, type OrgType } from "../../../shared/config";

// Profile, Organization and Plan and billing sections of the settings.

const S = t.settings;

const P = t.plan;

const A = t.accountTab;

const errorOf = (e: unknown) => (e as Error).message;

// ---------- Team ----------

// Settings > Profile: the person (name, address, password, language), and deleting their account.
export function ProfileSection() {
  return (
    <div className="grid gap-6" data-testid="profile-section">
      <ProfileCard />
      <LanguageCard />
      <DangerZone part="account" />
    </div>
  );
}

// Settings > Organization: name and type, data export, audit log, and deleting the organization.
export function OrganizationSection() {
  const { account } = useSession();
  return (
    <div className="grid gap-6" data-testid="organization-section">
      <OrganizationCard />
      {account?.permissions?.manageOrganization && <ExportCard />}
      {account?.permissions?.viewAudit && <AuditCard />}
      {account?.role === "owner" && account.organization && <DangerZone part="organization" />}
    </div>
  );
}

// Settings > Plan and billing (hosted edition): whoever can pay sees the plan, the Stripe payment and the invoices;
// the others, the plan and the usage.
export function BillingSection() {
  const { account } = useSession();
  const canPay = !!account?.permissions?.manageBilling;
  const allows = useEditionAllows();
  return (
    <div className="grid gap-6" data-testid="billing-section">
      {allows("billing") && (canPay ? <BillingTab /> : <PlanCard />)}
      {allows("personalizationLimits") && <UsageCard />}
    </div>
  );
}

// Read-only plan (members): changing it goes through an owner or an admin.
function PlanCard() {
  const { account } = useSession();
  const quota = account?.quota;
  if (!quota) return <Skeleton className="h-32" />;
  const current = PLANS.find((p) => p.id === quota.plan);
  return (
    <Card data-testid="plan-card">
      <CardHeader>
        <CardTitle className="text-base">{P.title}</CardTitle>
        <CardDescription>
          {fmt(P.perMonth, { n: num(quota.limit) })}
          {current?.free && ` · ${S.account.planFree} · ${fmt(S.account.planFreeHint, { label: badgeLabel() })}`}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
          <span>{fmt(P.usage, { used: num(quota.used), limit: num(quota.limit) })}</span>
          <span className="text-muted-foreground">{plural(Math.max(0, quota.limit - quota.used), P.remaining)}</span>
        </div>
        <Progress value={(quota.used / Math.max(1, quota.limit)) * 100} />
        <p className="text-xs text-muted-foreground">{P.askOwner}</p>
      </CardContent>
    </Card>
  );
}

// Monthly history and each client's share (the plan and the period counter are above).
function UsageCard() {
  const { account } = useSession();
  const plan = useData(() => accountApi.plan());
  if (plan.error) return <ErrorState message={plan.error} onRetry={() => void plan.reload()} retryLabel={t.common.retry} />;
  if (!plan.data) return <Skeleton className="h-40" />;
  const { history } = plan.data;
  const isAgency = account?.organization?.type === "agency";
  const clientName = (id: string) => account?.workspaces?.find((w) => w.id === id)?.name ?? "";
  return (
    <Card data-testid="usage-card">
      <CardHeader>
        <CardTitle className="text-base">{P.historyTitle}</CardTitle>
        {account?.quota?.ai && (
          <CardDescription data-testid="ai-usage">
            {fmt(S.account.aiUsage, { used: num(account.quota.ai.used), limit: num(account.quota.ai.limit) })}
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="grid gap-4 lg:grid-cols-2">
        <section className="grid content-start gap-2">
          {history.every((h) => h.used === 0) ? (
            <p className="text-sm text-muted-foreground">{P.historyEmpty}</p>
          ) : (
            <div className="max-h-64 overflow-y-auto rounded-xl border">
              <Table data-testid="plan-history">
                <THead>
                  <TR>
                    <TH>{P.historyMonth}</TH>
                    <TH className="text-right">{P.historyUsed}</TH>
                  </TR>
                </THead>
                <TBody>
                  {[...history].reverse().map((h) => (
                    <TR key={h.month}>
                      <TD className="first-letter:uppercase">{formatMonth(h.month)}</TD>
                      <TD className="text-right tabular-nums">{num(h.used)}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </div>
          )}
        </section>
        {isAgency && plan.data.perWorkspace.length > 0 && (
          <section className="grid content-start gap-2">
            <h3 className="text-sm font-medium">{P.perClient}</h3>
            <ul className="divide-y rounded-xl border text-sm">
              {plan.data.perWorkspace.map((w) => (
                <li key={w.workspaceId} className="flex justify-between gap-3 px-3 py-2">
                  <span className="truncate">{clientName(w.workspaceId)}</span>
                  <span className="tabular-nums">{num(w.used)}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
      </CardContent>
    </Card>
  );
}

function OrganizationCard() {
  const { account, refresh, bump } = useSession();
  const confirm = useConfirm();
  const [name, setName] = React.useState(account?.organization?.name ?? "");
  const [nameError, setNameError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const canOrg = !!account?.permissions?.manageOrganization;
  const allows = useEditionAllows();
  const type = account?.organization?.type ?? "company";
  const manyClients = (account?.workspaces?.length ?? 0) > 1;
  const typeLabel = (x: OrgType) => (x === "company" ? t.auth.orgCompany : t.auth.orgAgency);
  const switchType = (next: OrgType) =>
    void confirm
      .ask({
        title: fmt(A.typeTitle, { type: typeLabel(next).toLowerCase() }),
        description: next === "agency" ? A.typeToAgency : A.typeToCompany,
        confirmLabel: fmt(A.typeConfirm, { type: typeLabel(next).toLowerCase() }),
        action: () => api.updateOrganization({ type: next }),
      })
      .then(async (ok) => {
        if (ok === null) return;
        toast.success(A.orgSaved);
        await refresh();
        bump();
      });
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{S.account.organization}</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-5">
        <form
          className="grid gap-2"
          noValidate
          onSubmit={async (e) => {
            e.preventDefault();
            if (!name.trim()) return setNameError(t.auth.fieldErrors.orgNameRequired);
            setBusy(true);
            try {
              await api.updateOrganization({ name: name.trim() });
              await refresh();
              toast.success(A.orgSaved);
            } catch (err) {
              setNameError(errorOf(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label={S.account.orgName} htmlFor="org-name" error={nameError ?? undefined}>
            <div className="flex flex-wrap gap-2">
              <Input
                id="org-name"
                className="min-w-0 flex-1 basis-56 sm:max-w-sm"
                disabled={!canOrg}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setNameError(null);
                }}
              />
              {canOrg && (
                <Button type="submit" variant="outline" loading={busy} disabled={name.trim() === account?.organization?.name}>
                  {t.common.save}
                </Button>
              )}
            </div>
          </Field>
        </form>
        {allows("agencyMode") && (
          <div className="grid gap-2">
            <p className="text-sm font-medium">{S.account.orgType}</p>
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={S.account.orgType}>
              {(["company", "agency"] as const).map((x) => {
                const active = type === x;
                const blocked = x === "company" && manyClients;
                return (
                  <button
                    key={x}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={!canOrg || active || blocked}
                    onClick={() => switchType(x)}
                    className={cn(
                      "flex min-h-12 items-center gap-3 rounded-xl border bg-card px-4 py-3 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default",
                      active ? "border-primary ring-1 ring-primary" : "enabled:hover:bg-accent",
                      !active && (blocked || !canOrg) && "opacity-60",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-8 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4",
                        active && "bg-primary text-primary-foreground",
                      )}
                    >
                      {x === "company" ? <Building2 /> : <Users />}
                    </span>
                    <span className="font-medium">{typeLabel(x)}</span>
                  </button>
                );
              })}
            </div>
            {type === "agency" && manyClients && canOrg && <p className="text-xs text-muted-foreground">{A.companyNeedsOne}</p>}
          </div>
        )}
      </CardContent>
      {confirm.element}
    </Card>
  );
}

function ProfileCard() {
  const { account, meta } = useSession();
  const [email, setEmail] = React.useState("");
  const [emailState, setEmailState] = React.useState<{ busy?: boolean; error?: string; sent?: string }>({});
  const [current, setCurrent] = React.useState("");
  const [next, setNext] = React.useState("");
  const [pwState, setPwState] = React.useState<{ busy?: boolean; error?: string }>({});
  const min = meta?.passwordMinLength ?? 10;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{A.profile}</CardTitle>
        <CardDescription>
          {account?.user?.name} · {account?.user?.email} · {account?.role ? fmt(A.role, { role: S.roles[account.role] }) : ""}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6 lg:grid-cols-2">
        {/* MAIL_DRIVER=off: the confirmation link for the new address would not go out. */}
        {meta?.productEmail !== false && (
          <form
            className="grid content-start gap-3"
            noValidate
            onSubmit={async (e) => {
              e.preventDefault();
              setEmailState({ busy: true });
              try {
                await accountApi.changeEmail(email.trim());
                setEmailState({ sent: email.trim() });
                setEmail("");
              } catch (err) {
                setEmailState({ error: errorOf(err) });
              }
            }}
          >
            <p className="text-sm font-medium">{A.emailTitle}</p>
            <Field label={A.newEmail} htmlFor="new-email" error={emailState.error}>
              <Input id="new-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            {emailState.sent && (
              <p role="status" className="text-sm text-success">
                {fmt(A.emailSent, { email: emailState.sent })}
              </p>
            )}
            <Button type="submit" variant="outline" className="w-fit" disabled={!email.trim()} loading={emailState.busy}>
              {A.changeEmail}
            </Button>
          </form>
        )}
        <form
          className="grid content-start gap-3"
          noValidate
          onSubmit={async (e) => {
            e.preventDefault();
            if (next.length < min) return setPwState({ error: fmt(t.auth.fieldErrors.passwordShort, { n: min }) });
            setPwState({ busy: true });
            try {
              await accountApi.changePassword(current, next);
              setCurrent("");
              setNext("");
              setPwState({});
              toast.success(A.passwordChanged);
            } catch (err) {
              setPwState({ error: errorOf(err) });
            }
          }}
        >
          <p className="text-sm font-medium">{A.passwordTitle}</p>
          <Field label={A.currentPassword} htmlFor="current-password">
            <PasswordInput id="current-password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </Field>
          <Field label={A.newPassword} htmlFor="new-password" hint={fmt(t.auth.passwordHint, { n: min })} error={pwState.error}>
            <PasswordInput id="new-password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          </Field>
          <Button type="submit" variant="outline" className="w-fit" disabled={!current || !next} loading={pwState.busy}>
            {A.changePassword}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

function LanguageCard() {
  // Languages: interface language (the person) and workspace language (its newsletters and its graph).
  const [wsLanguage, setWsLanguage] = React.useState<string | null>(null);
  React.useEffect(() => {
    void api.workspaceLanguage().then(
      (r) => setWsLanguage(r.language),
      () => undefined,
    );
  }, []);
  const options = availableLocales.map((l) => ({ value: l, label: localeName(l) }));
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="grid gap-1">
          <CardTitle className="text-base">{A.languageTitle}</CardTitle>
          <CardDescription>{A.languageText}</CardDescription>
        </div>
        <Select
          className="w-48"
          aria-label={A.languageTitle}
          value={locale}
          onValueChange={(l) => void changeLocale(l as typeof locale, true)}
          options={options}
        />
      </CardHeader>
      {wsLanguage && (
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 border-t">
          <div className="grid gap-1">
            <CardTitle className="text-base">{A.workspaceLanguageTitle}</CardTitle>
            <CardDescription>{A.workspaceLanguageText}</CardDescription>
          </div>
          <Select
            className="w-48"
            aria-label={A.workspaceLanguageTitle}
            value={wsLanguage}
            onValueChange={async (l) => {
              try {
                setWsLanguage((await api.setWorkspaceLanguage(l)).language);
                toast.success(t.common.saved);
              } catch (e) {
                toast.error((e as Error).message);
              }
            }}
            options={options}
            data-testid="workspace-language"
          />
        </CardHeader>
      )}
    </Card>
  );
}

function ExportCard() {
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="grid max-w-xl gap-1">
          <CardTitle className="text-base">{A.exportTitle}</CardTitle>
          <CardDescription>{A.exportText}</CardDescription>
        </div>
        <Button variant="outline" asChild>
          <a href={accountApi.exportUrl} download data-testid="export-data">
            <Download />
            {A.exportButton}
          </a>
        </Button>
      </CardHeader>
    </Card>
  );
}

function AuditCard() {
  const list = useData(() => api.audit());
  const label = (action: string) => A.auditActions[action] ?? S.audit.actions[action] ?? action;
  return (
    <Card data-testid="audit-card">
      <CardHeader>
        <CardTitle className="text-base">{S.audit.title}</CardTitle>
        <CardDescription>{S.audit.hint}</CardDescription>
      </CardHeader>
      <CardContent>
        {list.error ? (
          <ErrorState message={list.error} onRetry={() => void list.reload()} retryLabel={t.common.retry} />
        ) : !list.data ? (
          <Skeleton className="h-24" />
        ) : list.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">{S.audit.empty}</p>
        ) : (
          <ul
            tabIndex={0}
            aria-label={S.audit.title}
            className="max-h-[320px] divide-y overflow-y-auto rounded-xl border outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {list.data.map((e) => (
              <li key={e.id} className="grid gap-0.5 px-3 py-2 sm:grid-cols-[150px_1fr_auto] sm:items-center sm:gap-3">
                <span className="text-xs text-muted-foreground">{formatDate(e.createdAt)}</span>
                <span className="min-w-0 text-sm">
                  {label(e.action)}
                  {e.target && <span className="text-muted-foreground"> · {e.target}</span>}
                </span>
                <span className="truncate text-xs">{e.user}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

// Permanent deletions: organization (owner, typed name) or account (password).
function DangerZone({ part }: { part: "organization" | "account" }) {
  const { account, refresh } = useSession();
  const confirm = useConfirm();
  const org = account?.organization;
  const isOwner = account?.role === "owner";
  return (
    <Card className="border-destructive/40" data-testid="danger-zone">
      <CardHeader>
        <CardTitle className="text-base">{S.danger.title}</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-5">
        {part === "organization" && org && isOwner && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="grid max-w-xl gap-1">
              <p className="text-sm font-medium">{S.danger.orgTitle}</p>
              <p className="text-xs text-muted-foreground">{fmt(S.danger.orgHint, { name: org.name })}</p>
            </div>
            <Button
              variant="outline"
              className="border-destructive/40 text-destructive hover:bg-destructive-soft hover:text-destructive"
              data-testid="delete-org"
              onClick={() =>
                void confirm
                  .ask({
                    title: fmt(A.orgDeleteTitle, { name: org.name }),
                    description: `${fmt(S.danger.orgHint, { name: org.name })} ${A.irreversible}`,
                    confirmLabel: S.danger.orgButton,
                    destructive: true,
                    requireText: org.name,
                    inputLabel: S.danger.orgConfirm,
                    action: (typed) => api.deleteOrganization(typed.trim()),
                  })
                  .then(async (ok) => {
                    if (ok === null) return;
                    await refresh();
                    navigate(PATHS.root);
                  })
              }
            >
              <Trash2 />
              {S.danger.orgButton}
            </Button>
          </div>
        )}
        {part === "account" && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="grid max-w-xl gap-1">
              <p className="text-sm font-medium">{S.danger.accountTitle}</p>
              <p className="text-xs text-muted-foreground">{S.danger.accountHint}</p>
            </div>
            <Button
              variant="outline"
              className="border-destructive/40 text-destructive hover:bg-destructive-soft hover:text-destructive"
              data-testid="delete-account"
              onClick={() =>
                void confirm
                  .ask({
                    title: A.accountDeleteTitle,
                    description: `${S.danger.accountHint} ${A.irreversible}`,
                    confirmLabel: S.danger.accountButton,
                    destructive: true,
                    password: true,
                    inputLabel: S.danger.password,
                    action: (password) => api.deleteAccount(password),
                  })
                  .then((ok) => ok !== null && window.location.assign(PATHS.root))
              }
            >
              <Trash2 />
              {S.danger.accountButton}
            </Button>
          </div>
        )}
      </CardContent>
      {confirm.element}
    </Card>
  );
}
