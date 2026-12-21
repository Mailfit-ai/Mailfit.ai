import * as React from "react";
import { AlertCircle, ArrowLeft, Building2, Clock, KeyRound, Lock, Mail, MailCheck, RotateCw, UserPlus, Users } from "lucide-react";
import { Alert, AlertDescription, Button, Field, Input, PasswordInput, Skeleton } from "../components/ui";
import { LogoutButton, PublicHeading, PublicLayout, PublicSwitch, publicLinkClass } from "../components/public-layout";
import { SignupConsent } from "../components/legal-links";
import { api, ApiError } from "../lib/api";
import { accountApi, type InvitationPublic } from "../lib/account-api";
import { Link, navigate, PATHS, useLocation } from "../lib/router";
import { useSession } from "../lib/session";
import { useEditionAllows } from "../lib/edition";
import { cn } from "../lib/utils";
import { chosenLocale, fmt, t } from "../i18n";
import { AUTH, PATHS as PATHS_CONFIG, PRODUCT_EMAIL, type OrgType } from "../../../shared/config";

const A = t.auth;
const E = t.auth.fieldErrors;
const I = t.invite;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Form submission: pending state, server error.
// Email address of the public forms (on the sign-in form, also the username for password managers).
function EmailField({
  value,
  error,
  autoComplete = "email",
  onChange,
}: {
  value: string;
  error?: string | null;
  autoComplete?: string;
  onChange: (v: string) => void;
}) {
  return (
    <Field label={A.email} htmlFor="email" error={error}>
      <Input
        id="email"
        type="email"
        inputMode="email"
        autoComplete={autoComplete}
        autoCapitalize="none"
        spellCheck={false}
        className="h-10"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </Field>
  );
}

function useSubmit() {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      // The server sends its messages in French (delay included for 429); the dictionary is only used
      // when there is no message, and a dropped network has its own text.
      if (!(e instanceof ApiError)) return setError(t.errors.network);
      const code = e.status === 429 ? "TOO_MANY_REQUESTS" : e.code;
      setError(e.message && !/^HTTP \d+$/.test(e.message) ? e.message : (code && A.serverErrors[code]) || e.message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

// Input errors, shown under the fields after a first submit, cleared on typing.
// The first field in error gets the focus.
type Rules = Record<string, () => string | null>;
function useFieldErrors(rules: Rules) {
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const validate = () => {
    const next: Record<string, string> = {};
    for (const [id, rule] of Object.entries(rules)) {
      const msg = rule();
      if (msg) next[id] = msg;
    }
    setErrors(next);
    const first = Object.keys(next)[0];
    if (first) document.getElementById(first)?.focus();
    return !first;
  };
  const clear = (id: string) => setErrors((e) => (e[id] ? { ...e, [id]: "" } : e));
  return { errors, validate, clear };
}

const emailRule = (v: string) => () => (!v.trim() ? E.emailRequired : !EMAIL_RE.test(v.trim()) ? E.emailInvalid : null);

function ServerError({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <Alert variant="destructive">
      <AlertCircle />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

export function LoginScreen() {
  const { refresh, meta } = useSession();
  const allows = useEditionAllows();
  const { query } = useLocation();
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const { busy, error, run } = useSubmit();
  const { errors, validate, clear } = useFieldErrors({ email: emailRule(email), password: () => (password ? null : E.passwordRequired) });
  const next = query.get("suite") ?? PATHS.app;
  // Confirmation link already used, expired or wrong: Better Auth comes back here with ?error=.
  const linkError = query.get("error");
  const linkMessage = linkError ? (t.verify.linkErrors[linkError] ?? t.verify.linkErrors.INVALID_TOKEN) : null;
  return (
    <PublicLayout>
      <PublicHeading title={A.loginTitle} subtitle={A.loginSubtitle} />
      {linkMessage && !error && (
        <Alert variant="warning" className="mb-5" data-testid="link-error">
          <AlertCircle />
          <AlertDescription>{linkMessage}</AlertDescription>
        </Alert>
      )}
      <form
        className="grid gap-5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!validate()) return;
          void run(async () => {
            await api.signIn({ email: email.trim(), password });
            const acc = await refresh();
            navigate(acc.organization ? next : `${PATHS.signup}?etape=organisation`);
          });
        }}
      >
        <EmailField
          value={email}
          error={errors.email}
          autoComplete="username email"
          onChange={(v) => {
            setEmail(v);
            clear("email");
          }}
        />
        <Field
          label={A.password}
          htmlFor="password"
          error={errors.password}
          aside={
            // Without product emails (MAIL_DRIVER=off), no reset link is possible.
            meta?.productEmail ? (
              <Link to={PATHS.forgot} className={cn(publicLinkClass, "whitespace-nowrap text-[13px]")}>
                {A.forgot}
              </Link>
            ) : undefined
          }
        >
          <PasswordInput
            id="password"
            autoComplete="current-password"
            className="h-10"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              clear("password");
            }}
          />
        </Field>
        <ServerError message={error} />
        <Button type="submit" size="lg" className="mt-1 w-full" loading={busy}>
          {A.login}
        </Button>
      </form>
      {(allows("openSignup") || meta?.signupOpen) && (
        <PublicSwitch>
          {A.noAccount}{" "}
          <Link to={`${PATHS.signup}${next !== PATHS.app ? `?suite=${encodeURIComponent(next)}` : ""}`} className={cn(publicLinkClass, "whitespace-nowrap")}>
            {A.toSignup}
          </Link>
        </PublicSwitch>
      )}
    </PublicLayout>
  );
}

