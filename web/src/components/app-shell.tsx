import * as React from "react";
import { Dialog as D } from "radix-ui";
import {
  AlertTriangle,
  BarChart3,
  Brain,
  Building2,
  Check,
  ChevronsUpDown,
  ExternalLink,
  FlaskConical,
  Globe,
  Inbox,
  LogOut,
  Mail,
  Menu,
  Moon,
  Palette,
  Plus,
  Scale,
  Settings,
  Sun,
  Users,
  Mails,
  Workflow,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { BillingBanner } from "../screens/billing";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  Input,
  Progress,
  Tip,
} from "./ui";
import { Logo } from "./logo";
import { ExampleDataNotice } from "./example-data";
import { ShowcaseBanner, ShowcaseEnterButton } from "./showcase";
import { useLegalHref } from "./legal-links";
import { api } from "../lib/api";
import { Link, navigate, PATHS, useLocation } from "../lib/router";
import { useSession, useTheme } from "../lib/session";
import { changeLocale, useLocaleSync } from "../lib/locale";
import { cn } from "../lib/utils";
import { availableLocales, fmt, locale, localeName, num, t } from "../i18n";
import { LEGAL } from "../../../shared/config";

const N = t.nav;
const SH = t.shell;

// Application shell. From 768 px: fixed sidebar. Below that: a top bar (menu, logo,
// new newsletter) and the sidebar as a drawer, closed on every page change.
export function AppShell({ children }: { children: React.ReactNode }) {
  const { account } = useSession();
  const { path } = useLocation();
  const [open, setOpen] = React.useState(false);
  useLocaleSync(account?.authenticated);
  React.useEffect(() => setOpen(false), [path]);
  return (
    <div className="flex h-full flex-col md:flex-row">
      <MobileBar onMenu={() => setOpen(true)} />
      <aside className="hidden w-60 shrink-0 border-r border-sidebar-border bg-sidebar md:flex">
        <Sidebar />
      </aside>
      <D.Root open={open} onOpenChange={setOpen}>
        <D.Portal>
          <D.Overlay className="fixed inset-0 z-50 bg-overlay backdrop-blur-[2px] md:hidden" />
          <D.Content
            className="fixed inset-y-0 left-0 z-50 flex w-[min(20rem,86vw)] border-r border-sidebar-border bg-sidebar shadow-lg outline-none md:hidden"
            data-testid="mobile-menu"
          >
            <D.Title className="sr-only">{SH.openMenu}</D.Title>
            <D.Description className="sr-only">{account?.organization?.name}</D.Description>
            <Sidebar />
            <D.Close className="absolute right-3 top-4 flex size-9 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
              <X className="size-4" />
              <span className="sr-only">{SH.closeMenu}</span>
            </D.Close>
          </D.Content>
        </D.Portal>
      </D.Root>
      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto bg-background">
        <ShowcaseBanner />
        {/* Failed payment, quota close to the limit */}
        <BillingBanner />
        <AiMissingBanner />
        {children}
      </main>
    </div>
  );
}

// Self edition on a server without any AI set up: versions cannot be written until one is chosen.
function AiMissingBanner() {
  const { account } = useSession();
  const { path } = useLocation();
  if (!account?.aiMissing || path.startsWith(PATHS.settings("ai"))) return null;
  return (
    <div className="border-b border-warning/30 bg-warning-soft px-4 py-2.5 text-sm text-warning sm:px-8" data-testid="ai-missing-banner">
      <span className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
        <span className="flex items-center gap-2 text-pretty">
          <AlertTriangle className="size-4 shrink-0" />
          {t.edition.aiNoneBanner}
        </span>
        {account.permissions?.manageOrganization && (
          <Button variant="outline" size="sm" onClick={() => navigate(PATHS.settings("ai"))}>
            {t.edition.aiNoneAction}
          </Button>
        )}
      </span>
    </div>
  );
}

function MobileBar({ onMenu }: { onMenu: () => void }) {
  const { account } = useSession();
  const { create, busy } = useNewNewsletter();
  return (
    <header
      className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b border-sidebar-border bg-sidebar px-2 md:hidden"
      data-testid="mobile-bar"
    >
      <Button variant="ghost" size="icon" className="size-11" onClick={onMenu} aria-label={SH.openMenu} data-testid="mobile-menu-open">
        <Menu />
      </Button>
      <div className="grid min-w-0 flex-1">
        <span className="truncate text-sm font-semibold">{account?.workspace?.name ?? account?.organization?.name}</span>
        {account?.organization?.type === "agency" && <span className="truncate text-[11px] text-muted-foreground">{account.organization.name}</span>}
      </div>
      <Button size="icon" className="size-10" onClick={() => void create()} loading={busy} aria-label={N.newNewsletter}>
        {!busy && <Plus />}
      </Button>
    </header>
  );
}

