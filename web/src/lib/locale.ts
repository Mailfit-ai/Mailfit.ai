import * as React from "react";
import { toast } from "sonner";
import { accountApi } from "./account-api";
import { chosenLocale, locale, onLocaleChange, rememberLocale, setLocale, t, urlLocale } from "../i18n";
import { localeOf, type Locale } from "../../../shared/config";

// The language follows the account preference. On the first sign-in, the language from the public site, from the
// public pages' selector or from the browser becomes the preference; after that, the saved preference wins,
// except against a ?lang= in the URL: requested on purpose, it becomes the preference (like the selector).

let synced = false;

export function useLocaleSync(authenticated: boolean | undefined) {
  React.useEffect(() => {
    if (!authenticated || synced) return;
    synced = true;
    void accountApi
      .prefs()
      .then(async (p) => {
        if (!p.saved || (urlLocale && urlLocale !== localeOf(p.locale))) {
          await accountApi.setLocale(urlLocale ?? chosenLocale);
          return;
        }
        const saved = localeOf(p.locale);
        if (saved && saved !== locale) {
          rememberLocale(saved);
          await setLocale(saved);
        }
      })
      .catch(() => undefined);
  }, [authenticated]);
}

// Displayed language, to re-render the application when it changes.
export function useLocale(): Locale {
  return React.useSyncExternalStore(onLocaleChange, () => locale);
}

// Choice in the selector: saved on the account (if signed in) and in the browser, applied right away.
export async function changeLocale(l: Locale, authenticated: boolean) {
  if (l === locale) return;
  try {
    if (authenticated) await accountApi.setLocale(l);
    rememberLocale(l);
    await setLocale(l);
    toast.success(t.shell.languageSaved);
  } catch (e) {
    toast.error((e as Error).message);
  }
}