export function SignupScreen() {
  const { query } = useLocation();
  const { account } = useSession();
  const orgStep = query.get("etape") === "organisation" && account?.authenticated;
  return <PublicLayout>{orgStep ? <OrganizationStep /> : <AccountStep />}</PublicLayout>;
}

// No email service on the server: where the link is written instead.
function MailJournalHint() {
  const { meta } = useSession();
  if (!meta?.mailJournal) return null;
  return (
    <p className="mt-4 text-center text-[13px] text-muted-foreground" data-testid="mail-journal-hint">
      {fmt(A.mailJournal, { file: `${PATHS_CONFIG.dataDir}/${PRODUCT_EMAIL.journalFile}` })}
    </p>
  );
}

// After sign-up: check your inbox. The link opens the session and leads to `callbackURL`.
function CheckInbox({ email, callbackURL, onBack }: { email: string; callbackURL: string; onBack: () => void }) {
  const { busy, error, run } = useSubmit();
  const [resent, setResent] = React.useState(false);
  return (
    <div data-testid="check-inbox">
      <PublicHeading icon={<MailCheck />} title={t.verify.title} subtitle={fmt(t.verify.text, { email })} />
      <div className="grid gap-4">
        <p className="text-sm text-muted-foreground">{t.verify.spam}</p>
        {resent && (
          <Alert variant="success" role="status">
            <Mail />
            <AlertDescription>{t.verify.resent}</AlertDescription>
          </Alert>
        )}
        <ServerError message={error} />
        <Button
          size="lg"
          variant="outline"
          className="w-full"
          loading={busy}
          onClick={() =>
            void run(async () => {
              await accountApi.resendVerification(email, callbackURL);
              setResent(true);
            })
          }
        >
          {!busy && <RotateCw />}
          {t.verify.resend}
        </Button>
        <MailJournalHint />
      </div>
      <p className="mt-8 border-t pt-6 text-center text-sm">
        <button type="button" onClick={onBack} className={cn(publicLinkClass, "inline-flex items-center gap-1.5")}>
          <ArrowLeft className="size-4" />
          {t.verify.otherEmail}
        </button>
      </p>
    </div>
  );
}

// Local edition, once the installation has its account: nobody else signs up.
function SignupClosed() {
  return (
    <div data-testid="signup-closed">
      <PublicHeading icon={<Lock />} title={t.edition.signupClosedTitle} subtitle={t.edition.signupClosedText} />
      <Button size="lg" className="w-full" onClick={() => navigate(PATHS.login)}>
        {A.toLogin}
      </Button>
    </div>
  );
}

