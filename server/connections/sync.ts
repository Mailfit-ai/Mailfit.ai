import { INTEGRATIONS } from "../../shared/config.js";
import { systemContext } from "../accounts/service.js";
import type { Services } from "../context.js";
import { dueForAutoSync, syncConnection } from "./service.js";

// Automatic sync of the integrations in service. A key revoked at the provider is
// seen here (integration in error, scheduled sends paused with the reason), without the client opening the screen.
// One integration at a time, to spare the providers' rate limits (and the sync-queue.ts queue).
// A first sync interrupted by a restart is resumed here (dueForAutoSync).

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;

export async function runAutoSync(s: Services): Promise<number> {
  if (running) return 0;
  running = true;
  let n = 0;
  try {
    for (const c of dueForAutoSync(s.db, s.deps.now())) {
      const ctx = systemContext(s, c.workspaceId, "system");
      if (!ctx) continue;
      await syncConnection(ctx, c.id, "auto").catch((e) => console.error("Synchronisation automatique :", (e as Error).message));
      n++;
    }
  } finally {
    running = false;
  }
  return n;
}

export function startConnectionSync(s: Services) {
  if (timer) return;
  timer = setInterval(() => void runAutoSync(s), INTEGRATIONS.autoSyncPollMs);
  timer.unref?.();
  // Recovery after a restart: an interrupted first sync starts again without waiting for the next round.
  setTimeout(() => void runAutoSync(s), INTEGRATIONS.resumeDelayMs).unref?.();
}
