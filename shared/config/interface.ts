import { PRODUCT } from "./product.js";

// Interface only: theme key, timings, newsletter list.

// The landing is a separate site (another repository). The app links to it for "Retour au site" (back to the site)
// and the free plan notice. Local value outside production, public address in production; the environment
// variable LANDING_URL replaces both (server/env.ts).
// Key of the light or dark theme in the browser.
export const THEME_STORAGE_KEY = `${PRODUCT.slug}.theme`;

// Resuming the wait after a page reload while the assistant is working.
export const CHAT_RESUME = { pollMs: 2000, maxWaitMs: 10 * 60_000 } as const;

// Email preview: maximum duration of the loading state, even if an image is late.
export const EMAIL_PREVIEW = { loaderMaxMs: 1500 } as const;

// Interface timings (milliseconds): refresh while something runs, wait before searching while the person types.
export const UI_TIMING = {
  searchDebounceMs: 200,
  tableSearchDebounceMs: 250,
  sendProgressPollMs: 1500,
  graphSyncPollMs: 3000,
  // Back from Stripe: the plan follows the webhook; polled a few times.
  billingReturnPollMs: 2000,
  billingReturnMaxPolls: 15,
  graphFocusDelayMs: 900,
} as const;

// Newsletter list: sorting, filters and search.
export const NEWSLETTER_LIST = {
  sorts: ["updated", "name", "status", "sent"],
  defaultSort: "updated",
  // Grouping of statuses for the list filters.
  filters: {
    draft: ["draft"],
    scheduled: ["scheduled"],
    sending: ["launching", "sending", "awaiting_provider"],
    paused: ["paused"],
    done: ["done"],
    attention: ["attention"],
  } as Record<string, string[]>,
  // A newsletter can be archived when nothing moves any more: draft, sent, to check.
  archivable: ["draft", "done", "attention"],
  searchChars: 120,
} as const;