function AccountStep() {
  const { meta, refresh } = useSession();
  const { query } = useLocation();
  const allows = useEditionAllows();
  const next = query.get("suite");
  // Self edition: sign-up closed after the first account, except for a person who comes from an invitation link (the
  // server checks the invitation and its address).
  const invitationId = next?.startsWith(`${PATHS.invitation}/`) ? next.slice(PATHS.invitation.length + 1).split(/[/?#]/)[0] : "";
  // Local edition: one account, created with its organization; no address to confirm.
  const single = !!meta && !allows("openSignup") && !invitationId;
  const invited = !!meta && !allows("openSignup") && !!invitationId;
  const [orgName, setOrgName] = React.useState("");
  const [name, setName] = React.useState("");
  // Invitation: the invited address is already filled in.
  const [email, setEmail] = React.useState(query.get("email") ?? "");
  const [sentTo, setSentTo] = React.useState<string | null>(null);
  const [password, setPassword] = React.useState("");
  const { busy, error, run } = useSubmit();
  const min = meta?.passwordMinLength ?? 10;
  const { errors, validate, clear } = useFieldErrors({
    name: () => (name.trim() ? null : E.nameRequired),
    org: () => (!single || orgName.trim() ? null : E.orgNameRequired),
    email: emailRule(email),
    password: () => (!password ? E.passwordRequired : password.length < min ? fmt(E.passwordShort, { n: min }) : null),
  });
  // A pending invitation: the confirmation link brings the person back there to join it.
  const callbackURL = next ?? `${PATHS.signup}?etape=organisation`;
  if (sentTo) return <CheckInbox email={sentTo} callbackURL={callbackURL} onBack={() => setSentTo(null)} />;
  if (single && !meta?.signupOpen) return <SignupClosed />;
  return (
    <>
      <PublicHeading title={A.signupTitle} subtitle={allows("billing") ? A.signupSubtitle : undefined} />
      <form
        className="grid gap-5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!validate()) return;
          void run(async () => {
            // Same answer whether the address already has an account or not: we wait for the confirmation.
            await accountApi.signUp({
              name: name.trim(),
              email: email.trim(),
              password,
              callbackURL,
              lang: chosenLocale,
              ...(single ? { organizationName: orgName.trim() } : {}),
              ...(invited ? { invitationId } : {}),
            });
            if (single) {
              await refresh();
              navigate(PATHS.onboarding);
              return;
            }
            // Without product emails (MAIL_DRIVER=off), or self edition (no address to confirm): the session is already
            // open, no link to wait for.
            if (meta?.productEmail === false || invited) {
              await refresh();
              navigate(callbackURL);
              return;
            }
            setSentTo(email.trim());
          });
        }}
      >
        <Field label={A.name} htmlFor="name" error={errors.name}>
          <Input
            id="name"
            autoComplete="name"
            className="h-10"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              clear("name");
            }}
          />
        </Field>
        {single && (
          <Field label={A.orgName} htmlFor="org" error={errors.org}>
            <Input
              id="org"
              autoComplete="organization"
              className="h-10"
              value={orgName}
              onChange={(e) => {
                setOrgName(e.target.value);
                clear("org");
              }}
            />
          </Field>
        )}
        <EmailField
          value={email}
          error={errors.email}
          onChange={(v) => {
            setEmail(v);
            clear("email");
          }}
        />
        <Field label={A.password} htmlFor="password" error={errors.password} hint={fmt(A.passwordHint, { n: min })}>
          <PasswordInput
            id="password"
            autoComplete="new-password"
            minLength={min}
            className="h-10"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              clear("password");
            }}
          />
        </Field>
        <ServerError message={error} />
        <Button type="submit" size="lg" className="mt-1 w-full" loading={busy}>
          {A.signup}
        </Button>
        <SignupConsent className="-mt-1 text-center text-[13px] leading-relaxed text-muted-foreground text-pretty" linkClassName={publicLinkClass} />
      </form>
      <PublicSwitch>
        {A.hasAccount}{" "}
        <Link to={next ? `${PATHS.login}?suite=${encodeURIComponent(next)}` : PATHS.login} className={cn(publicLinkClass, "whitespace-nowrap")}>
          {A.toLogin}
        </Link>
      </PublicSwitch>
    </>
  );
}

