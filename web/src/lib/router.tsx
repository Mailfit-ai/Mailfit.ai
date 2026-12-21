import * as React from "react";
import { AUTOMATION, ROUTES, STAFF } from "../../../shared/config";

// Minimal path-based router (history API). All the interface addresses are here.
export const PATHS = {
  ...ROUTES,
  onboarding: `${ROUTES.app}/bienvenue`,
  // End of the welcome flow: what the AI understood about the contacts (shown once).
  arrival: `${ROUTES.app}/bienvenue/arrivee`,
  newsletters: `${ROUTES.app}/newsletters`,
  newsletter: (id: string) => `${ROUTES.app}/newsletters/${id}`,
  stats: `${ROUTES.app}/statistiques`,
  statsOf: (id: string) => `${ROUTES.app}/statistiques/${id}`,
  contacts: `${ROUTES.app}/contacts`,
  // A contact's detail page (emails received and why).
  contact: (email: string) => `${ROUTES.app}/contacts/fiche?email=${encodeURIComponent(email)}`,
  contactDetail: `${ROUTES.app}/contacts/fiche`,
  // The graph opened on a lever's axis.
  leverInGraph: (leverId: string) => `${ROUTES.app}/contacts?onglet=graphe&levier=${encodeURIComponent(leverId)}`,
  brand: `${ROUTES.app}/marque`,
  memory: `${ROUTES.app}/memoire`,
  // Settings: the column of sections (alone on a phone), and one address per section.
  settingsHome: `${ROUTES.app}/reglages`,
  settings: (tab = "integrations") => `${ROUTES.app}/reglages/${tab}`,
  // Workflows and transactional emails ("automation" feature).
  unitEmails: `${ROUTES.app}${AUTOMATION.paths.unitEmails}`,
  unitEmailsBefore: `${ROUTES.app}${AUTOMATION.paths.unitEmailsBefore}`,
  unitEmail: (id: string) => `${ROUTES.app}${AUTOMATION.paths.unitEmails}/${id}`,
  workflows: `${ROUTES.app}${AUTOMATION.paths.workflows}`,
  workflow: (id: string) => `${ROUTES.app}${AUTOMATION.paths.workflows}/${id}`,
  // Product team screen (ADMIN_EMAILS).
  staffInterests: STAFF.screenPath(ROUTES.app),
} as const;

const listeners = new Set<() => void>();

export function navigate(to: string, opts: { replace?: boolean } = {}) {
  if (to === window.location.pathname + window.location.search) return;
  if (opts.replace) window.history.replaceState(null, "", to);
  else window.history.pushState(null, "", to);
  listeners.forEach((l) => l());
  window.scrollTo(0, 0);
}

function subscribe(l: () => void) {
  listeners.add(l);
  window.addEventListener("popstate", l);
  return () => {
    listeners.delete(l);
    window.removeEventListener("popstate", l);
  };
}

export function useLocation() {
  const path = React.useSyncExternalStore(subscribe, () => window.location.pathname);
  const search = React.useSyncExternalStore(subscribe, () => window.location.search);
  return { path, query: new URLSearchParams(search) };
}

// Simple matching: "/app/newsletters/:id".
export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const a = path.split("/").filter(Boolean);
  if (p.length !== a.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) params[p[i].slice(1)] = decodeURIComponent(a[i]);
    else if (p[i] !== a[i]) return null;
  }
  return params;
}

export function Link({ to, className, children, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }) {
  return (
    <a
      href={to}
      className={className}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        navigate(to);
      }}
      {...rest}
    >
      {children}
    </a>
  );
}
