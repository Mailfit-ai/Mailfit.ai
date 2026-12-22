// In-memory fixed-window counter, bounded in size: N events per key and per window.
// Used for the limits that do not go through Better Auth (attempts per email address, routes that call the AI).

export class RateWindow {
  private hits = new Map<string, { count: number; start: number }>();
  constructor(
    private windowMs: number,
    private max: number,
    private maxKeys = 100_000,
  ) {}

  private entry(key: string, now: number) {
    const e = this.hits.get(key);
    if (!e || now - e.start >= this.windowMs) return null;
    return e;
  }

  // Has the number of events in the window reached the maximum?
  blocked(key: string, now = Date.now()): boolean {
    return (this.entry(key, now)?.count ?? 0) >= this.max;
  }

  hit(key: string, now = Date.now()) {
    const e = this.entry(key, now);
    if (e) e.count++;
    else {
      if (this.hits.size >= this.maxKeys) this.prune(now);
      this.hits.set(key, { count: 1, start: now });
    }
  }

  // Checks and counts at once (synchronous: no race between two requests).
  take(key: string, now = Date.now()): boolean {
    if (this.blocked(key, now)) return false;
    this.hit(key, now);
    return true;
  }

  // Gives back an event counted in advance (an attempt that finally evaluated nothing, a successful sign-in).
  release(key: string, now = Date.now()) {
    const e = this.entry(key, now);
    if (e && e.count > 0) e.count--;
  }

  private prune(now: number) {
    for (const [k, e] of this.hits) if (now - e.start >= this.windowMs) this.hits.delete(k);
    // Still full: the oldest keys are removed.
    for (const k of this.hits.keys()) {
      if (this.hits.size < this.maxKeys) break;
      this.hits.delete(k);
    }
  }
}
