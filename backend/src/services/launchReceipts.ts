/**
 * Launch detection receipts (mandate #5, docs/proposals/mandate-5-launch-nft-advantages.md)
 * — the automatedTrader.ts / deployerScore.ts pattern: every threshold in one
 * module, published to the UI verbatim, and never a number we cannot prove.
 *
 * `first_seen_ms` is stamped by OUR writer the moment a launch row is first
 * inserted. Detection latency is that instant minus the block's timestamp:
 * chain → our database, nothing else. Three rules keep it honest:
 *
 * - **Never backfilled.** Rows written before the column existed have no
 *   stamp and show nothing. A synthetic value would be a fabricated receipt —
 *   exactly the sin this product markets against.
 * - **Whole seconds only.** Block timestamps carry one-second granularity, so
 *   the true latency is only known to about ±1s. Printing "6.2s" would claim
 *   precision the chain does not give us.
 * - **Catch-up rows are not detection.** A gap replay or a backfill inserts
 *   long after the block; that stamp is truthful about when we wrote the row
 *   but says nothing about live detection speed, so anything beyond
 *   {@link LAUNCH_RECEIPT_MAX_LIVE_SEC} carries no receipt and is excluded
 *   from the published percentiles (with its excluded count disclosed).
 */

/** Above this, the row was caught up, not detected live. */
export const LAUNCH_RECEIPT_MAX_LIVE_SEC = 120;

/**
 * Seconds from block timestamp to our first write, or null when the row
 * carries no honest receipt: no stamp (historical), a negative latency (the
 * box clock disagreeing with the sequencer — we publish nothing rather than
 * an impossible number), or a catch-up write beyond the live window.
 */
export function launchDetectionLatencySec(input: {
  blockTs: number;
  firstSeenMs: number | null | undefined;
}): number | null {
  const { blockTs, firstSeenMs } = input;
  if (firstSeenMs == null || !Number.isFinite(firstSeenMs) || firstSeenMs <= 0) return null;
  if (!Number.isFinite(blockTs) || blockTs <= 0) return null;
  const seconds = Math.round(firstSeenMs / 1000 - blockTs);
  if (seconds < 0) return null;
  if (seconds > LAUNCH_RECEIPT_MAX_LIVE_SEC) return null;
  return seconds;
}

export interface LaunchDetectionStats {
  /** Launches carrying a live-detection receipt in the window. */
  sampled: number;
  /** Rows that had a stamp but were catch-up writes (disclosed, never hidden). */
  excludedCatchUp: number;
  /** Rows with no stamp at all — written before receipts existed. */
  unstamped: number;
  p50Sec: number | null;
  p95Sec: number | null;
}

/**
 * Percentiles over live-detected launches only. Everything filtered out is
 * counted and reported, so the sample can always be checked against the total.
 */
export function launchDetectionStats(
  rows: Array<{ ts: number; firstSeenMs: number | null | undefined }>,
): LaunchDetectionStats {
  const latencies: number[] = [];
  let excludedCatchUp = 0;
  let unstamped = 0;
  for (const r of rows) {
    if (r.firstSeenMs == null) {
      unstamped += 1;
      continue;
    }
    const l = launchDetectionLatencySec({ blockTs: r.ts, firstSeenMs: r.firstSeenMs });
    if (l === null) {
      excludedCatchUp += 1;
      continue;
    }
    latencies.push(l);
  }
  latencies.sort((a, b) => a - b);
  const pct = (p: number): number | null => {
    if (latencies.length === 0) return null;
    const idx = Math.min(latencies.length - 1, Math.max(0, Math.ceil((p / 100) * latencies.length) - 1));
    return latencies[idx];
  };
  return {
    sampled: latencies.length,
    excludedCatchUp,
    unstamped,
    p50Sec: pct(50),
    p95Sec: pct(95),
  };
}

/** Published with the stats, like AUTOMATED_CRITERIA and DEPLOYER_SCORE_CRITERIA. */
export const LAUNCH_RECEIPT_CRITERIA = {
  maxLiveSec: LAUNCH_RECEIPT_MAX_LIVE_SEC,
  measures: "block timestamp to first write in our database",
  granularitySec: 1,
  backfilled: false,
} as const;
