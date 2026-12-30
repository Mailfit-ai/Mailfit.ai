import * as React from "react";
import { Toaster } from "sonner";
import { SessionProvider, useSession, useTheme } from "./lib/session";
import { match, navigate, PATHS, useLocation } from "./lib/router";
import { UnitEmailScreen, UnitEmailsScreen } from "./screens/unit-emails";
import { WorkflowsScreen } from "./screens/workflows";
import { api } from "./lib/api";
import { AppShell } from "./components/app-shell";
import { PaidFeature } from "./components/paid-feature";
import { ForgotScreen, InvitationScreen, LoginScreen, ResetScreen, SignupScreen } from "./screens/auth";
import { OnboardingScreen } from "./screens/onboarding";
import { ArrivalScreen } from "./screens/arrival";
import { NewslettersScreen } from "./screens/newsletters";
import { EditorScreen } from "./screens/editor";
import { StatsScreen } from "./screens/stats";
import { ContactsScreen } from "./screens/contacts";
import { ContactDetailScreen } from "./screens/contact-detail";
import { BrandScreen } from "./screens/brand";
import { MemoryScreen } from "./screens/memory";
import { SettingsScreen } from "./screens/settings";
import { ErrorBoundary, FullPageLoader, NotFoundScreen } from "./screens/system";
import { StaffInterestsScreen } from "./screens/staff";

// The workflow canvas is loaded only when a workflow is opened.
const WorkflowScreen = React.lazy(() => import("./screens/workflow-editor").then((m) => ({ default: m.WorkflowScreen })));

export function App() {
  const { theme } = useTheme();
  return (
    <SessionProvider>
      <ErrorBoundary>
        <Router />
      </ErrorBoundary>
      <Toaster position="bottom-right" theme={theme} richColors />
    </SessionProvider>
  );
}

function Redirect({ to }: { to: string }) {
  React.useEffect(() => {
    navigate(to, { replace: true });
  }, [to]);
  return <FullPageLoader />;
}

function Router() {
  const { path } = useLocation();
  const { account } = useSession();

  // Public pages.
  if (path === PATHS.login) return <LoginScreen />;
  if (path === PATHS.signup) return <SignupScreen />;
  if (path === PATHS.forgot) return <ForgotScreen />;
  if (path === PATHS.reset) return <ResetScreen />;
  const inv = match(`${PATHS.invitation}/:id`, path);
  if (inv) return <InvitationScreen id={inv.id} />;

  if (!account) return <FullPageLoader />;
  if (path === "/" || path === "") return <Redirect to={account.authenticated ? PATHS.app : PATHS.login} />;
  if (!path.startsWith(PATHS.app)) return <NotFoundScreen />;
  if (!account.authenticated) return <Redirect to={`${PATHS.login}?suite=${encodeURIComponent(path)}`} />;
  if (!account.organization) return <Redirect to={`${PATHS.signup}?etape=organisation`} />;

  if (path === PATHS.onboarding) return <OnboardingScreen />;
  if (path === PATHS.arrival) return <ArrivalScreen />;
  return (
    <AppShell>
      <AppRoutes path={path} />
    </AppShell>
  );
}

function AppRoutes({ path }: { path: string }) {
  if (path === PATHS.app || path === `${PATHS.app}/`) return <Home />;
  if (path === PATHS.newsletters) return <NewslettersScreen />;
  const nl = match(`${PATHS.newsletters}/:id`, path);
  if (nl) return <EditorScreen key={nl.id} id={nl.id} />;
  if (path === PATHS.stats) return <StatsScreen />;
  const st = match(`${PATHS.stats}/:id`, path);
  if (st) return <StatsScreen id={st.id} />;
  if (path === PATHS.contacts) return <ContactsScreen />;
  // A contact's detail page.
  if (path === PATHS.contactDetail) return <ContactDetailScreen />;
  if (path === PATHS.brand) return <BrandScreen />;
  if (path === PATHS.memory) return <MemoryScreen />;
  // Address before the screen was renamed: links of alert emails already sent.
  if (path.startsWith(PATHS.unitEmailsBefore)) return <Redirect to={path.replace(PATHS.unitEmailsBefore, PATHS.unitEmails)} />;
  if (path === PATHS.workflows)
    return (
      <AutomationGate>
        <WorkflowsScreen />
      </AutomationGate>
    );
  const wf = match(`${PATHS.workflows}/:id`, path);
  if (wf)
    return (
      <AutomationGate>
        <React.Suspense fallback={<FullPageLoader />}>
          <WorkflowScreen key={wf.id} id={wf.id} />
        </React.Suspense>
      </AutomationGate>
    );
  if (path === PATHS.unitEmails)
    return (
      <AutomationGate>
        <UnitEmailsScreen />
      </AutomationGate>
    );
  const ue = match(`${PATHS.unitEmails}/:id`, path);
  if (ue)
    return (
      <AutomationGate>
        <UnitEmailScreen key={ue.id} id={ue.id} />
      </AutomationGate>
    );
  // Reserved for the product team; for a client, the page does not exist.
  if (path === PATHS.staffInterests) return <StaffGate />;
  // /app/reglages alone: the column of sections (a phone), the first section beside it (a computer).
  if (path === PATHS.settingsHome || path === `${PATHS.settingsHome}/`) return <SettingsScreen tab={null} />;
  const settings = match(`${PATHS.settingsHome}/:tab`, path);
  if (settings) return <SettingsScreen tab={settings.tab} />;
  return <NotFoundScreen inApp />;
}

// Workflows and transactional emails: in the paid plans (FEATURES.automation).
function AutomationGate({ children }: { children: React.ReactNode }) {
  const { account } = useSession();
  if (!account) return null;
  return account.features?.includes("automation") ? <>{children}</> : <PaidFeature />;
}

function StaffGate() {
  const { account } = useSession();
  return account?.staff ? <StaffInterestsScreen /> : <NotFoundScreen inApp />;
}

// Home: with no newsletter software connected, the two-step welcome; otherwise the list.
function Home() {
  React.useEffect(() => {
    void api.connections("platform").then((list) => navigate(list.length ? PATHS.newsletters : PATHS.onboarding, { replace: true }));
  }, []);
  return <FullPageLoader />;
}
