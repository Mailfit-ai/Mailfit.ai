import { Check, Globe, Moon, Sun } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "./ui";
import { useSession, useTheme } from "../lib/session";
import { changeLocale } from "../lib/locale";
import { cn } from "../lib/utils";
import { availableLocales, locale, localeName, t } from "../i18n";

// Language selector: one entry per dictionary in i18n/ (only French for now). The choice is
// saved on the account and in the browser (lib/locale.ts).
export function LocaleSwitcher({ className }: { className?: string }) {
  const { account } = useSession();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4",
          className,
        )}
        data-testid="locale-switcher"
      >
        <Globe />
        <span className="sr-only">{t.common.language}</span>
        {localeName(locale)}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-40">
        <DropdownMenuLabel>{t.common.language}</DropdownMenuLabel>
        {availableLocales.map((l) => (
          <DropdownMenuItem key={l} onSelect={() => void changeLocale(l, !!account?.authenticated)} data-testid={`locale-${l}`}>
            <span className="flex-1">{localeName(l)}</span>
            {l === locale && <Check className="text-brand!" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Light / dark button of pages outside the application.
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      onClick={() => setTheme(next)}
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-md px-2 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4",
        className,
      )}
      data-testid="theme-toggle"
    >
      {theme === "dark" ? <Sun /> : <Moon />}
      {next === "dark" ? t.nav.dark : t.nav.light}
    </button>
  );
}
