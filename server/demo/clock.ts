// Movable clock, to write three months of history through the real services.
// While the demo is being built, `Date` (and so every timestamp in the repository) follows the simulated clock;
// `restore()` brings back the real clock. Never used by the server: only by `npm run demo` and its tests.

const RealDate = Date;

// The real time, even while a simulated clock is installed (the showcase build's lock and its order of creation).
/** @public Used by the showcase of the hosted edition (server/demo/showcase.ts). */
export const realNow = () => RealDate.now();

export interface DemoClock {
  set(at: number | Date): void;
  now(): number;
  restore(): void;
}

export function installClock(start: number | Date): DemoClock {
  let offset = +start - RealDate.now();
  class SimDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as [string | number | Date]));
    }
    static now() {
      return RealDate.now() + offset;
    }
  }
  // Static methods (parse, UTC) stay those of Date.
  globalThis.Date = SimDate as DateConstructor;
  return {
    set(at) {
      offset = +at - RealDate.now();
    },
    now: () => RealDate.now() + offset,
    restore() {
      globalThis.Date = RealDate;
    },
  };
}
