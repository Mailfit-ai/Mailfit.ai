import * as React from "react";
import { api, type Account, type Meta } from "./api";
import { THEME_STORAGE_KEY } from "../../../shared/config";
import { setExampleScope, setFieldLabelScope } from "../../../shared/attributes";
import { identify, startAnalytics } from "./analytics";

// Account, organization, active workspace and meta (integration catalog, AI mode) for the whole interface.

interface SessionValue {
  account: Account | null;
  meta: Meta | null;
  refresh: () => Promise<Account>;
  // Incremented on every workspace change: screens reload their data.
  version: number;
  bump: () => void;
}

const SessionContext = React.createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: React.ReactNode }) {
  const [account, setAccount] = React.useState<Account | null>(null);
  const [meta, setMeta] = React.useState<Meta | null>(null);
  const [version, setVersion] = React.useState(0);
  const refresh = React.useCallback(async () => {
    const a = await api.account();
    // Before rendering: the example data field labels apply to this account.
    setExampleScope(() => !!a.exampleData);
    const labels = a.fieldLabels ?? {};
    setFieldLabelScope(() => labels);
    setAccount(a);
    // Audience measurement: the signed-in person, their organization and their workspace (nothing without a PostHog key).
    if (a.authenticated && a.user)
      identify({ user: a.user, organization: a.organization, workspace: a.workspace, role: a.role ?? null, plan: a.quota?.plan ?? null });
    return a;
  }, []);
  React.useEffect(() => {
    void refresh();
    void api.meta().then((m) => {
      setMeta(m);
      startAnalytics(m.analytics);
    });
  }, [refresh]);
  const bump = React.useCallback(() => setVersion((v) => v + 1), []);
  return <SessionContext.Provider value={{ account, meta, refresh, version, bump }}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const v = React.useContext(SessionContext);
  if (!v) throw new Error("SessionProvider manquant");
  return v;
}

// Loads a piece of data, with loading and error states; reloads when the workspace changes.
export function useData<T>(load: () => Promise<T>, deps: React.DependencyList = []) {
  const { version } = useSession();
  const [data, setData] = React.useState<T | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const reload = React.useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await load());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version, ...deps]);
  React.useEffect(() => {
    void reload();
  }, [reload]);
  return { data, error, loading, reload, setData };
}

// Theme: light, dark or the computer's (default), kept in the browser, shared by the whole
// interface. Set before the first render by web/public/theme-init.js.
const THEME_KEY = THEME_STORAGE_KEY;
const THEME_CHOICES = ["light", "dark", "system"] as const;
type ThemeChoice = (typeof THEME_CHOICES)[number];
const themeListeners = new Set<() => void>();
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const stored = localStorage.getItem(THEME_KEY) as ThemeChoice | null;
let currentChoice: ThemeChoice = stored && THEME_CHOICES.includes(stored) ? stored : "system";
const resolve = (): "light" | "dark" => (currentChoice === "system" ? (systemDark.matches ? "dark" : "light") : currentChoice);
let currentTheme = resolve();

function applyTheme() {
  currentTheme = resolve();
  document.documentElement.classList.toggle("dark", currentTheme === "dark");
  themeListeners.forEach((l) => l());
}
systemDark.addEventListener("change", applyTheme);

function setThemeGlobal(choice: ThemeChoice) {
  currentChoice = choice;
  localStorage.setItem(THEME_KEY, choice);
  applyTheme();
}

function subscribeTheme(l: () => void) {
  themeListeners.add(l);
  return () => themeListeners.delete(l);
}

export function useTheme() {
  const theme = React.useSyncExternalStore(subscribeTheme, () => currentTheme);
  const choice = React.useSyncExternalStore(subscribeTheme, () => currentChoice);
  return { theme, choice, choices: THEME_CHOICES, setTheme: setThemeGlobal };
}
