import * as React from "react";
import { Link2, Plus, RotateCw, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import {
  Checkbox,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  ErrorState,
  Field,
  Input,
  Select,
  Skeleton,
} from "../components/ui";
import { useConfirm } from "../components/confirm";
import { api, type Invitation, type TeamMember } from "../lib/api";
import { accountApi } from "../lib/account-api";
import { useData, useSession } from "../lib/session";
import { fmt, formatDate, t } from "../i18n";
import type { Role } from "../../../shared/config";
import { CopyIconButton } from "../components/copy";

// Settings > Team: members, invitations and workspace access.

const S = t.settings;
const I = t.invite;

const errorOf = (e: unknown) => (e as Error).message;

function CopyLink({ link }: { link: string }) {
  return (
    <div className="flex items-center gap-2">
      <Input
        readOnly
        value={link}
        className="min-w-0 font-mono text-xs"
        aria-label={S.team.inviteLink}
        onFocus={(e) => e.target.select()}
        data-testid="invite-link"
      />
      <CopyIconButton text={link} tolerant variant="outline" className="shrink-0" />
    </div>
  );
}

export function TeamTab() {
  const { account, refresh, meta } = useSession();
  // MAIL_DRIVER=off, or no email service (journal): the invitation only goes through the link to copy.
  const linkOnly = meta?.productEmail === false || !!meta?.mailJournal;
  const team = useData(() => api.team());
  const clients = useData(() => (account?.organization?.type === "agency" ? api.clients() : Promise.resolve([])));
  const confirm = useConfirm();
  const [inviteOpen, setInviteOpen] = React.useState(false);
  const [created, setCreated] = React.useState<(Invitation & { resent?: boolean; replaced?: boolean }) | null>(null);
  const [editing, setEditing] = React.useState<TeamMember | null>(null);
  const isAgency = account?.organization?.type === "agency";
  const canManage = !!account?.permissions?.manageTeam;
  const canRoles = !!account?.permissions?.manageOrganization;
  const nameOf = (id: string) => clients.data?.find((c) => c.id === id)?.name ?? "";
  if (team.error) return <ErrorState message={team.error} onRetry={() => void team.reload()} retryLabel={t.common.retry} />;
  if (!team.data) return <Skeleton className="h-60" />;
  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">{S.team.title}</h2>
        {canManage && (
          <Button onClick={() => setInviteOpen(true)} data-testid="invite-open">
            <Plus />
            {S.team.invite}
          </Button>
        )}
      </div>
      <ul className="divide-y rounded-xl border bg-card" data-testid="team-list" aria-label={t.team.member}>
        {team.data.members.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
            <div className="grid min-w-0 flex-1 basis-48">
              <span className="truncate font-medium">
                {m.name} {m.you && <span className="text-xs font-normal text-muted-foreground">({S.team.you})</span>}
              </span>
              <span className="truncate text-xs text-muted-foreground">{m.email}</span>
            </div>
            {isAgency && (
              <div className="min-w-0 basis-40 text-sm text-muted-foreground">
                {m.workspaceIds === null ? (
                  S.team.allClients
                ) : canManage ? (
                  <button
                    className="max-w-full truncate rounded-sm text-left underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    onClick={() => setEditing(m)}
                    aria-label={`${S.team.chooseClients}${t.common.colon}${m.name}`}
                  >
                    {m.workspaceIds.map(nameOf).filter(Boolean).join(", ") || t.common.none}
                  </button>
                ) : (
                  m.workspaceIds.map(nameOf).filter(Boolean).join(", ") || t.common.none
                )}
              </div>
            )}
            <div className="flex items-center gap-1">
              {canRoles && !m.you && m.role !== "owner" ? (
                <Select
                  className="h-9 w-40"
                  aria-label={`${S.team.role}${t.common.colon}${m.name}`}
                  value={m.role}
                  onValueChange={async (role) => {
                    try {
                      await api.updateMember(m.id, { role: role as Role });
                      toast.success(t.team.roleSaved);
                      await team.reload();
                    } catch (e) {
                      toast.error(errorOf(e));
                    }
                  }}
                  options={(["admin", "member"] as const).map((r) => ({ value: r, label: S.roles[r] }))}
                />
              ) : (
                <Badge variant={m.role === "owner" ? "default" : "secondary"}>{S.roles[m.role]}</Badge>
              )}
              {canManage && !m.you && m.role !== "owner" && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`${S.team.remove}${t.common.colon}${m.name}`}
                  onClick={() =>
                    void confirm
                      .ask({
                        title: fmt(t.team.removeTitle, { name: m.name }),
                        description: fmt(t.team.removeText, { name: m.name, org: account?.organization?.name ?? "" }),
                        confirmLabel: S.team.remove,
                        destructive: true,
                        action: () => api.removeMember(m.id),
                      })
                      .then((ok) => {
                        if (ok !== null) void team.reload();
                      })
                  }
                >
                  <Trash2 />
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {team.data.invitations.length > 0 && (
        <section className="grid gap-3" data-testid="pending-invitations">
          <h3 className="text-sm font-medium">{S.team.pending}</h3>
          {team.data.invitations.map((i) => (
            <Card key={i.id} className="grid gap-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="grid min-w-0">
                  <span className="truncate text-sm font-medium">{i.email}</span>
                  <span className="text-xs text-muted-foreground">
                    {S.roles[i.role]}
                    {i.workspaceId && ` · ${nameOf(i.workspaceId)}`} · {fmt(I.expires, { date: formatDate(i.expiresAt, false) })}
                  </span>
                </div>
                <div className="flex gap-1">
                  {!linkOnly && (
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="invite-resend"
                      onClick={async () => {
                        try {
                          await accountApi.resendInvitation(i.id);
                          toast.success(fmt(I.resent, { email: i.email }));
                          await team.reload();
                        } catch (e) {
                          toast.error(errorOf(e));
                        }
                      }}
                    >
                      <RotateCw />
                      {I.resend}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`${I.cancel}${t.common.colon}${i.email}`}
                    onClick={() =>
                      void confirm
                        .ask({
                          title: fmt(I.cancelTitle, { email: i.email }),
                          description: I.cancelText,
                          confirmLabel: I.cancel,
                          cancelLabel: I.keep,
                          destructive: true,
                          action: () => api.cancelInvitation(i.id),
                        })
                        .then((ok) => {
                          if (ok !== null) void team.reload();
                        })
                    }
                  >
                    <X />
                  </Button>
                </div>
              </div>
              <CopyLink link={i.link} />
            </Card>
          ))}
        </section>
      )}
      <InviteDialog
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        isAgency={isAgency}
        canAdmin={canRoles}
        clients={clients.data ?? []}
        defaultWorkspace={account?.workspace?.id ?? ""}
        onCreated={async (inv) => {
          setCreated(inv);
          await team.reload();
          await refresh();
        }}
      />
      <Dialog open={!!created} onOpenChange={(o) => !o && setCreated(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{created?.resent ? fmt(I.resent, { email: created.email }) : S.team.inviteLink}</DialogTitle>
            <DialogDescription>
              {created && (created.replaced ? fmt(I.replaced, { email: created.email }) : fmt(linkOnly ? I.linkOnly : I.emailSent, { email: created.email }))}{" "}
              {created && fmt(I.expires, { date: formatDate(created.expiresAt, false) })}
            </DialogDescription>
          </DialogHeader>
          {created && <CopyLink link={created.link} />}
        </DialogContent>
      </Dialog>
      <AccessDialog
        member={editing}
        clients={clients.data ?? []}
        onOpenChange={(o) => !o && setEditing(null)}
        onSaved={async () => {
          setEditing(null);
          toast.success(t.team.accessSaved);
          await team.reload();
        }}
      />
      {confirm.element}
    </div>
  );
}

function InviteDialog({
  open,
  onOpenChange,
  isAgency,
  canAdmin,
  clients,
  defaultWorkspace,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  isAgency: boolean;
  canAdmin: boolean;
  clients: { id: string; name: string }[];
  defaultWorkspace: string;
  onCreated: (i: Invitation & { resent?: boolean; replaced?: boolean }) => Promise<void>;
}) {
  const [email, setEmail] = React.useState("");
  const [role, setRole] = React.useState<Role>("member");
  const [workspaceId, setWorkspaceId] = React.useState(defaultWorkspace);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (open) {
      setEmail("");
      setRole("member");
      setWorkspaceId(defaultWorkspace);
      setError(null);
    }
  }, [open, defaultWorkspace]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{S.team.inviteTitle}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError(null);
            try {
              const inv = await accountApi.invite({ email: email.trim(), role, workspaceId: isAgency && role === "member" ? workspaceId : null });
              onOpenChange(false);
              await onCreated(inv);
            } catch (err) {
              setError(errorOf(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          <Field label={S.team.email} htmlFor="inv-email" error={error ?? undefined}>
            <Input id="inv-email" type="email" autoComplete="off" required value={email} onChange={(e) => setEmail(e.target.value)} />
          </Field>
          <Field label={S.team.role}>
            <Select
              value={role}
              aria-label={S.team.role}
              onValueChange={(v) => setRole(v as Role)}
              options={(canAdmin ? (["member", "admin"] as const) : (["member"] as const)).map((r) => ({ value: r, label: S.roles[r] }))}
            />
          </Field>
          {isAgency && role === "member" && clients.length > 0 && (
            <Field label={S.team.access}>
              <Select
                value={workspaceId}
                aria-label={S.team.access}
                onValueChange={setWorkspaceId}
                options={clients.map((c) => ({ value: c.id, label: c.name }))}
              />
            </Field>
          )}
          <DialogFooter>
            <Button type="submit" loading={busy} data-testid="invite-submit">
              <Link2 />
              {S.team.invite}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function AccessDialog({
  member,
  clients,
  onOpenChange,
  onSaved,
}: {
  member: TeamMember | null;
  clients: { id: string; name: string }[];
  onOpenChange: (o: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const [selected, setSelected] = React.useState<string[]>([]);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    setSelected(member?.workspaceIds ?? []);
  }, [member]);
  return (
    <Dialog open={!!member} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{S.team.chooseClients}</DialogTitle>
          <DialogDescription>{member?.name}</DialogDescription>
        </DialogHeader>
        <div className="grid max-h-[50vh] gap-2 overflow-y-auto">
          {clients.map((c) => (
            <label key={c.id} className="flex min-h-11 items-center gap-2.5 rounded-md border px-3 py-2 text-sm">
              <Checkbox
                checked={selected.includes(c.id)}
                onCheckedChange={(on) => setSelected((s) => (on === true ? [...s, c.id] : s.filter((x) => x !== c.id)))}
              />
              {c.name}
            </label>
          ))}
        </div>
        <DialogFooter>
          <Button
            loading={busy}
            onClick={async () => {
              if (!member) return;
              setBusy(true);
              try {
                await api.updateMember(member.id, { workspaceIds: selected });
                await onSaved();
              } catch (e) {
                toast.error(errorOf(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {t.common.save}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------- Clients (agency) ----------