function OrgTypeOption({ active, onClick, icon, title, hint }: { active: boolean; onClick: () => void; icon: React.ReactNode; title: string; hint: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "relative flex min-w-0 flex-col items-start gap-2 rounded-xl border bg-card p-4 text-left shadow-xs outline-none transition-[border-color,box-shadow,background-color] hover:border-input/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        active && "border-primary bg-brand-soft/60 ring-1 ring-primary hover:border-primary",
      )}
    >
      <span
        className={cn(
          "flex size-9 items-center justify-center rounded-lg bg-muted text-muted-foreground transition-colors [&_svg]:size-4",
          active && "bg-primary text-primary-foreground",
        )}
      >
        {icon}
      </span>
      <span className="font-semibold tracking-[-0.01em]">{title}</span>
      <span className="text-xs leading-snug text-muted-foreground">{hint}</span>
    </button>
  );
}

function OrganizationStep() {
  const { refresh, account } = useSession();
  const allows = useEditionAllows();
  const [type, setType] = React.useState<OrgType>("company");
  const [name, setName] = React.useState("");
  const [client, setClient] = React.useState("");
  const { busy, error, run } = useSubmit();
  const { errors, validate, clear } = useFieldErrors({
    org: () => (name.trim() ? null : E.orgNameRequired),
    client: () => (type !== "agency" || client.trim() ? null : E.clientRequired),
  });
  return (
    <>
      <PublicHeading title={A.orgTitle} subtitle={A.orgSubtitle} />
      {account?.domainHasOrganization && (
        <Alert variant="brand" className="mb-5" data-testid="domain-has-organization">
          <AlertDescription>{A.domainHasOrganization}</AlertDescription>
        </Alert>
      )}
      <form
        className="grid gap-5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (!validate()) return;
          void run(async () => {
            await api.createOrganization({
              name: name.trim() || account?.user?.name || "",
              type,
              firstWorkspaceName: type === "agency" ? client.trim() : undefined,
            });
            await refresh();
            navigate(PATHS.onboarding);
          });
        }}
      >
        {allows("agencyMode") && (
          <div className="grid grid-cols-1 gap-3 min-[400px]:grid-cols-2">
            <OrgTypeOption active={type === "company"} onClick={() => setType("company")} icon={<Building2 />} title={A.orgCompany} hint={A.orgCompanyHint} />
            <OrgTypeOption active={type === "agency"} onClick={() => setType("agency")} icon={<Users />} title={A.orgAgency} hint={A.orgAgencyHint} />
          </div>
        )}
        <Field label={A.orgName} htmlFor="org" error={errors.org}>
          <Input
            id="org"
            autoComplete="organization"
            className="h-10"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              clear("org");
            }}
          />
        </Field>
        {type === "agency" && (
          <Field label={A.firstClient} htmlFor="client" error={errors.client}>
            <Input
              id="client"
              className="h-10"
              value={client}
              onChange={(e) => {
                setClient(e.target.value);
                clear("client");
              }}
            />
          </Field>
        )}
        <ServerError message={error} />
        <Button type="submit" size="lg" className="mt-1 w-full" loading={busy}>
          {A.createOrg}
        </Button>
      </form>
      <DeleteAccount />
    </>
  );
}

// Account without an organization: it can also be deleted from here (password requested).
function DeleteAccount() {
  const [open, setOpen] = React.useState(false);
  const [password, setPassword] = React.useState("");
  const { busy, error, run } = useSubmit();
  if (!open)
    return (
      <div className="mt-8 border-t pt-5 text-center">
        <button
          type="button"
          className="rounded-sm text-[13px] text-muted-foreground underline-offset-4 outline-none hover:text-destructive hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => setOpen(true)}
        >
          {A.deleteAccount}
        </button>
      </div>
    );
  return (
    <form
      className="mt-8 grid gap-4 rounded-xl border border-destructive/25 bg-destructive-soft/50 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await api.deleteAccount(password);
          window.location.assign(PATHS.root);
        });
      }}
    >
      <p className="text-[13px] leading-snug text-muted-foreground">{A.deleteAccountHint}</p>
      <Field label={A.password} htmlFor="del-password">
        <PasswordInput id="del-password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      </Field>
      <ServerError message={error} />
      <Button type="submit" variant="destructive" loading={busy} disabled={!password}>
        {A.deleteAccount}
      </Button>
    </form>
  );
}

