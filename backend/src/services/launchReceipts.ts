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
  // Reject on the RAW value, before rounding. Math.round(-0.4) is -0, and
  // `-0 < 0` is false in JS — rounding first laundered a sub-second clock
  // skew into a published "indexed 0s", the precise claim the ruling forbids.
  const raw = firstSeenMs / 1000 - blockTs;
  if (raw < 0) return null;
  const seconds = Math.round(raw);
  if (seconds > LAUNCH_RECEIPT_MAX_LIVE_SEC) return null;
  return seconds;
}

/**
 * Below this many samples a nearest-rank p95 is just max(sample) dressed as a
 * tail statistic, so we publish no p95 at all.
 */
export const LAUNCH_RECEIPT_MIN_P95_SAMPLE = 20;

export interface LaunchDetectionStats {
  /** Launches carrying a live-detection receipt in the window. */
  sampled: number;
  /** Stamped rows written well after their block — a backfill or gap replay. */
  excludedCatchUp: number;
  /** Stamped rows whose latency was impossible (clock skew, malformed stamp). */
  excludedUnusable: number;
  /** Rows with no stamp at all — written before receipts existed. */
  unstamped: number;
  /**
   * True when the row cap cut the window short: the percentiles then describe
   * the newest N launches, not the whole period, and must say so.
   */
  truncated: boolean;
  p50Sec: number | null;
  p95Sec: number | null;
}

/**
 * Percentiles over live-detected launches only. Every row the sample drops is
 * counted in its own bucket — catch-up writes and unusable stamps are
 * different facts and are never merged into one flattering number — so the
 * sample can always be checked against the total.
 */
export function launchDetectionStats(
  rows: Array<{ ts: number; firstSeenMs: number | null | undefined }>,
  opts: { truncated?: boolean } = {},
): LaunchDetectionStats {
  const latencies: number[] = [];
  let excludedCatchUp = 0;
  let excludedUnusable = 0;
  let unstamped = 0;
  for (const r of rows) {
    if (r.firstSeenMs == null) {
      unstamped += 1;
      continue;
    }
    const l = launchDetectionLatencySec({ blockTs: r.ts, firstSeenMs: r.firstSeenMs });
    if (l === null) {
      // Separate the two reasons: a catch-up write is a real, later write;
      // an impossible latency means our own clock or stamp cannot be trusted.
      const usable =
        Number.isFinite(r.firstSeenMs) &&
        r.firstSeenMs > 0 &&
        Number.isFinite(r.ts) &&
        r.ts > 0 &&
        r.firstSeenMs / 1000 - r.ts >= 0;
      if (usable) excludedCatchUp += 1;
      else excludedUnusable += 1;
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
    excludedUnusable,
    unstamped,
    truncated: opts.truncated === true,
    p50Sec: pct(50),
    p95Sec: latencies.length >= LAUNCH_RECEIPT_MIN_P95_SAMPLE ? pct(95) : null,
  };
}

/** Published with the stats, like AUTOMATED_CRITERIA and DEPLOYER_SCORE_CRITERIA. */
export const LAUNCH_RECEIPT_CRITERIA = {
  maxLiveSec: LAUNCH_RECEIPT_MAX_LIVE_SEC,
  measures: "block timestamp to first write in our database",
  granularitySec: 1,
  backfilled: false,
  minP95Sample: LAUNCH_RECEIPT_MIN_P95_SAMPLE,
} as const;
