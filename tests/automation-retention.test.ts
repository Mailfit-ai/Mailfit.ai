import { afterEach, describe, expect, it } from "vitest";
import { DemoProvider } from "../server/ai/provider.js";
import { automationIdle, tickAutomation } from "../server/automation/engine.js";
import { pruneEvents } from "../server/automation/events.js";
import { AUTOMATION } from "../shared/config.js";
import { makeWorld, type World } from "./helpers/world.js";
import { fixtures } from "./helpers/fixtures.js";

// Event retention (AUTOMATION.events.keepDays): applied by the workflow engine timer, in batches, never on an
// event still waiting to be processed nor on the entry event of a run in progress. Injected clock.

let world: World;
afterEach(async () => {
  await automationIdle();
  await world?.close();
});

const DAY = 86_400_000;
let clock = Date.parse("2026-12-23T10:00:00Z");
const now = () => new Date(clock);
const ago = (days: number) => new Date(clock - days * DAY).toISOString();

function addEvent(id: string, receivedDaysAgo: number, status = "done") {
  const at = ago(receivedDaysAgo);
  world.db.$client
    .prepare(
      `INSERT INTO automation_events (id, workspace_id, name, email, properties, source, occurred_at, received_at, dedup_key, status)
       VALUES (?, 'ws_test', 'signup', 'jeanne@example.com', '{}', 'api', ?, ?, ?, ?)`,
    )
    .run(id, at, at, `key:${id}`, status);
}

function addRun(id: string, eventId: string, status: string) {
  world.db.$client
    .prepare(
      `INSERT INTO workflow_runs (id, workspace_id, workflow_id, revision, email, status, event_id, entered_at)
       VALUES (?, 'ws_test', ?, 1, 'jeanne@example.com', ?, ?, ?)`,
    )
    .run(id, `wf_${id}`, status, eventId, ago(AUTOMATION.events.keepDays + 10));
}

const ids = () => (world.db.$client.prepare("SELECT id FROM automation_events ORDER BY id").all() as { id: string }[]).map((r) => r.id);

async function ready() {
  clock = Date.parse("2026-12-23T10:00:00Z");
  world = await makeWorld({ ai: new DemoProvider(fixtures()), deps: { now } });
}

describe("event retention", () => {
  it("deletes an event older than the duration, keeps a recent one, an unprocessed one and the one of a run in progress", async () => {
    await ready();
    const keep = AUTOMATION.events.keepDays;
    addEvent("e_old", keep + 1);
    addEvent("e_recent", keep - 1);
    addEvent("e_new", keep + 1, "new");
    addEvent("e_running", keep + 5);
    addRun("r_running", "e_running", "running");
    addEvent("e_finished", keep + 5);
    addRun("r_finished", "e_finished", "done");
    expect(pruneEvents(world.services)).toBe(2);
    expect(ids()).toEqual(["e_new", "e_recent", "e_running"]);
  });

  it("goes through the workflow timer, in batches, at most once per interval", async () => {
    await ready();
    const keep = AUTOMATION.events.keepDays;
    const batch = AUTOMATION.events.pruneBatch;
    for (let i = 0; i < batch + 3; i++) addEvent(`e_old_${String(i).padStart(4, "0")}`, keep + 2);
    addEvent("e_recent", 1);
    await tickAutomation(world.services);
    // A full batch: the next tick goes on at once.
    expect(ids().length).toBe(4);
    await tickAutomation(world.services);
    expect(ids()).toEqual(["e_recent"]);
    // Nothing left: no new cleanup before pruneEveryMs, even once an event has become too old.
    clock += 60_000;
    addEvent("e_late", keep + 1);
    await tickAutomation(world.services);
    expect(ids()).toEqual(["e_late", "e_recent"]);
    clock += AUTOMATION.events.pruneEveryMs;
    await tickAutomation(world.services);
    expect(ids()).toEqual(["e_recent"]);
  });
});
