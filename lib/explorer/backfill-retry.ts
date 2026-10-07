/**
 * How long an address page waits before asking again for a backfill the BFF
 * refused with 429 (the per-IP or the shared admission budget was spent; see
 * app/api/explorer/[...path]/route.ts). Polling the status meanwhile would only
 * read "idle" for a job that was never queued, so the page waits and re-POSTs.
 *
 * The wait doubles per refusal from 15s to a 5-minute ceiling, never undercuts
 * a Retry-After given in seconds, and lands up to 20% later at random so pages
 * refused in the same burst do not all come back in the same second.
 *
 * Safe for client + server (no Node/DOM imports).
 */

export const BACKFILL_RETRY_BASE_MS = 15_000;
export const BACKFILL_RETRY_MAX_MS = 5 * 60_000;
const JITTER = 0.2;

/** `attempt` counts refusals so far, starting at 1. */
export function backfillRetryDelayMs(
  attempt: number,
  retryAfter: string | null,
  random: () => number = Math.random,
): number {
  const doublings = Math.max(0, Math.floor(attempt) - 1);
  const backoff = Math.min(BACKFILL_RETRY_MAX_MS, BACKFILL_RETRY_BASE_MS * 2 ** Math.min(doublings, 20));
  const seconds = retryAfter == null || retryAfter.trim() === "" ? Number.NaN : Number(retryAfter);
  const hinted =
    Number.isFinite(seconds) && seconds > 0 ? Math.min(BACKFILL_RETRY_MAX_MS, seconds * 1000) : 0;
  return Math.round(Math.max(backoff, hinted) * (1 + JITTER * random()));
}
