import * as React from "react";
import { Eye, LogOut } from "lucide-react";
import { toast } from "sonner";
import { Button } from "./ui";
import { api, ApiError } from "../lib/api";
import { navigate, PATHS } from "../lib/router";
import { useSession } from "../lib/session";
import { cn } from "../lib/utils";
import * as i18n from "../i18n";
import { fmt, t } from "../i18n";

const S = t.showcase;

// Opening and leaving the shared showcase (server/demo/showcase.ts): one click each way, only this session changes.
function useShowcase() {
  const { refresh, bump } = useSession();
  const [busy, setBusy] = React.useState(false);
  const go = (enter: boolean) => async () => {
    setBusy(true);
    try {
      await (enter ? api.enterShowcase(i18n.locale) : api.exitShowcase());
      await refresh();
      bump();
      navigate(enter ? PATHS.newsletters : PATHS.app);
    } catch (e) {
      // Showcase still being built (first start, new language): said as information, not as an error.
      if (e instanceof ApiError && e.code === "showcaseMissing") toast.info(e.message);
      else toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, enter: go(true), exit: go(false) };
}

// Demo off on the server (/api/meta, showcase false) or still loading: no button.
export function ShowcaseEnterButton({ className }: { className?: string }) {
  const { account, meta } = useSession();
  const { busy, enter } = useShowcase();
  if (!meta?.showcase || account?.showcase) return null;
  return (
    <Button variant="outline" size="sm" className={cn("justify-start", className)} onClick={() => void enter()} loading={busy} data-testid="showcase-enter">
      {!busy && <Eye />}
      {S.enter}
    </Button>
  );
}

// Discreet banner at the top of every screen while the showcase is open.
export function ShowcaseBanner() {
  const { account, meta } = useSession();
  const { busy, exit } = useShowcase();
  if (!account?.showcase || !meta?.showcaseLabel) return null;
  const name = meta.showcaseLabel;
  return (
    <div className="flex items-center gap-x-3 gap-y-2 border-b bg-brand-soft px-4 py-2 text-sm sm:px-6" data-testid="showcase-banner">
      <Eye className="size-4 shrink-0 text-brand" aria-hidden />
      {/* Phone: the short line and the short button, so the banner stays one line high. */}
      <span className="min-w-0 flex-1 text-foreground">
        <span className="sm:hidden">{fmt(S.bannerShort, { name })}</span>
        <span className="hidden sm:inline">{fmt(S.banner, { name })}</span>
      </span>
      <Button size="sm" variant="outline" onClick={() => void exit()} loading={busy} data-testid="showcase-exit">
        {!busy && <LogOut />}
        <span className="sm:hidden">{S.exitShort}</span>
        <span className="hidden sm:inline">{S.exit}</span>
      </Button>
    </div>
  );
}
