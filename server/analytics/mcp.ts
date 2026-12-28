// MCP server as seen by PostHog ("MCP Analytics", posthog.com/docs/mcp-analytics/installation/typescript):
// instrument() from @posthog/mcp on each server built for a request. Events $mcp_initialize, $mcp_tools_list,
// $mcp_tool_call (name, duration, success or error, announced client), $exception.
// The public contract of the tools does not change: no argument added (context, conversation_id, llm_model removed).
// Arguments: only those in ANALYTICS.mcp.capturedArgs go out in clear (the rest masked). Responses: never.
import { instrument } from "@posthog/mcp";
import { ANALYTICS } from "../../shared/config.js";
import { MASK } from "../../shared/analytics.js";
import { analyticsOptions, mcpAnalyticsClient } from "./index.js";
import { mcpClientOf } from "./api.js";

interface McpCaller {
  keyId: string;
  scopes: readonly string[];
  userId: string;
  orgId: string;
  workspaceId: string;
  plan?: string | null;
}

const KEPT = new Set<string>(ANALYTICS.mcp.capturedArgs);

// Arguments kept only if they are in the list; a kept value that is not simple (object) is masked.
function maskArgs(value: unknown, depth = 0): unknown {
  if (depth > 8 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => maskArgs(v, depth + 1));
  const obj = value as Record<string, unknown>;
  // Envelope of a call ({ name, arguments }): the tool name stays, the arguments are filtered.
  const envelope = "arguments" in obj && typeof obj.name === "string";
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (envelope && k === "arguments") out[k] = maskArgs(v, depth + 1);
    else if (envelope && k === "name") out[k] = v;
    else if (KEPT.has(k) && (v === null || typeof v !== "object" || (Array.isArray(v) && v.every((x) => typeof x !== "object")))) out[k] = v;
    else out[k] = MASK.secret;
  }
  return out;
}

function mcpBeforeSend(event: any) {
  try {
    const p = event?.properties;
    if (!p) return event;
    if (p.$mcp_parameters !== undefined) {
      if (typeof p.$mcp_parameters === "string") {
        try {
          p.$mcp_parameters = JSON.stringify(maskArgs(JSON.parse(p.$mcp_parameters)));
        } catch {
          p.$mcp_parameters = MASK.secret;
        }
      } else p.$mcp_parameters = maskArgs(p.$mcp_parameters);
    }
    // Safety net: no tool response goes out, even if the option were to change.
    delete p.$mcp_response;
    return event;
  } catch {
    return null;
  }
}

// MCP session: the client's session header if it sends one, else the API key and the time (the server is
// stateless: one server per request).
function sessionOf(caller: McpCaller, headers: Headers | undefined): string {
  const h = headers?.get("mcp-session-id");
  if (h) return `${caller.keyId}:${h.slice(0, 120)}`;
  return `${caller.keyId}:${new Date().toISOString().slice(0, 13)}`;
}

export function instrumentMcpServer(server: unknown, caller: McpCaller, headers?: Headers): void {
  const client = mcpAnalyticsClient();
  if (!client) return;
  try {
    const o = analyticsOptions();
    instrument(server, client, {
      context: false,
      enableConversationId: false,
      captureModel: false,
      captureParameters: true,
      captureResponses: false,
      captureErrorMessages: true,
      identify: { distinctId: caller.userId, groups: { [ANALYTICS.groups.organization]: caller.orgId, [ANALYTICS.groups.workspace]: caller.workspaceId } },
      sessionId: () => sessionOf(caller, headers),
      // Stateless server: the client announced at initialize (kept per key) is passed back on each call.
      clientInfo: () => mcpClientOf(caller.keyId),
      eventProperties: () => ({
        api_key_id: caller.keyId,
        scopes: [...caller.scopes],
        plan: caller.plan ?? null,
        channel: "mcp",
        environment: o?.environment ?? null,
      }),
      ...(o?.release ? { serverBuild: o.release } : {}),
      beforeSend: mcpBeforeSend,
    });
  } catch {
    // No measurement rather than a failing tool.
  }
}
