import * as React from "react";
import { ArrowLeft, Check, LogOut } from "lucide-react";
import { Logo } from "./logo";
import { BrandBeacon, SendField } from "./brand-visuals";
import { Eyebrow } from "./ui";
import { LocaleSwitcher, ThemeToggle } from "./locale-switcher";
import { LegalFooterLinks } from "./legal-links";
import { useSession } from "../lib/session";
import { Link, navigate, PATHS } from "../lib/router";
import { api } from "../lib/api";
import { useEditionAllows } from "../lib/edition";
import { cn } from "../lib/utils";
import { locale, t } from "../i18n";
import { publicSiteUrl } from "../../../shared/locales";

const A = t.auth;

// Layout of pages outside the application (sign-in, sign-up, password, invitation,
// organization, errors): the form on the left, the brand panel on the right from 1024 px.
// Below 1024 px, the form alone, with a discreet brand halo at the top.
// When signed in (organization step, invitation, welcome), the header offers to sign out
// instead of going back to the site.
export function LogoutButton({ className, next = PATHS.login }: { className?: string; next?: string }) {
  const { account, refresh } = useSession();
  if (!account?.authenticated) return null;
  return (
    <button
      type="button"
      className={cn(
        "inline-flex min-h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      data-testid="public-logout"
      onClick={async () => {
        await api.signOut().catch(() => undefined);
        await refresh();
        navigate(next);
      }}
    >
      <LogOut className="size-4" />
      <span className="max-w-[40vw] truncate">{t.nav.logout}</span>
    </button>
  );
}

export function PublicLayout({ children, panel = true }: { children: React.ReactNode; panel?: boolean }) {
  const { meta, account } = useSession();
  const allows = useEditionAllows();
  return (
    <div className={cn("relative flex min-h-full bg-background", panel && "lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]")}>
      <div className="relative flex min-h-full min-w-0 flex-1 flex-col overflow-hidden">
        {/* Brand halo, decorative */}
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-x-0 top-0 h-72 bg-[radial-gradient(60%_100%_at_50%_0%,var(--brand-soft)_0%,transparent_100%)] opacity-80",
            panel && "lg:hidden",
          )}
        />
        <header className="relative flex items-center justify-between gap-4 px-5 pt-5 sm:px-8 sm:pt-6">
          <Link
            to={PATHS.login}
            className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-4 focus-visible:ring-offset-background"
          >
            <Logo />
          </Link>
          {account?.authenticated ? (
            <LogoutButton />
          ) : (
            meta &&
            allows("publicSite") && (
              <a
                href={publicSiteUrl(meta.landingUrl, locale)}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-sm text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ArrowLeft className="size-4" />
                {A.backToSite}
              </a>
            )
          )}
        </header>
        <main className="relative flex flex-1 items-center justify-center px-5 py-10 sm:px-8 sm:py-14">
          <div className="w-full max-w-[420px]">{children}</div>
        </main>
        <footer className="relative flex flex-wrap items-center justify-between gap-2 px-3 pb-4 sm:px-6">
          <LocaleSwitcher />
          <LegalFooterLinks className="order-last w-full sm:order-none sm:w-auto" />
          <ThemeToggle />
        </footer>
      </div>
      {panel && <BrandPanel />}
    </div>
  );
}

// Brand panel: the landing's night, the envelope field, the animated symbol
// and what the product does. Always dark, whatever the theme.
function BrandPanel() {
  return (
    <aside
      className="relative m-3 ml-0 hidden overflow-hidden rounded-[28px] bg-[image:var(--gradient-night-deep)] text-night-foreground lg:flex"
      aria-label={A.panelEyebrow}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-[radial-gradient(42%_34%_at_50%_30%,rgb(59_130_246/0.38)_0%,transparent_100%)]"
      />
      <SendField className="absolute inset-0 h-full w-full" originX={0.5} originY={0.3} clearRadius={0.16} />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[62%] bg-gradient-to-t from-night from-35% via-night/85 to-transparent"
      />
      <div className="relative flex w-full flex-col items-center justify-between gap-10 px-10 py-14 xl:px-16">
        <div className="flex flex-1 items-center justify-center pt-4">
          <BrandBeacon />
        </div>
        <div className="flex w-full max-w-[34rem] flex-col items-start gap-5">
          <Eyebrow tone="night">{A.panelEyebrow}</Eyebrow>
          <p className="text-[clamp(30px,3vw,42px)] font-medium leading-[1.08] tracking-[-0.035em] text-balance">
            {A.panelTitleBefore} <span className="font-serif text-[1.1em] font-normal italic tracking-[-0.01em] text-brand-sky">{A.panelTitleAccent}</span>{" "}
            {A.panelTitleAfter}
          </p>
          <p className="max-w-[30rem] text-[15px] leading-relaxed text-night-body text-pretty">{A.panelText}</p>
          <ul className="grid w-full gap-x-6 gap-y-3 pt-2 xl:grid-cols-2">
            {A.panelPoints.map((p) => (
              <li key={p} className="flex items-start gap-2.5 text-sm leading-snug text-white/90">
                <span className="mt-px inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-white/10 text-brand-sky">
                  <Check className="size-3" strokeWidth={2.4} />
                </span>
                {p}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </aside>
  );
}

// Header of a page outside the application: title and supporting sentence.
export function PublicHeading({ title, subtitle, icon }: { title: React.ReactNode; subtitle?: React.ReactNode; icon?: React.ReactNode }) {
  return (
    <div className="mb-8 grid gap-2">
      {icon && (
        <div className="mb-3 flex size-11 items-center justify-center rounded-xl border border-brand/15 bg-brand-soft text-brand shadow-xs [&_svg]:size-5">
          {icon}
        </div>
      )}
      <h1 className="text-[28px] font-semibold leading-[1.15] tracking-[-0.03em] text-balance">{title}</h1>
      {subtitle && <p className="text-[15px] leading-relaxed text-muted-foreground text-pretty">{subtitle}</p>}
    </div>
  );
}

// Form footer line: "Pas encore de compte ? Créer un compte" (No account yet? Create an account).
export function PublicSwitch({ children }: { children: React.ReactNode }) {
  return <p className="mt-8 border-t pt-6 text-center text-sm text-muted-foreground">{children}</p>;
}

export const publicLinkClass =
  "font-medium text-brand underline-offset-4 outline-none hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring";
