import { configDefaults, defineConfig } from "vitest/config";

// The agents' worktrees (.claude/worktrees) have their own tests: they do not count here.
export default defineConfig({
  // Timeout per test: 20 s, because tests that set up a full workspace exceed the default 5 s when the whole suite
  // runs in parallel.
  // Edition: the suite runs the hosted edition (cloud) unless MAILFIT_EDITION says otherwise; the self-hosted edition's
  // tests switch to it themselves (tests/edition-*.test.ts).
  test: {
    exclude: [...configDefaults.exclude, ".claude/**"],
    setupFiles: ["tests/helpers/setup.ts"],
    testTimeout: 20_000,
    env: { MAILFIT_EDITION: process.env.MAILFIT_EDITION || "cloud" },
  },
});
