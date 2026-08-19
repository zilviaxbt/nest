/**
 * Derives a smoothed per-minute rate from a CUMULATIVE counter sampled at
 * irregular poll intervals (e.g. the explorer's blocks-flushed outcome counter
 * read across the process boundary on every dashboard tick).
 *
 * Null-contract (the "ingestRate null" cosmetic fix): once a counter VALUE has
 * been observed, {@link observe} always returns a number — 0 while warming
 * (first sample after boot / counter reset, before a full measurement window
 * exists) and the last computed rate between window refreshes. It returns null
 * ONLY while the counter itself is absent (older producer build, or a meta
 * read blip — during a blip the baseline is retained so the rate resumes
 * without re-warming). Consumers can therefore rely on number-vs-null meaning
 * "counter present" vs "counter absent", and the dashboard shows a dash only
 * when the counter genuinely does not exist.
 */
export class CounterRateTracker {
  private baseline: { total: number; atMs: number } | null = null;
  private lastRate: number | null = null;

  constructor(
    /** Shortest span (ms) a measurement window must cover to produce a rate. */
    private readonly minWindowMs = 3_000,
    /** How long a baseline is kept before it is re-anchored (smoothing span). */
    private readonly rebaseAfterMs = 10_000,
  ) {}

  /** Feed the latest counter reading; returns the derived per-minute rate. */
  public observe(total: number | null, nowMs: number = Date.now()): number | null {
    if (total == null) return null;

    if (this.baseline == null) {
      this.baseline = { total, atMs: nowMs };
      return this.lastRate ?? 0; // warming — a number, never null
    }

    const dTotal = total - this.baseline.total;
    if (dTotal < 0) {
      // Counter reset (wiped meta / fresh environment): re-anchor and re-warm.
      this.baseline = { total, atMs: nowMs };
      this.lastRate = null;
      return 0;
    }

    const elapsedMs = nowMs - this.baseline.atMs;
    if (elapsedMs >= this.minWindowMs) {
      // A full window: compute a fresh rate. Bursty per-tick advancement
      // (a batch lands, then idle) averages out across the window instead of
      // reading 0 between bursts.
      this.lastRate = (dTotal / elapsedMs) * 60_000;
    }
    // Re-anchor periodically so the rate tracks a rolling recent span rather
    // than the whole process lifetime.
    if (elapsedMs >= this.rebaseAfterMs) {
      this.baseline = { total, atMs: nowMs };
    }
    return this.lastRate ?? 0;
  }
}
