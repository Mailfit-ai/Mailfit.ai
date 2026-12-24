import { NO_CAPTURE } from "../../lib/analytics";
import * as React from "react";
import { ArrowUpRight, Lock } from "lucide-react";
import { Badge, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, ErrorState, Select, Skeleton, Tip } from "../ui";
import { graphApi, type ContactCard as Card } from "../../lib/graph-api";
import { Link, PATHS } from "../../lib/router";
import { fmt, formatDate, t } from "../../i18n";

const G = t.graph;
const RESET = "__reset__";

// A contact's card seen from the graph: its traits with their origin, its
// data per source, and its links (each value is a branch of the graph). The full
// detail page is a single page (PATHS.contact), which shows these traits and the emails received.

export function ContactCardDialog({
  target,
  onClose,
  onValue,
}: {
  target: { i?: number; email?: string } | null;
  onClose: () => void;
  onValue: (key: string, index: number) => void;
}) {
  const [card, setCard] = React.useState<Card | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const load = React.useCallback(async () => {
    if (!target) return;
    setError(null);
    try {
      setCard(await graphApi.contact(target));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [target]);
  React.useEffect(() => {
    setCard(null);
    void load();
  }, [load]);
  const fix = async (trait: string, value: string) => {
    if (!card) return;
    await graphApi.setOverride(card.email, trait, value === RESET ? null : value);
    setCard(await graphApi.contact({ email: card.email }));
  };
  return (
    <Dialog open={!!target} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className={`max-h-[88vh] max-w-2xl overflow-y-auto ${NO_CAPTURE}`} data-testid="contact-card">
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{card?.email ?? G.card.title}</DialogTitle>
          <DialogDescription>{card ? fmt(G.updated, { date: formatDate(card.updatedAt) }) : G.card.title}</DialogDescription>
        </DialogHeader>
        {error && <ErrorState message={error} onRetry={() => void load()} retryLabel={t.common.retry} />}
        {!card && !error && <Skeleton className="h-80" />}
        {card && (
          <div className="grid gap-6">
            <section className="grid gap-2">
              <h3 className="text-sm font-semibold">{G.card.traits}</h3>
              <TraitList card={card} onFix={(k, v) => void fix(k, v)} onValue={onValue} />
            </section>
            <section className="grid gap-2">
              <h3 className="text-sm font-semibold">{G.card.fields}</h3>
              <div className="overflow-hidden rounded-xl border">
                {card.raw.map((f) => (
                  <div key={f.name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] items-center gap-3 border-b px-3 py-2 text-sm last:border-0">
                    <span className="flex min-w-0 items-center gap-1.5 truncate text-muted-foreground">
                      {f.label}
                      {f.pii && <Lock className="size-3" aria-label={G.card.personal} />}
                    </span>
                    <span className="flex min-w-0 items-center justify-end gap-2">
                      <span className="truncate text-right">{f.value === null || f.value === undefined ? "" : String(f.value)}</span>
                      {f.sources.length > 0 && <span className="shrink-0 text-[11px] text-muted-foreground">{f.sources.join(", ")}</span>}
                    </span>
                  </div>
                ))}
              </div>
            </section>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-muted-foreground">
                {G.card.sources}
                {t.common.colon}
                {card.sources.join(", ")}
              </p>
              <Button asChild variant="outline" size="sm">
                <Link to={PATHS.contact(card.email)}>
                  {G.card.full}
                  <ArrowUpRight />
                </Link>
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// A contact's traits, with their origin: the graph window and the full detail page.
export function TraitList({
  card,
  onFix,
  onValue,
}: {
  card: Card;
  onFix: (trait: string, value: string) => void;
  onValue?: (key: string, index: number) => void;
}) {
  return (
    <div className="overflow-hidden rounded-xl border">
      {card.traits.map((tr) => (
        <div key={tr.key} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] items-center gap-3 border-b px-3 py-2 text-sm last:border-0">
          <div className="grid min-w-0">
            <span className="truncate">{tr.name}</span>
            <span className="text-[11px] text-muted-foreground">{G.origins[tr.origin]}</span>
          </div>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
            {tr.editable ? (
              <Select
                value={tr.override ? tr.value : ""}
                onValueChange={(v) => onFix(tr.key, v)}
                placeholder={tr.value}
                options={[...tr.options.map((o) => ({ value: o, label: o })), ...(tr.override ? [{ value: RESET, label: G.card.resetFix }] : [])]}
                className="h-8 w-44"
              />
            ) : (
              <Tip content={<span className="whitespace-pre-line">{`${G.card.provenance}${t.common.colon}${tr.provenance}`}</span>}>
                <button
                  type="button"
                  disabled={!onValue || tr.valueIndex === null || !tr.inGraph}
                  onClick={() => tr.valueIndex !== null && onValue?.(tr.key, tr.valueIndex)}
                  className="max-w-full truncate rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors enabled:hover:border-brand/50 enabled:hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:text-muted-foreground"
                >
                  {tr.value}
                </button>
              </Tip>
            )}
            {tr.override && <Badge variant="outline">{tr.override.by ? fmt(G.card.corrected, { by: tr.override.by }) : G.card.correctedAnon}</Badge>}
            {typeof tr.confidence === "number" && tr.confidence < 1 && (
              <span className="text-[11px] tabular-nums text-muted-foreground">{fmt(G.card.confidence, { pct: Math.round(tr.confidence * 100) })}</span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

export const RESET_FIX = RESET;
