import { call, type Invitation } from "./api";
import type { Plan } from "../../../shared/config";

// Calls for accounts, plan, clients, invitations and the newsletter list.

export interface PlanOverview {
  plan: string;
  quota: { plan: string; limit: number; used: number; remaining: number; month: string };
  history: { month: string; used: number }[];
  perWorkspace: { workspaceId: string; used: number }[];
  plans: Plan[];
  pending: { id: string; toPlan: string; fromPlan: string; createdAt: string } | null;
  requests: { id: string; fromPlan: string; toPlan: string; status: string; createdAt: string }[];
}

export interface InvitationPublic {
  email: string;
  role: string;
  organization: string;
  expired: boolean;
}

export const accountApi = {
  prefs: () => call<{ locale: string; saved: boolean }>("GET", "/account/prefs"),
  setLocale: (locale: string) => call<{ locale: string }>("PATCH", "/account/prefs", { locale }),
  changeEmail: (newEmail: string) => call("POST", "/account/email", { newEmail }),
  changePassword: (currentPassword: string, newPassword: string) => call("POST", "/account/password", { currentPassword, newPassword }),
  plan: () => call<PlanOverview>("GET", "/account/plan"),
  requestPlan: (plan: string) => call("POST", "/account/plan-request", { plan }),
  cancelPlanRequest: () => call("DELETE", "/account/plan-request"),
  exportUrl: "/api/account/export",
  deleteClient: (id: string, confirmName: string) => call("DELETE", `/clients/${id}`, { confirmName }),
  resendInvitation: (id: string) => call<Invitation>("POST", `/team/invitations/${id}/resend`, {}),
  invite: (body: { email: string; role: string; workspaceId?: string | null }) =>
    call<Invitation & { resent: boolean; replaced: boolean }>("POST", "/team/invitations", body),
  invitation: (id: string) => call<InvitationPublic>("GET", `/invitations/${id}`),
  archived: () => call<string[]>("GET", "/newsletters-archived"),
  archive: (id: string, archived: boolean) => call("POST", `/newsletters/${id}/archive`, { archived }),
  duplicate: (id: string) => call<{ id: string; name: string }>("POST", `/newsletters/${id}/duplicate`, {}),
  addExclusions: (kind: string, values: string[], reason: string) => call<{ added: number; skipped: number }>("POST", "/exclusions", { kind, values, reason }),
  resendVerification: (email: string, callbackURL: string) => call("POST", "/auth/send-verification-email", { email, callbackURL }),
  signUp: (body: { name: string; email: string; password: string; callbackURL: string; lang?: string; organizationName?: string; invitationId?: string }) =>
    call("POST", "/auth/sign-up/email", body),
};