function BackToLogin() {
  return (
    <p className="mt-8 border-t pt-6 text-center text-sm">
      <Link to={PATHS.login} className={cn(publicLinkClass, "inline-flex items-center gap-1.5 whitespace-nowrap")}>
        <ArrowLeft className="size-4" />
        {A.toLogin}
      </Link>
    </p>
  );
}

export function ForgotScreen() {
  const { meta } = useSession();
  const [email, setEmail] = React.useState("");
  const [done, setDone] = React.useState(false);
  const { busy, error, run } = useSubmit();
  const { errors, validate, clear } = useFieldErrors({ email: emailRule(email) });
  return (
    <PublicLayout>
      {meta?.productEmail === false ? (
        <>
          <PublicHeading icon={<KeyRound />} title={A.forgotTitle} />
          <Alert variant="warning" data-testid="forgot-off">
            <AlertCircle />
            <AlertDescription>{A.forgotOff}</AlertDescription>
          </Alert>
        </>
      ) : done ? (
        <>
          <PublicHeading icon={<MailCheck />} title={A.forgotTitle} />
          <Alert variant="success" role="status">
            <Mail />
            <AlertDescription>{fmt(A.forgotDone, { minutes: Math.round(AUTH.resetSeconds / 60) })}</AlertDescription>
          </Alert>
          <MailJournalHint />
        </>
      ) : (
        <>
          <PublicHeading icon={<KeyRound />} title={A.forgotTitle} subtitle={A.forgotSubtitle} />
          <form
            className="grid gap-5"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              if (!validate()) return;
              void run(async () => {
                await api.requestReset(email.trim(), PATHS.reset);
                setDone(true);
              });
            }}
          >
            <EmailField
              value={email}
              error={errors.email}
              onChange={(v) => {
                setEmail(v);
                clear("email");
              }}
            />
            <ServerError message={error} />
            <Button type="submit" size="lg" className="mt-1 w-full" loading={busy}>
              {A.forgotSend}
            </Button>
          </form>
        </>
      )}
      <BackToLogin />
    </PublicLayout>
  );
}

export function ResetScreen() {
  const { query } = useLocation();
  const { meta } = useSession();
  const token = query.get("token") ?? "";
  const [password, setPassword] = React.useState("");
  const [done, setDone] = React.useState(false);
  const { busy, error, run } = useSubmit();
  const min = meta?.passwordMinLength ?? 10;
  const { errors, validate, clear } = useFieldErrors({
    password: () => (!password ? E.passwordRequired : password.length < min ? fmt(E.passwordShort, { n: min }) : null),
  });
  const invalid = !token || !!query.get("error");
  return (
    <PublicLayout>
      <PublicHeading icon={<KeyRound />} title={A.resetTitle} />
      {invalid ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertDescription>{A.resetInvalid}</AlertDescription>
        </Alert>
      ) : done ? (
        <div className="grid gap-5">
          <Alert variant="success" role="status">
            <MailCheck />
            <AlertDescription>{A.resetDone}</AlertDescription>
          </Alert>
          <Button size="lg" className="w-full" onClick={() => navigate(PATHS.login)}>
            {A.toLogin}
          </Button>
        </div>
      ) : (
        <form
          className="grid gap-5"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!validate()) return;
            void run(async () => {
              await api.resetPassword(token, password);
              setDone(true);
            });
          }}
        >
          <Field label={A.password} htmlFor="password" error={errors.password} hint={fmt(A.passwordHint, { n: min })}>
            <PasswordInput
              id="password"
              autoComplete="new-password"
              minLength={min}
              className="h-10"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                clear("password");
              }}
            />
          </Field>
          <ServerError message={error} />
          <Button type="submit" size="lg" className="mt-1 w-full" loading={busy}>
            {A.resetSend}
          </Button>
        </form>
      )}
      {!done && <BackToLogin />}
    </PublicLayout>
  );
}

