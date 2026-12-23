import fs from "node:fs";
import { makeWorld } from "../tests/helpers/world.js";
import { ClaudeCliProvider as RealCli, DemoProvider, RecordingProvider, type AiRequest, type ChatRequest } from "../server/ai/provider.js";

// Counts each real call (retries included).
let calls = 0;
class ClaudeCliProvider extends RealCli {
  generate<T>(req: AiRequest<T>) {
    calls++;
    return super.generate(req);
  }
  chat(req: ChatRequest) {
    calls++;
    return super.chat(req);
  }
}
process.on("exit", () => console.log(`\nAppels réels : ${calls}`));

// Tries the account intelligence tasks with `claude -p` on the example data and records
// the answers (server/ai/demo/fixtures.json). Usage: tsx scripts/record-intelligence.ts <step...>
// Steps: map, lever, chat. Each step costs one or two calls.

const steps = new Set(process.argv.slice(2));
const out = process.env.OUT_DIR ?? "data/essais-ia";
fs.mkdirSync(out, { recursive: true });
const world = await makeWorld({ ai: new DemoProvider() });
const c = world.client();
await c.register("essai@societe-exemple.fr", { name: "Société Exemple" });
await c.ok("POST", "/api/onboarding/example");
world.services.ai = process.env.NO_RECORD ? new ClaudeCliProvider() : new RecordingProvider(new ClaudeCliProvider());
const save = (name: string, v: unknown) => fs.writeFileSync(`${out}/${name}.json`, JSON.stringify(v, null, 2));

if (steps.has("map")) {
  const map = await c.ok("POST", "/api/data-map/refresh", { force: true });
  save("carte", map);
  console.log(map.status, map.error ?? "", map.overview);
  for (const l of map.levers)
    console.log(
      `- ${l.name} [${l.confidence}] ${Math.round(l.coverage * 100)} % : ${l.description}\n  ${l.groups.map((g: any) => `${g.name} = ${g.count}`).join(" ; ")}\n  ${l.ambiguities.map((a: any) => a.question).join(" | ")}`,
    );
}
if (steps.has("lever")) {
  for (const text of (process.env.LEVER_TEXTS ?? "les clients qui paient plus de 500 € au total").split("|")) {
    const r = await c.call("POST", "/api/levers", { text });
    save(`levier-${text.slice(0, 20).replace(/\W+/g, "-")}`, r.json);
    console.log(r.status, JSON.stringify(r.json, null, 1).slice(0, 1500));
  }
}
if (steps.has("site")) {
  const r = await c.call("POST", "/api/brand/site", { url: process.env.SITE_URL ?? "https://example.com" });
  save("site", r.json);
  console.log(r.status, JSON.stringify(r.json?.site ?? r.json), "\n", JSON.stringify(r.json?.proposal?.profile ?? {}, null, 1).slice(0, 2500));
}
if (steps.has("chat")) {
  // Full journey: brief in two languages, answers, writing, then an off-topic question.
  world.services.ai = new DemoProvider();
  await c.ok("POST", "/api/brand/proposal/accept");
  await c.ok("POST", "/api/memory", { kind: "fact", text: "Les modèles partagés sont inclus dans toutes les offres, Essentiel compris." });
  world.services.ai = process.env.NO_RECORD ? new ClaudeCliProvider() : new RecordingProvider(new ClaudeCliProvider());
  const nl = await c.ok("POST", "/api/newsletters", { name: "Nouveautés de décembre" });
  const turns = (
    process.env.TURNS ??
    "Je veux annoncer nos deux nouveautés de décembre : les modèles partagés entre collègues et l'export CSV en un clic. Lien : https://example.com/nouveautes. Une version en anglais pour les anglophones.|Pour les anciens abonnés, on ne fait aucune offre. Écris les versions.|Au fait, quelle est la capitale de l'Australie ?"
  ).split("|");
  for (const text of turns) {
    const msgs = await c.ok("POST", `/api/newsletters/${nl.id}/messages`, { text });
    const last = msgs.at(-1);
    console.log(`\n>>> ${text}\n<<< ${last.text}\n    ${last.actions.map((a: any) => `${a.tool}:${a.ok ? "ok" : `refusé ${a.error}`}`).join(" | ")}`);
  }
  const versions = await c.ok("GET", `/api/newsletters/${nl.id}/versions`);
  save("versions", versions);
  for (const v of versions.items ?? versions) {
    const ct = v.content ?? v.version?.content;
    if (!ct) continue;
    console.log(
      `\n=== ${v.cohort?.name}\nObjet : ${ct.subject}\n${ct.greeting ?? ""}\n${ct.blocks.map((b: any) => [b.title, b.text, ...(b.items ?? [])].filter(Boolean).join(" / ")).join("\n")}\n${ct.signOff ?? ""}`,
    );
  }
}
await world.close();
