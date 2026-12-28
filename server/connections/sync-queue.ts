import { INTEGRATIONS } from "../../shared/config.js";

// Sync queue, inside this process: at most INTEGRATIONS.parallelSyncs at a time, the
// next ones wait their turn, in order of arrival (the interface says "waiting"). An import of 200,000
// contacts fits in memory; several at the same time on a 2 GB machine do not (benchmark,
// scripts/bench-import.ts). No new service: the queue is in memory; a sync interrupted
// by a restart is resumed by the automatic sync (connection-sync.ts).

export type SyncState = "queued" | "running";

// Requests in progress or waiting, per integration; integrations in progress.
const pending = new Map<string, number>();
const running = new Set<string>();
const waiting: (() => void)[] = [];
let active = 0;

export function syncStateOf(connectionId: string): SyncState | null {
  return running.has(connectionId) ? "running" : pending.get(connectionId) ? "queued" : null;
}

// Gives control back to the event loop: the other requests (health, pages, sends) get through between two batches.
export const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function inSyncQueue<T>(connectionId: string, fn: () => Promise<T>): Promise<T> {
  pending.set(connectionId, (pending.get(connectionId) ?? 0) + 1);
  try {
    if (active >= INTEGRATIONS.parallelSyncs) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    running.add(connectionId);
    try {
      return await fn();
    } finally {
      running.delete(connectionId);
      active--;
      waiting.shift()?.();
    }
  } finally {
    const n = (pending.get(connectionId) ?? 1) - 1;
    if (n > 0) pending.set(connectionId, n);
    else pending.delete(connectionId);
  }
}
