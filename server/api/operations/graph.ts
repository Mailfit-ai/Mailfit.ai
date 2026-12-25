import { z } from "zod";
import { graphState } from "../../graph/state.js";
import { rankBranches } from "../../graph/branches.js";
import { NO_COST } from "./common.js";
import type { Operation } from "./types.js";

// Public API operations: the contact graph and the ranking of branches.

export const GRAPH_OPERATIONS: Operation[] = [
  {
    id: "getGraph",
    method: "GET",
    path: "/v1/graph",
    scope: "lecture",
    tag: "Graph",
    summary: "Contact graph: axes (traits and their values), crossings and insights.",
    returns: "{ status, contacts, audience, run, axes, crossings, insights, traits }",
    cost: NO_COST,
    run: (ctx) => {
      const g = graphState(ctx);
      return {
        status: g.status,
        contacts: g.contacts,
        audience: g.audience,
        run: g.run,
        axes: g.axes,
        crossings: g.crossings,
        insights: g.insights,
        traits: g.traits.filter((t) => t.inGraph).map((t) => ({ key: t.key, name: t.name, kind: t.kind })),
      };
    },
  },
  {
    id: "rankBranches",
    method: "POST",
    path: "/v1/graph/branches",
    scope: "ecriture",
    tag: "Graph",
    summary: "Ranks the graph branches by which to split a brief, with the reason.",
    description: "useAi: false ranks with rules only, without calling the AI.",
    returns: "Ranked branches (recommended, others, discarded), each with its groups and reason.",
    cost: "No personalization used (one AI call, counted in the monthly cap, unless useAi: false).",
    ai: true,
    body: z.object({
      brief: z.string().min(1).max(8000).describe("What the newsletter announces"),
      useAi: z.boolean().optional().describe("false: rules only, no AI call"),
    }),
    run: (ctx, i) => rankBranches(ctx, i.body.brief, { useAi: i.body.useAi }),
  },
];
