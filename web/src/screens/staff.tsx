import { Download, Inbox } from "lucide-react";
import { Badge, Button, Card, CardContent, EmptyState, ErrorState, PageHeader, Skeleton, Table, TBody, TD, TH, THead, TR } from "../components/ui";
import { ProviderMark } from "../components/provider-mark";
import { api } from "../lib/api";
import { useData } from "../lib/session";
import { fmt, formatDate, num, t } from "../i18n";
import { PLANS, STAFF } from "../../../shared/config";

function planLabel(id: string) {
  const plan = PLANS.find((p) => p.id === id);
  if (!plan) return id;
  return plan.free ? t.billing.free : fmt(t.billing.planName, { n: num(plan.personalizationsPerMonth) });
}

// Product team screen (ADMIN_EMAILS). Integration requests per tool, sorted
// by count. A client does not see the link and the API answers "not found".
const S = t.staff;

export function StaffInterestsScreen() {
  const board = useData(() => api.adminInterests());
  const data = board.data;
  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-8 sm:px-8">
      <PageHeader
        title={S.title}
        description={data ? fmt(S.summary, { total: num(data.total), tools: num(data.providers.length) }) : undefined}
        actions={
          data && data.total > 0 ? (
            <Button variant="outline" asChild>
              <a href={`${STAFF.api}.csv`} download={STAFF.csvName} data-testid="staff-csv">
                <Download />
                {S.csv}
              </a>
            </Button>
          ) : undefined
        }
      />
      {board.error && <ErrorState message={board.error} onRetry={() => void board.reload()} retryLabel={t.common.retry} />}
      {!data && !board.error && <Skeleton className="h-64 w-full" />}
      {data && data.total === 0 && <EmptyState icon={<Inbox />} title={S.empty} />}
      {data && data.total > 0 && (
        <div className="grid gap-6">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4" data-testid="staff-counts">
            {data.providers.map((g) => (
              <Card key={g.provider}>
                <CardContent className="flex items-center gap-3 p-4">
                  <ProviderMark id={g.provider} />
                  <div className="grid min-w-0 gap-0.5">
                    <span className="truncate font-medium">{g.name}</span>
                    <span className="text-xs text-muted-foreground">{fmt(S.last, { date: formatDate(g.last, false) })}</span>
                  </div>
                  <span className="ml-auto text-2xl font-semibold tabular-nums tracking-[-0.02em]">{num(g.count)}</span>
                </CardContent>
              </Card>
            ))}
          </div>
          <Card>
            <Table data-testid="staff-table">
              <THead>
                <TR>
                  <TH>{S.colTool}</TH>
                  <TH>{S.colDate}</TH>
                  <TH>{S.colWorkspace}</TH>
                  <TH>{S.colPlan}</TH>
                  <TH>{S.colVolume}</TH>
                  <TH>{S.colEmail}</TH>
                </TR>
              </THead>
              <TBody>
                {data.providers.flatMap((g) =>
                  g.rows.map((r, i) => (
                    <TR key={`${g.provider}-${i}`}>
                      <TD className="font-medium">
                        {r.name}
                        {r.note && <span className="block text-xs font-normal text-muted-foreground">{r.note}</span>}
                      </TD>
                      <TD className="whitespace-nowrap tabular-nums">{formatDate(r.createdAt)}</TD>
                      <TD>
                        {r.workspace ?? S.none}
                        {r.org && r.org !== r.workspace && <span className="block text-xs text-muted-foreground">{r.org}</span>}
                      </TD>
                      <TD>
                        <Badge variant={PLANS.find((p) => p.id === r.plan)?.free ? "secondary" : "brand"}>{planLabel(r.plan)}</Badge>
                      </TD>
                      <TD className="text-muted-foreground">{r.volume ? (t.integrations.interest.volumes[r.volume] ?? r.volume) : S.none}</TD>
                      <TD className="text-muted-foreground">{r.email ?? S.none}</TD>
                    </TR>
                  )),
                )}
              </TBody>
            </Table>
          </Card>
        </div>
      )}
    </div>
  );
}
