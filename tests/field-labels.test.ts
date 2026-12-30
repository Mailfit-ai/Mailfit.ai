import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeWorld, type World } from "./helpers/world.js";
import { attrLabel, setFieldLabelScope } from "../shared/attributes.js";

// A workspace names its own fields (Contacts tab): the name is shown everywhere instead of the technical one,
// without it the technical name is read without its underscores. Only for the workspace that gave it.

let w: World;
beforeAll(async () => {
  w = await makeWorld();
}, 120_000);
afterAll(async () => {
  await w?.close();
});

describe("names given to the fields", () => {
  it("are saved per workspace, given back with the account, and cleared by an empty name", async () => {
    const a = w.client();
    await a.register("lea@example.com", { name: "Atelier Léa" });
    await a.ok("POST", "/api/onboarding/example");
    expect((await a.ok("GET", "/api/account")).fieldLabels).toEqual({});
    const { dictionary } = await a.ok("GET", "/api/knowledge");
    const field = (dictionary as { name: string }[])[0].name;
    const set = await a.ok("PUT", `/api/contacts/fields/${field}/label`, { label: "  campagnes en cours\n" });
    expect(set.labels).toEqual({ [field]: "campagnes en cours" });
    expect((await a.ok("GET", "/api/account")).fieldLabels).toEqual({ [field]: "campagnes en cours" });

    const b = w.client();
    await b.register("hugo@example.com", { name: "Studio Hugo" });
    expect((await b.ok("GET", "/api/account")).fieldLabels).toEqual({});

    expect((await a.put("/api/contacts/fields/bad name!/label", { label: "x" })).status).toBe(404);
    // A name the contacts do not carry is not a field of the workspace.
    expect((await a.put("/api/contacts/fields/not_a_field/label", { label: "x" })).status).toBe(404);
    await a.ok("PUT", `/api/contacts/fields/${field}/label`, { label: "" });
    expect((await a.ok("GET", "/api/account")).fieldLabels).toEqual({});
  });

  it("come before every other label, the technical name read without underscores otherwise", () => {
    expect(attrLabel("running_campaigns")).toBe("running campaigns");
    setFieldLabelScope(() => ({ running_campaigns: "campagnes en cours", plan: "forfait" }));
    try {
      expect(attrLabel("running_campaigns")).toBe("campagnes en cours");
      expect(attrLabel("plan")).toBe("forfait");
    } finally {
      setFieldLabelScope(() => ({}));
    }
  });
});
