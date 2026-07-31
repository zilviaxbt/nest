import type { Swap } from "../types";

/**
 * True when `a` executed before `b` on chain: block number, then log index.
 *
 * Flush batches arrive in COMPLETION order (LogPoller dispatches with
 * mapWithConcurrency at concurrency 16), so array position says nothing about
 * execution order — every open/close/first/last selection over a batch must go
 * through an explicit comparison like this one.
 */
export function chainBefore(a: Swap, b: Swap): boolean {
  return a.block !== b.block ? a.block < b.block : a.logIndex < b.logIndex;
}
