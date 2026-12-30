import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { freePort, sleep, startDir, startServer, stopServer } from "./helpers/server.js";

// The real server, started on an empty database: it answers within seconds, and starts nothing beside it.

const dir = startDir();
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("starting the server", () => {
  it("with the demo off (the default), builds nothing: no builder process, no lock, no demo organization", async () => {
    const port = await freePort();
    const file = path.join(dir, "off.sqlite");
    const off = startServer(port, dir, file, { MAILFIT_DEMO: "" });
    try {
      const t0 = Date.now();
      let meta: { showcase?: boolean } | null = null;
      while (!meta) {
        expect(Date.now() - t0, "health check answered").toBeLessThan(15_000);
        const res = await fetch(`http://127.0.0.1:${port}/api/meta`).catch(() => null);
        meta = res?.ok ? await res.json() : null;
        if (!meta) await sleep(100);
      }
      expect(meta.showcase).toBe(false);
      // Long enough for a builder to have taken its lock and written its first organization.
      await sleep(4000);
      const db = new Database(file, { readonly: true });
      expect(db.prepare("SELECT COUNT(*) AS n FROM showcase_build_lock").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT COUNT(*) AS n FROM demo_orgs").get()).toEqual({ n: 0 });
      db.close();
      // tsx runs the server in a child process; the server itself starts none.
      const children = (pid: number) => execSync(`pgrep -P ${pid} || true`, { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
      const servers = children(off.pid!);
      expect(servers).toHaveLength(1);
      // On a cold cache tsx keeps its esbuild service running: it is not one of ours.
      const command = (pid: number) => execSync(`ps -o command= -p ${pid} || true`, { encoding: "utf8" });
      expect(children(servers[0]).filter((pid) => !command(pid).includes("esbuild"))).toEqual([]);
    } finally {
      await stopServer(off);
    }
  }, 60_000);
});
