/**
 * Config-relative lag alerting policy, shared by MetricsService's healthSummary
 * and the War Room's per-node tints so the two pages can never disagree about
 * what "lagging" means.
 *
 * The old absolute thresholds (warn past 100 blocks, critical past 5000) cried
 * wolf: both ingest roles are DESIGNED to run behind by bounded amounts and to
 * rescue themselves —
 *
 *  - The DEX live tail skips ahead whenever lag exceeds LogPoller's
 *    MAX_LIVE_CATCHUP_BLOCKS valve (recording the gap for replay), so a lag
 *    sawtooth peaking a few thousand blocks during a dense window is the valve
 *    WORKING, not an incident.
 *  - The explorer fast-forwards past EXPLORER_MAX_LAG_BLOCKS and then re-walks
 *    EXPLORER_BACKFILL_BLOCKS, so immediately after a fast-forward its designed
 *    operating band is lag <= maxLagBlocks + backfillBlocks.
 *
 * Alerts therefore key off the CONFIGURED self-healing mechanisms: warn only
 * once lag is outside the band the mechanism should hold, and go critical only
 * when lag is so far beyond it that the mechanism is demonstrably losing.
 */

export interface LagThresholds {
  /** Lag strictly above this is a warning. */
  warnBlocks: number;
  /** Lag strictly above this is critical — the self-healing mechanism is losing. */
  alertBlocks: number;
}

/**
 * Indexer (DEX live tail): the skip-ahead valve fires once lag exceeds
 * `skipAheadBlocks` and resets lag to a few hundred, so anything under the
 * valve is the designed band. One extra valve-width of margin absorbs the
 * sawtooth peak of a dense window (the valve fires on the next loop pass);
 * critical means the valve has demonstrably stopped rescuing the tail.
 */
export const INDEXER_LAG_WARN_MULTIPLE = 2;
export const INDEXER_LAG_ALERT_MULTIPLE = 10;

/**
 * Explorer: after a fast-forward the core indexer legitimately sits up to
 * `maxLagBlocks + backfillBlocks` behind while it re-walks the window, so the
 * band itself is healthy. A quarter-band of margin keeps boundary jitter
 * quiet; multiple bands behind means the fast-forward is not holding.
 */
export const EXPLORER_LAG_WARN_MARGIN = 1.25;
export const EXPLORER_LAG_ALERT_MULTIPLE = 3;

/**
 * Floor for the explorer band so degenerate configs (valve disabled AND a tiny
 * cold-start window) don't produce hair-trigger thresholds.
 */
export const EXPLORER_MIN_BAND_BLOCKS = 1_000;

export function indexerLagThresholds(skipAheadBlocks: number): LagThresholds {
  const valve = Math.max(1, skipAheadBlocks);
  return {
    warnBlocks: valve * INDEXER_LAG_WARN_MULTIPLE,
    alertBlocks: valve * INDEXER_LAG_ALERT_MULTIPLE,
  };
}

export function explorerLagThresholds(maxLagBlocks: number, backfillBlocks: number): LagThresholds {
  const band = Math.max(
    EXPLORER_MIN_BAND_BLOCKS,
    Math.max(0, maxLagBlocks) + Math.max(0, backfillBlocks),
  );
  return {
    warnBlocks: Math.round(band * EXPLORER_LAG_WARN_MARGIN),
    alertBlocks: band * EXPLORER_LAG_ALERT_MULTIPLE,
  };
}
