import * as React from "react";
import { ArrowLeft, Ban, Briefcase, Building2, CreditCard, KeyRound, LogOut, Plug, Send, Sparkles, Tags, User, Users } from "lucide-react";
import { Button } from "../components/ui";
import { useSignOut } from "../components/app-shell";
import { IntegrationsTab } from "./integrations-settings";
import { SendingTab } from "./sending-settings";
import { BillingSection, OrganizationSection, ProfileSection } from "./settings-account";
import { ClientsTab } from "./settings-clients";
import { ExclusionsTab } from "./settings-exclusions";
import { TeamTab } from "./settings-team";
// API and MCP: the API keys and the MCP server.
import { ApiTab } from "./api-settings";
// Unsubscribe categories.
import { CategoriesTab } from "./categories-settings";
// Local edition: the installation's own AI and enrichment key.
import { AiTab } from "./instance-settings";
import { useEditionAllows } from "../lib/edition";
import { Link, navigate, PATHS, useLocation } from "../lib/router";
import { useSession } from "../lib/session";
import { cn } from "../lib/utils";
import { t } from "../i18n";

// Settings: a column of sections on the left (one address per section), the open section on the right. On a phone,
// the column alone at /reglages, then the section with a way back. The two groups: the account (person, organization,
// team, plan), then the workspace (tools, sending, data, API, AI).

const S = t.settings;

type SectionId = keyof typeof S.tabs;

const SECTIONS: { id: SectionId; icon: React.ReactNode; Content: () => React.ReactNode }[][] = [
  [
    { id: "profile", icon: <User />, Content: ProfileSection },
    { id: "organization", icon: <Building2 />, Content: OrganizationSection },
    { id: "team", icon: <Users />, Content: TeamTab },
    { id: "clients", icon: <Briefcase />, Content: ClientsTab },
    { id: "billing", icon: <CreditCard />, Content: BillingSection },
  ],
  [
    { id: "integrations", icon: <Plug />, Content: IntegrationsTab },
    { id: "sending", icon: <Send />, Content: SendingTab },
    { id: "categories", icon: <Tags />, Content: CategoriesTab },
    { id: "exclusions", icon: <Ban />, Content: ExclusionsTab },
    { id: "api", icon: <KeyRound />, Content: ApiTab },
    { id: "ai", icon: <Sparkles />, Content: AiTab },
  ],
];

// The sections of this edition and this person: the rules of each section are unchanged.
function useSections() {
  const { account } = useSession();
  const allows = useEditionAllows();
  const shown: Partial<Record<SectionId, boolean>> = {
    clients: account?.organization?.type === "agency",
    team: allows("teamInvitations"),
    billing: allows("billing") || allows("personalizationLimits"),
    ai: allows("userAiSettings"),
  };
  return SECTIONS.map((group) => group.filter((x) => shown[x.id] ?? true)).filter((group) => group.length);
}

export function SettingsScreen({ tab }: { tab: string | null }) {
  const groups = useSections();
  const { query } = useLocation();
  const { meta } = useSession();
  const all = groups.flat();
  // Former address "account" (plan, profile): the plan where it is shown, the profile after an address change.
  const billing = all.some((x) => x.id === "billing");
  // Decided once the edition is known (/api/meta): before, no section depending on it is listed.
  const alias = tab === "account" && meta ? (query.has("email") || !billing ? "profile" : "billing") : null;
  React.useEffect(() => {
    if (alias) navigate(`${PATHS.settings(alias)}${window.location.search}`, { replace: true });
  }, [alias]);
  const current = all.find((x) => x.id === (alias ?? tab)) ?? (tab ? all[0] : null);
  // A computer shows the first section beside the column; a phone shows the column alone.
  const shown = current ?? all[0];
  return (
    <div className="flex min-h-full flex-col md:h-full md:flex-row" data-testid="settings">
      <nav
        aria-label={S.title}
        className={cn(
          "flex shrink-0 flex-col gap-1 border-sidebar-border bg-background px-3 py-5 md:w-64 md:overflow-y-auto md:border-r md:py-6",
          current ? "hidden md:flex" : "flex min-h-full md:min-h-0",
        )}
        data-testid="settings-nav"
      >
        <div className="mb-3 flex items-center gap-2 px-1">
          <Button variant="ghost" size="icon" asChild>
            <Link to={PATHS.newsletters} aria-label={t.common.back}>
              <ArrowLeft />
            </Link>
          </Button>
          <h1 className="text-xl font-semibold tracking-tight">{S.title}</h1>
        </div>
        {groups.map((group, i) => (
          <div key={i} className={cn("grid gap-0.5", i > 0 && "mt-2 border-t border-sidebar-border pt-3")}>
            {group.map((x) => (
              <SectionLink key={x.id} id={x.id} icon={x.icon} active={x.id === shown.id ? (current ? "page" : "beside") : null} />
            ))}
          </div>
        ))}
        <SignOutButton />
      </nav>
      <section className={cn("min-w-0 flex-1 md:overflow-y-auto", !current && "hidden md:block")} aria-labelledby="settings-section-title">
        <div className="mx-auto grid max-w-4xl gap-6 px-4 py-6 sm:px-8 sm:py-8">
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="icon" className="md:hidden" asChild>
              <Link to={PATHS.settingsHome} aria-label={S.title} data-testid="settings-back">
                <ArrowLeft />
              </Link>
            </Button>
            <h2 id="settings-section-title" className="text-xl font-semibold tracking-tight">
              {S.tabs[shown.id]}
            </h2>
          </div>
          <shown.Content />
        </div>
      </section>
    </div>
  );
}

// active "beside": the section shown next to the column on a computer at /reglages (a phone shows the column alone).
function SectionLink({ id, icon, active }: { id: SectionId; icon: React.ReactNode; active: "page" | "beside" | null }) {
  return (
    <Link
      to={PATHS.settings(id)}
      aria-current={active === "page" ? "page" : undefined}
      className={cn(
        "flex items-center gap-3 rounded-md px-3 py-2.5 text-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring md:py-2 [&_svg]:size-4 [&_svg]:shrink-0",
        active === "page" && "bg-brand-soft font-medium text-brand hover:bg-brand-soft hover:text-brand",
        active === "beside" && "md:bg-brand-soft md:font-medium md:text-brand md:hover:bg-brand-soft md:hover:text-brand",
      )}
      data-testid={`settings-${id}`}
    >
      {icon}
      {S.tabs[id]}
    </Link>
  );
}

function SignOutButton() {
  const signOut = useSignOut();
  return (
    <div className="mt-auto pt-6">
      <Button variant="outline" className="w-full" onClick={() => void signOut()} data-testid="settings-sign-out">
        <LogOut />
        {t.nav.logout}
      </Button>
    </div>
  );
}
