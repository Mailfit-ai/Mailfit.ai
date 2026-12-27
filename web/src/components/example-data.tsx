import * as React from "react";
import { FlaskConical } from "lucide-react";
import { toast } from "sonner";
import { Button } from "./ui";
import { useConfirm } from "./confirm";
import { api, type ExampleDataPlan } from "../lib/api";
import { navigate, PATHS } from "../lib/router";
import { useSession } from "../lib/session";
import { fmt, num, t } from "../i18n";

// Example data in the workspace: notice in the sidebar and "Retirer" (remove) button (roles that manage
// integrations). The confirmation says what goes and what stays; then the workspace starts again from the home screen.
export function ExampleDataNotice() {
  const { account, refresh, bump } = useSession();
  const confirm = useConfirm();
  const [busy, setBusy] = React.useState(false);
  if (!account?.exampleRemovable) return null;
  const E = t.exampleData;
  const canRemove = !!account.permissions?.manageIntegrations;

  const open = async () => {
    setBusy(true);
    let plan: ExampleDataPlan;
    try {
      plan = await api.exampleData();
    } catch (e) {
      toast.error((e as Error).message);
      return;
    } finally {
      setBusy(false);
    }
    const lines = [
      plan.connections > 0 && fmt(E.lineConnections, { n: num(plan.connections) }),
      plan.contacts > 0 && fmt(E.lineContacts, { n: num(plan.contacts) }),
      plan.newsletters > 0 && fmt(E.lineNewsletters, { n: num(plan.newsletters) }),
      E.lineDerived,
    ].filter(Boolean) as string[];
    const done = await confirm.ask({
      title: E.confirmTitle,
      description: (
        <div className="grid gap-3 text-sm" data-testid="example-remove-details">
          <div className="grid gap-1">
            <span className="font-medium text-foreground">{E.removed}</span>
            <ul className="list-disc pl-5">
              {lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          </div>
          <div className="grid gap-1">
            <span className="font-medium text-foreground">{E.kept}</span>
            <p>{E.keptList}</p>
          </div>
        </div>
      ),
      confirmLabel: E.confirm,
      destructive: true,
      action: () => api.removeExampleData(),
    });
    if (done === null) return;
    toast.success(E.done);
    await refresh();
    bump();
    navigate(PATHS.app);
  };

  return (
    <div className="grid gap-1.5 rounded-lg border border-sidebar-border px-3 py-2.5" data-testid="example-data-notice">
      {confirm.element}
      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground" title={E.hint}>
        <FlaskConical className="size-3.5 shrink-0" aria-hidden />
        {E.badge}
      </p>
      {canRemove && (
        <Button size="sm" variant="outline" className="w-full" onClick={() => void open()} loading={busy} data-testid="example-remove">
          {E.remove}
        </Button>
      )}
    </div>
  );
}
