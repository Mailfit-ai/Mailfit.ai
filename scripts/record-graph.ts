import fs from "node:fs";
import { makeWorld } from "../tests/helpers/world.js";
import { ClaudeCliProvider as RealCli, DemoProvider, RecordingProvider, type AiRequest } from "../server/ai/provider.js";

// Tries the contact graph AI tasks with `claude -p` on the example data and records
// the answers (server/ai/demo/fixtures.json). Usage: tsx scripts/record-graph.ts <step...>
// Steps: state (no AI), traits, text, insights, branches, gender. Each step costs one call (plus retries).

let calls = 0;
class ClaudeCliProvider extends RealCli {
  generate<T>(req: AiRequest<T>) {
    calls++;
    return super.generate(req);
  }
}
process.on("exit", () => console.log(`\nAppels réels : ${calls}`));

const steps = new Set(process.argv.slice(2));
const out = process.env.OUT_DIR ?? "data/essais-ia";
fs.mkdirSync(out, { recursive: true });
const world = await makeWorld({ ai: new DemoProvider() });
const c = world.client();
await c.register("essai@societe-exemple.fr", { name: "Société Exemple" });
await c.ok("POST", "/api/onboarding/example");
const real = () => (process.env.NO_RECORD ? new ClaudeCliProvider() : new RecordingProvider(new ClaudeCliProvider()));
const demo = () => new DemoProvider();
const save = (name: string, v: unknown) => fs.writeFileSync(`${out}/${name}.json`, JSON.stringify(v, null, 2));
const use = (step: string) => (world.services.ai = steps.has(step) ? real() : demo());

const show = (g: any) => {
  console.log(`\n${g.contacts} contacts, relevé ${g.run?.at}`);
  for (const a of g.axes)
    console.log(
      `- ${a.id} ${a.name} [${a.origin}/${a.method}] q=${a.quality.score.toFixed(2)} ${a.quality.flags.join(",")}\n    ${a.values.map((v: any) => `${v.label}=${v.count}`).join(" ; ")}${a.unknown ? ` ; ?=${a.unknown}` : ""}`,
    );
  console.log("\nCroisements :");
  for (const x of g.crossings.slice(0, 15)) console.log(`  ${x.text} (z=${x.z.toFixed(1)})`);
};

if (steps.has("state")) show(await c.ok("GET", "/api/graph"));
if (steps.has("traits") || steps.has("insights") || steps.has("branches") || steps.has("text")) {
  use("traits");
  const r = await c.ok("POST", "/api/graph/traits/propose", { force: true });
  console.log("traits :", r);
  const g = await c.ok("GET", "/api/graph");
  save("graphe", g);
  show(g);
}
if (steps.has("text")) {
  use("text");
  for (const text of (process.env.TRAIT_TEXTS ?? "les gros clients : plus de 1 000 € payés au total, les moyens, les petits").split("|")) {
    const r = await c.call("POST", "/api/graph/traits", { text });
    console.log(r.status, JSON.stringify(r.json));
  }
}
if (steps.has("gender")) {
  use("gender");
  console.log(await c.ok("POST", "/api/graph/gender"));
  const g = await c.ok("GET", "/api/graph");
  console.log(g.axes.find((a: any) => a.key === "b-gender"));
}
if (steps.has("insights")) {
  use("insights");
  const r = await c.ok("POST", "/api/graph/insights/refresh", { force: true });
  save("constats", r);
  console.log(r.status, r.error ?? "");
  for (const it of r.items) console.log(`- ${it.text}\n  (${it.axis} = ${it.value} ; ${it.crossAxis} = ${it.crossValue})`);
}
if (steps.has("branches")) {
  use("branches");
  const brief =
    process.env.BRIEF ??
    "Nous lançons l'export CSV en un clic et l'accès API pour toutes les offres payantes. On veut pousser les comptes en essai à passer à une offre payante et rappeler aux anciens clients ce qui a changé.";
  const r = await c.ok("POST", "/api/graph/branches", { brief });
  save("branches", r);
  console.log(r.mode, r.aiError ?? "");
  for (const o of r.recommended)
    console.log(`+ ${o.name} : ${o.reason}\n    ${o.groups.map((g: any) => `${g.name}=${g.count}`).join(" ; ")} ; autres=${o.others}`);
  for (const o of r.rejected) console.log(`- ${o.name} : ${o.reason}`);
}
await world.close();