function NavItem({ to, icon, label, active, badge }: { to: string; icon: React.ReactNode; label: string; active: boolean; badge?: string }) {
  return (
    <Link
      to={to}
      className={cn(
        "flex items-center gap-2.5 rounded-md px-2.5 py-[7px] text-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4 [&_svg]:shrink-0",
        active && "bg-sidebar-active font-medium text-foreground shadow-xs ring-1 ring-sidebar-border hover:bg-sidebar-active [&_svg]:text-brand",
      )}
    >
      {icon}
      {label}
      {badge && <span className="ml-auto rounded-full border px-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{badge}</span>}
    </Link>
  );
}

export function useNewNewsletter() {
  const [busy, setBusy] = React.useState(false);
  const create = async () => {
    setBusy(true);
    try {
      // The server provides a dated, unique name.
      const { id } = await api.createNewsletter();
      navigate(PATHS.newsletter(id));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { create, busy };
}

function Sidebar() {
  const { path } = useLocation();
  const { account } = useSession();
  const { create, busy } = useNewNewsletter();
  const isAgency = account?.organization?.type === "agency";
  const manyOrgs = (account?.organizations?.length ?? 0) > 1;
  const quota = account?.quota;
  return (
    <div className="flex min-h-0 w-full flex-col overflow-y-auto">
      <div className="flex h-16 shrink-0 items-center px-5">
        <Logo />
      </div>
      <div className="px-3 pb-3">
        {isAgency || manyOrgs ? (
          <WorkspaceSwitcher />
        ) : (
          <div className="truncate px-2 text-xs font-medium text-muted-foreground">{account?.organization?.name}</div>
        )}
      </div>
      <div className="px-3 pb-4">
        <Button className="w-full justify-start" onClick={() => void create()} loading={busy} data-testid="new-newsletter">
          {!busy && <Plus />}
          {N.newNewsletter}
        </Button>
      </div>
      <nav className="grid gap-0.5 px-3">
        <NavItem to={PATHS.newsletters} icon={<Mails />} label={N.newsletters} active={path.startsWith(PATHS.newsletters)} />
        {/* Always shown: without the feature (free plan), these screens lead to the plans (AutomationGate). */}
        <NavItem to={PATHS.unitEmails} icon={<Mail />} label={t.automation.nav.unitEmails} active={path.startsWith(PATHS.unitEmails)} />
        <NavItem to={PATHS.workflows} icon={<Workflow />} label={t.automation.nav.workflows} active={path.startsWith(PATHS.workflows)} />
        <NavItem to={PATHS.stats} icon={<BarChart3 />} label={N.stats} active={path.startsWith(PATHS.stats)} />
        <NavItem to={PATHS.contacts} icon={<Users />} label={N.contacts} active={path.startsWith(PATHS.contacts)} />
        <NavItem to={PATHS.brand} icon={<Palette />} label={N.brand} active={path.startsWith(PATHS.brand)} />
        <NavItem to={PATHS.memory} icon={<Brain />} label={N.memory} active={path.startsWith(PATHS.memory)} />
        <NavItem to={PATHS.settingsHome} icon={<Settings />} label={N.settings} active={path.startsWith(PATHS.settingsHome)} />
        {account?.staff && <NavItem to={PATHS.staffInterests} icon={<Inbox />} label={t.staff.nav} active={path === PATHS.staffInterests} />}
      </nav>
      <div className="mt-auto grid gap-3 p-3">
        <ShowcaseEnterButton />
        {account?.demo && !account.showcase && (
          <p className="flex items-center gap-1.5 px-2 text-[11px] text-muted-foreground" title={t.demo.badgeHint} data-testid="demo-badge">
            <FlaskConical className="size-3.5 shrink-0" aria-hidden />
            {t.demo.badge}
          </p>
        )}
        <ExampleDataNotice />
        {quota && (
          <Tip content={t.billing.unitHint}>
            <Link
              to={PATHS.settings("billing")}
              className="grid gap-2 rounded-lg border border-sidebar-border bg-sidebar-active px-3 py-2.5 shadow-xs outline-none transition-colors hover:border-input/50 focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="quota"
            >
              <span className="text-xs leading-snug text-muted-foreground">{fmt(N.quota, { used: num(quota.used), limit: num(quota.limit) })}</span>
              <Progress value={(quota.used / quota.limit) * 100} />
            </Link>
          </Tip>
        )}
        <UserMenu />
      </div>
    </div>
  );
}

// Exported: the welcome screen (client with no connected software) shows it too, to switch to another client.
export function WorkspaceSwitcher() {
  const { account, refresh, bump } = useSession();
  const [adding, setAdding] = React.useState(false);
  const [name, setName] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const canAdd = account?.permissions?.manageClients && account?.organization?.type === "agency";
  const isAgency = account?.organization?.type === "agency";
  const orgs = account?.organizations ?? [];
  const switchTo = async (id: string) => {
    await api.switchWorkspace(id);
    await refresh();
    bump();
    navigate(PATHS.app);
  };
  const switchOrg = async (id: string) => {
    try {
      await api.switchOrganization(id);
      await refresh();
      bump();
      navigate(PATHS.app);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            className="flex w-full items-center gap-2.5 rounded-lg border border-sidebar-border bg-sidebar-active px-2.5 py-2 text-left text-sm shadow-xs outline-none transition-colors hover:border-input/50 focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="workspace-switcher"
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-brand-soft text-xs font-semibold text-brand">
              {(isAgency ? account?.workspace?.name : account?.organization?.name)?.slice(0, 1).toUpperCase()}
            </span>
            <span className="grid min-w-0 flex-1">
              <span className="truncate font-medium">{isAgency ? account?.workspace?.name : account?.organization?.name}</span>
              {isAgency && <span className="truncate text-[11px] text-muted-foreground">{account?.organization?.name}</span>}
            </span>
            <ChevronsUpDown className="size-4 text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[70vh] w-64 overflow-y-auto">
          {isAgency && (
            <>
              <DropdownMenuLabel>{N.switchWorkspace}</DropdownMenuLabel>
              {account?.workspaces?.map((w) => (
                <DropdownMenuItem key={w.id} onSelect={() => void switchTo(w.id)} data-testid="workspace-option">
                  <span className="flex-1 truncate">{w.name}</span>
                  {w.id === account.workspace?.id && <Check />}
                </DropdownMenuItem>
              ))}
            </>
          )}
          {orgs.length > 1 && (
            <>
              {isAgency && <DropdownMenuSeparator />}
              <DropdownMenuLabel>{SH.organizations}</DropdownMenuLabel>
              {orgs.map((o) => (
                <DropdownMenuItem key={o.id} onSelect={() => o.id !== account?.organization?.id && void switchOrg(o.id)} data-testid="organization-option">
                  <Building2 />
                  <span className="flex-1 truncate">{o.name}</span>
                  {o.id === account?.organization?.id && <Check />}
                </DropdownMenuItem>
              ))}
            </>
          )}
          {canAdd && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setAdding(true)}>
                <Plus />
                {N.addClient}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{N.addClient}</DialogTitle>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              setBusy(true);
              try {
                const ws = await api.createClient(name);
                setAdding(false);
                setName("");
                await switchTo(ws.id);
              } catch (err) {
                toast.error((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            <Field label={t.settings.clients.name} htmlFor="client-name">
              <Input id="client-name" required value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </Field>
            <DialogFooter>
              <Button type="submit" loading={busy}>
                {N.addClient}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

// Sign out (user menu, foot of the settings column).
export function useSignOut() {
  const { refresh } = useSession();
  return async () => {
    await api.signOut();
    await refresh();
    navigate(PATHS.login);
  };
}

function UserMenu() {
  const { account } = useSession();
  const signOut = useSignOut();
  const { theme, choice, choices, setTheme } = useTheme();
  const name = account?.user?.name ?? "";
  const legalHref = useLegalHref();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          className="flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="user-menu"
        >
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-brand-soft font-mono text-xs font-medium text-brand">
            {name.slice(0, 1).toUpperCase()}
          </span>
          <span className="grid min-w-0 flex-1">
            <span className="truncate text-sm font-medium">{name}</span>
            <span className="truncate text-[11px] text-muted-foreground">{account?.user?.email}</span>
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-64">
        <DropdownMenuLabel className="flex items-center gap-2">
          {theme === "dark" ? <Moon className="size-3.5" /> : <Sun className="size-3.5" />}
          {N.theme}
        </DropdownMenuLabel>
        {choices.map((c) => (
          <DropdownMenuItem key={c} onSelect={() => setTheme(c)} data-testid={`user-menu-theme-${c}`}>
            <span className="flex-1 pl-5">{N[c]}</span>
            {c === choice && <Check />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="flex items-center gap-2">
          <Globe className="size-3.5" />
          {t.common.language}
        </DropdownMenuLabel>
        {availableLocales.map((l) => (
          <DropdownMenuItem key={l} onSelect={() => void changeLocale(l, true)} data-testid="user-menu-language">
            <span className="flex-1 pl-5">{localeName(l)}</span>
            {l === locale && <Check />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void signOut()}>
          <LogOut />
          {N.logout}
        </DropdownMenuItem>
        {legalHref && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuLabel className="flex items-center gap-2">
              <Scale className="size-3.5" />
              {t.legal.title}
            </DropdownMenuLabel>
            {LEGAL.pages.map((p) => (
              <DropdownMenuItem key={p.key} asChild className="text-xs text-muted-foreground">
                <a href={legalHref(p.key)} hrefLang={LEGAL.hrefLang} target="_blank" rel="noopener noreferrer" data-testid={`user-menu-legal-${p.key}`}>
                  <span className="flex-1 pl-5">{t.legal[p.key]}</span>
                  <ExternalLink className="size-3" />
                </a>
              </DropdownMenuItem>
            ))}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
