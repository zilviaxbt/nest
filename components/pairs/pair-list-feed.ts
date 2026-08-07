/**
 * Module-level feed stamp for PairList's internal /api/pools fetch
 * (docs/AURORA.md → trust chrome: per-widget data-age ticks).
 *
 * Lives outside PairList.tsx so tick consumers (the My Nest Live DEX Tokens
 * frame) can import the getter statically without pulling the whole table
 * organism into their bundle — PairList itself stays behind next/dynamic.
 */
let pairListLastFetchMs: number | null = null;

/** Called by PairList after each successful payload (even when unchanged). */
export function markPairListFetched(): void {
  pairListLastFetchMs = Date.now();
}

/** Epoch ms of the last successful PairList payload, or null before data. */
export function getPairListLastFetch(): number | null {
  return pairListLastFetchMs;
}
