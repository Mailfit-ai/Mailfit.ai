// Audience analytics for the public API and the MCP (22/12): authentication refusals, rate-limit refusals, MCP
// tool calls (tool, success or error class, status, duration, plan, MCP client), versions written by the client's
// AI. Never a key, never a contact, never the text of an email: tool names, codes, numbers.
import { apiErrorClass } from "../../shared/analytics.js";
import { ANALYTICS } from "../../shared/config.js";
import type { RateResult } from "../api/http.js";
import type { Ctx } from "../context.js";
import { analyticsEnabled, currentRequest, track, type Who } from "./index.js";

interface Caller {
  ctx: Ctx;
  key?: { id: string };
}

const whoOf = (a: Caller): Who => ({ userId: a.ctx.userId, orgId: a.ctx.orgId, workspaceId: a.ctx.workspace.id });

// Rejected key (/v1 or /mcp): the code only. Nobody is known: anonymous event.
export function trackAuthRefused(reason: string, status: number) {
  if (!analyticsEnabled()) return;
  track("api_auth_refused", { reason, status }, { channel: currentRequest()?.channel });
}

// Rate-limit refusal (429). limiter: "workspace" (requests per minute), "ai", "template_send".
export function trackRateLimited(a: Caller, limiter: "workspace" | "ai" | "template_send", r: RateResult, plan?: string) {
  if (!analyticsEnabled()) return;
  track(
    "api_rate_limited",
    { limiter, limit: r.limit, retry_after: r.resetSeconds, plan: plan ?? currentRequest()?.plan ?? null },
    { ...whoOf(a), channel: currentRequest()?.channel },
  );
}

// ---------- Announced MCP client ----------
// The MCP server is stateless: a client's "initialize" and its tool calls arrive on different requests. The
// announced name and version are kept per API key (bounded memory) and passed back on the following calls.
const clients = new Map<string, { name: string; version: string }>();

export function noteMcpClient(keyId: string, info: unknown) {
  const i = info as { name?: unknown; version?: unknown } | null;
  if (!i || typeof i.name !== "string") return;
  const clean = (v: unknown) =>
    String(v ?? "")
      .replace(/[^\w .@/+:-]/g, "")
      .slice(0, ANALYTICS.mcp.clientChars);
  if (clients.size >= ANALYTICS.mcp.clientsKept && !clients.has(keyId)) clients.delete(clients.keys().next().value!);
  clients.set(keyId, { name: clean(i.name), version: clean(i.version) });
}

export function mcpClientOf(keyId: string): { name: string; version: string } | null {
  return clients.get(keyId) ?? null;
}

// One MCP tool call, successful or not.
export function trackMcpTool(
  a: Caller & { key: { id: string }; meta: { scopes: readonly string[] } },
  e: { tool: string; operation: string | null; scope: string; status: number; code: string | null; ms: number },
) {
  if (!analyticsEnabled()) return;
  const client = mcpClientOf(a.key.id);
  track(
    "mcp_tool_called",
    {
      tool: e.tool,
      operation: e.operation,
      ok: e.status < 400,
      status: e.status,
      error_code: e.status >= 400 ? e.code : null,
      error_class: apiErrorClass(e.status),
      duration_ms: e.ms,
      plan: currentRequest()?.plan ?? null,
      client_name: client?.name ?? null,
      client_version: client?.version ?? null,
      scope: e.scope,
    },
    { ...whoOf(a), channel: "mcp" },
  );
}
