import { afterAll, beforeAll, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { setShowcaseContent } from "../server/demo/showcase.js";
import { readShowcase, setShowcaseOn } from "../server/env.js";
import { SHOWCASE } from "../shared/config.js";

// An installation without a showcase (server/demo/showcase.ts, no hosted.ts): it is off, even with the setting on.

let w: World;

beforeAll(async () => {
  setShowcaseOn(true);
  w = await makeWorld();
  setShowcaseContent(null);
});
afterAll(async () => {
  await w?.close();
});

it("reads the setting: off unless on, an unknown value refused", () => {
  expect(readShowcase({})).toBe(false);
  expect(readShowcase({ [SHOWCASE.toggle.env]: "" })).toBe(false);
  expect(readShowcase({ [SHOWCASE.toggle.env]: "off" })).toBe(false);
  expect(readShowcase({ [SHOWCASE.toggle.env]: "on" })).toBe(true);
  expect(() => readShowcase({ [SHOWCASE.toggle.env]: "yes" })).toThrow(SHOWCASE.toggle.env);
});

it("shows no button, refuses to open one, and leaves the account as it was", async () => {
  expect(await w.client().ok("GET", "/api/meta")).toMatchObject({ showcase: false, showcaseLabel: null });
  const c = w.client();
  const me = await c.register("lea@example.com", { name: "Atelier Léa" });
  const open = await c.call("POST", "/api/showcase/enter", { locale: "en-US" });
  expect([open.status, open.json.code]).toEqual([404, "notFound"]);
  await c.ok("POST", "/api/showcase/exit", {});
  const account = await c.ok("GET", "/api/account");
  expect(account.showcase).toBeFalsy();
  expect(account.organization.id).toBe(me.organization.id);
});