// Invitation: every state leads somewhere (create an account, sign in, switch account, open the app).
export function InvitationScreen({ id }: { id: string }) {
  const { account, refresh, bump } = useSession();
  const [info, setInfo] = React.useState<InvitationPublic | null>(null);
  const [state, setState] = React.useState<"loading" | "ok" | "invalid" | "accepted">("loading");
  const { busy, error, run } = useSubmit();
  React.useEffect(() => {
    accountApi.invitation(id).then(
      (i) => {
        setInfo(i);
        setState("ok");
      },
      (e) => setState(e instanceof ApiError && e.status === 410 ? "accepted" : "invalid"),
    );
  }, [id]);
  const here = `${PATHS.invitation}/${id}`;
  const sameUser = !!info && account?.user?.email?.toLowerCase() === info.email.toLowerCase();
  const openApp = (
    <Button size="lg" className="w-full" onClick={() => navigate(account?.authenticated ? PATHS.app : PATHS.login)}>
      {account?.authenticated ? I.openApp : A.toLogin}
    </Button>
  );
  return (
    <PublicLayout>
      {state === "loading" && (
        <div className="mb-8 grid gap-3" aria-busy="true" aria-label={A.invitationLoading}>
          <Skeleton className="size-11 rounded-xl" />
          <Skeleton className="h-8 w-3/4" />
          <Skeleton className="h-5 w-full" />
        </div>
      )}
      {state === "invalid" && (
        <div data-testid="invitation-invalid">
          <PublicHeading icon={<AlertCircle />} title={I.invalidTitle} subtitle={I.invalidText} />
          {openApp}
        </div>
      )}
      {state === "accepted" && (
        <div data-testid="invitation-accepted">
          <PublicHeading icon={<UserPlus />} title={I.acceptedTitle} subtitle={I.acceptedText} />
          {openApp}
        </div>
      )}
      {state === "ok" && info?.expired && (
        <div data-testid="invitation-expired">
          <PublicHeading icon={<Clock />} title={I.expiredTitle} subtitle={fmt(I.expiredText, { org: info.organization })} />
          {openApp}
        </div>
      )}
      {state === "ok" && info && !info.expired && (
        <>
          <PublicHeading
            icon={<UserPlus />}
            title={fmt(A.invitationTitle, { org: info.organization })}
            subtitle={fmt(A.invitationSubtitle, { email: info.email, role: t.settings.roles[info.role] ?? info.role })}
          />
          <div className="grid gap-4">
            <ServerError message={error} />
            {account && !account.authenticated && (
              <>
                <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{fmt(A.invitationLogin, { email: info.email })}</p>
                <div className="grid gap-2 min-[400px]:grid-cols-2">
                  <Button
                    size="lg"
                    onClick={() => navigate(`${PATHS.signup}?suite=${encodeURIComponent(here)}&email=${encodeURIComponent(info.email)}`)}
                    data-testid="invitation-signup"
                  >
                    {A.toSignup}
                  </Button>
                  <Button size="lg" variant="outline" onClick={() => navigate(`${PATHS.login}?suite=${encodeURIComponent(here)}`)}>
                    {A.toLogin}
                  </Button>
                </div>
              </>
            )}
            {account?.authenticated && !sameUser && (
              <>
                <Alert variant="warning" data-testid="invitation-wrong-user">
                  <AlertCircle />
                  <AlertDescription className="[overflow-wrap:anywhere]">{fmt(A.invitationWrongUser, { email: account.user?.email ?? "" })}</AlertDescription>
                </Alert>
                <LogoutButton next={here} className="w-full justify-center rounded-lg border bg-card py-2.5 text-foreground hover:bg-accent" />
              </>
            )}
            {account?.authenticated && sameUser && (
              <Button
                size="lg"
                className="w-full"
                loading={busy}
                data-testid="invitation-accept"
                onClick={() =>
                  void run(async () => {
                    await api.acceptInvitation(id);
                    await refresh();
                    bump();
                    navigate(PATHS.newsletters);
                  })
                }
              >
                {A.invitationAccept}
              </Button>
            )}
          </div>
        </>
      )}
    </PublicLayout>
  );
}
