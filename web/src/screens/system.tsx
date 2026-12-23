import * as React from "react";
import { ArrowRight, RotateCw, TriangleAlert } from "lucide-react";
import { Button } from "../components/ui";
import { BrandTile } from "../components/logo";
import { PublicHeading, PublicLayout } from "../components/public-layout";
import { navigate, PATHS } from "../lib/router";
import { useSession } from "../lib/session";
import { cn } from "../lib/utils";
import { t } from "../i18n";

const S = t.system;

// Not found page, in the tone of the landing's: a "404" whose zero is the envelope tile, its
// four versions going off to look for the page and coming back, the "Retour à l'expéditeur" (return to sender) stamp. One button:
// the application home if signed in, the sign-in page otherwise. `inApp`: inside the application shell.
export function NotFoundScreen({ inApp = false }: { inApp?: boolean }) {
  const { account } = useSession();
  const signedIn = inApp || !!account?.authenticated;
  const body = (
    <div className="flex flex-col items-center text-center" data-testid="not-found">
      <ReturnToSender stamp={S.notFoundStamp} />
      <h1 className="mt-12 text-[28px] font-semibold leading-[1.12] tracking-[-0.03em] text-balance sm:text-[32px]">
        <span className="sr-only">{S.notFoundCode}. </span>
        {S.notFoundTitleBefore} <span className="font-serif text-[1.12em] font-normal italic tracking-[-0.01em] text-brand">{S.notFoundTitleAccent}</span>
      </h1>
      <p className="mt-3 text-[15px] leading-relaxed text-muted-foreground text-pretty">{S.notFoundText}</p>
      <Button size="lg" className="mt-7 w-full sm:w-auto" onClick={() => navigate(signedIn ? PATHS.app : PATHS.login)}>
        {signedIn ? S.notFoundHome : t.auth.login}
        <ArrowRight />
      </Button>
    </div>
  );
  if (inApp)
    return (
      <div className="flex min-h-full items-center justify-center px-6 py-16">
        <div className="w-full max-w-[460px]">{body}</div>
      </div>
    );
  return <PublicLayout panel={false}>{body}</PublicLayout>;
}

// The "404": the two 4s frame the brand tile. Version colors: the theme hues.
const FLIGHTS = [
  { dx: -78, dy: -34, rot: -10, tone: "bg-tone-violet" },
  { dx: -32, dy: -68, rot: -5, tone: "bg-tone-blue" },
  { dx: 32, dy: -68, rot: 5, tone: "bg-tone-teal" },
  { dx: 78, dy: -34, rot: 10, tone: "bg-tone-amber" },
] as const;
const DIGIT =
  "bg-gradient-to-b from-foreground to-brand bg-clip-text text-[76px] font-semibold leading-none tracking-[-0.06em] text-transparent sm:text-[96px]";

function ReturnToSender({ stamp }: { stamp: string }) {
  const gradient = `nf-${React.useId().replace(/[^a-zA-Z0-9-]/g, "")}`;
  return (
    <div className="relative flex items-center justify-center gap-1.5 [--reach:0.85] sm:gap-3 sm:[--reach:1]" aria-hidden="true">
      <span className={DIGIT}>4</span>
      <span className="relative mx-1 inline-flex">
        {FLIGHTS.map((f, i) => (
          <span
            key={f.tone}
            className={cn(
              "nf-out absolute left-1/2 top-1/2 z-10 -ml-[10px] -mt-[7px] block h-[14px] w-[20px] rounded-[3px] border border-background motion-reduce:hidden",
              f.tone,
            )}
            style={
              {
                "--dx": `calc(var(--reach) * ${f.dx}px)`,
                "--dy": `calc(var(--reach) * ${f.dy}px)`,
                "--rot": `${f.rot}deg`,
                animationDelay: `${i * 0.06}s`,
              } as React.CSSProperties
            }
          >
            <svg viewBox="0 0 20 14" className="absolute inset-0">
              <path d="m2 2 8 5.6L18 2" fill="none" stroke="var(--night-foreground)" strokeWidth="1.3" strokeLinecap="round" />
            </svg>
          </span>
        ))}
        <span className="relative z-20 flex size-[64px] items-center justify-center rounded-[18px] bg-[image:var(--gradient-tile)] shadow-lg ring-1 ring-inset ring-white/10 sm:size-[80px] sm:rounded-[22px]">
          <svg viewBox="0 0 46 36" fill="none" className="w-[54%]">
            <defs>
              <linearGradient id={gradient} x1="0" y1="0" x2="46" y2="36" gradientUnits="userSpaceOnUse">
                <stop offset="0" style={{ stopColor: "var(--night-foreground)" }} />
                <stop offset="1" style={{ stopColor: "var(--brand-sky)" }} />
              </linearGradient>
            </defs>
            <rect x="3" y="6" width="40" height="27" rx="5" stroke={`url(#${gradient})`} strokeWidth="2.6" />
            <path
              className="nf-flap"
              d="M5 9.5 L21 20.5 L25 20.5 L41 9.5"
              stroke={`url(#${gradient})`}
              strokeWidth="2.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        {/* The stamp, placed askew under the tile. */}
        <span className="absolute inset-x-0 -bottom-5 z-30 flex justify-center">
          <span className="nf-stamp whitespace-nowrap rounded-[6px] border-2 border-dashed border-tone-amber bg-background/90 px-2 py-1 font-mono text-[10.5px] font-medium uppercase leading-none tracking-[0.1em] text-tone-amber-ink">
            {stamp}
          </span>
        </span>
      </span>
      <span className={DIGIT}>4</span>
    </div>
  );
}

// Render error: catches a crashing page, instead of a blank screen.
// Deliberately without any dependency on the session (it may be the cause of the error).
export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    console.error(error);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex min-h-full items-center justify-center bg-background px-5 py-16">
        <div className="w-full max-w-[420px]">
          <p className="mb-4 font-mono text-xs font-medium uppercase tracking-[0.08em] text-destructive">{S.errorCode}</p>
          <PublicHeading icon={<TriangleAlert />} title={S.errorTitle} subtitle={S.errorText} />
          <Button size="lg" className="w-full sm:w-auto" onClick={() => window.location.reload()}>
            <RotateCw />
            {S.reload}
          </Button>
        </div>
      </div>
    );
  }
}

// Loading screen: the brand symbol breathing, in the center.
export function FullPageLoader() {
  return (
    <div className="flex h-full min-h-40 flex-col items-center justify-center gap-4" role="status" aria-live="polite">
      <BrandTile size={44} className="brand-breathe shadow-md" />
      <span className="sr-only">{S.loading}</span>
      <span aria-hidden="true" className="flex gap-1">
        {[0, 1, 2].map((i) => (
          <span key={i} className="brand-breathe size-1.5 rounded-full bg-brand" style={{ animationDelay: `${i * 0.18}s` }} />
        ))}
      </span>
    </div>
  );
}
