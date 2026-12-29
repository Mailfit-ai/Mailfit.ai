import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { eventOptions } from "../web/src/components/event-combobox.js";

// The screens use the controls of web/src/components/ui (Combobox, Select, Checkbox, RadioGroup, Collapsible,
// useConfirm), never the browser's own: they look the same in light and dark and stay inside a dialog.
const NATIVE = [
  { name: "<datalist", re: /<datalist[\s>]/ },
  { name: "<select", re: /<select[\s>]/ },
  { name: "<details", re: /<details[\s>]/ },
  { name: "window.confirm(", re: /window\.confirm\(/ },
  { name: 'type="checkbox"', re: /type="checkbox"/ },
  { name: 'type="radio"', re: /type="radio"/ },
];

const UI = path.join("web", "src", "components", "ui");
const scan = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return p === UI ? [] : scan(p);
    return /\.tsx?$/.test(e.name) ? [p] : [];
  });

describe("interface controls", () => {
  it("no native browser control outside components/ui", () => {
    const found: string[] = [];
    for (const f of scan(path.join("web", "src"))) {
      const src = fs.readFileSync(f, "utf8");
      for (const n of NATIVE) if (n.re.test(src)) found.push(`${f}: ${n.name}`);
    }
    expect(found).toEqual([]);
  });

  it("event names are grouped by source: Stripe, the product, then the API", () => {
    const opts = eventOptions(["order.paid", "mailfit.contact_created", "stripe.invoice.payment_failed", "stripe.customer.created", "order.paid"]);
    expect(opts.map((o) => o.value)).toEqual(["stripe.customer.created", "stripe.invoice.payment_failed", "mailfit.contact_created", "order.paid"]);
    expect(new Set(opts.map((o) => o.group)).size).toBe(3);
    expect(opts.at(-1)!.group).toBe("API");
  });
});
