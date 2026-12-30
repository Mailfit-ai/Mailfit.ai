import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn, type ChildProcess } from "node:child_process";
import { generateMasterKey } from "../../server/security/crypto.js";

// The real server started by a test: free port on 127.0.0.1, throwaway keys and database.

const ROOT = path.resolve(import.meta.dirname, "../..");
const tsx = createRequire(import.meta.url).resolve("tsx/cli");

export const startDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "mailfit-start-"));

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function stopServer(server: ChildProcess | null) {
  if (server?.exitCode !== null) return;
  server.kill("SIGTERM");
  await new Promise((r) => server.once("exit", r));
}

// extra: variables of the case.
export function startServer(port: number, dir: string, file: string, extra: Record<string, string>): ChildProcess {
  return spawn(process.execPath, [tsx, "server/index.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      MASTER_KEY: generateMasterKey(),
      BETTER_AUTH_SECRET: crypto.randomBytes(32).toString("hex"),
      API_PORT: String(port),
      PUBLIC_URL: `http://127.0.0.1:${port}`,
      DB_FILE: file,
      OUTBOX_DIR: path.join(dir, "outbox"),
      MEDIA_DIR: path.join(dir, "media"),
      MAILFIT_EDITION: "cloud",
      AI_MODE: "demo",
      STRIPE_SECRET_KEY: "",
      POSTHOG_KEY: "",
      ENRICH_API_KEY: "",
      ...extra,
    },
    stdio: ["ignore", "ignore", "ignore"],
  });
}
