/**
 * Ingestion-OUTCOME health policy (2026-08-12 incident).
 *
 * The explorer froze for ~a day with every health surface green:
 * EXPLORER_MAX_LAG_BLOCKS=5000 with EXPLORER_BACKFILL_BLOCKS=5000 made the
 * fast-forward land the watermark exactly on its own trigger, so every poll
 * re-jumped, planLiveWindow returned null forever, and ZERO rows landed —
 * while the watermark dutifully rode head−5000 and every health check that
 * watches watermark-vs-head stayed green.
 *
 * Lesson encoded here: watermark motion is a MECHANISM; rows landing is the
 * OUTCOME. Health must require the outcome. These rules key off outcome
 * counters (blocks actually committed) and fire when the counter sits frozen
 * while there is demonstrably work to do (head-gap above a small floor).
 */

/**
 * How long an outcome counter must sit frozen — while the head-gap says there
 * is work to do — before ingestion is declared stopped. Long enough to absorb
 * a slow window / RPC hiccup, short enough that a real freeze pages within
 * minutes instead of a day.
 */
export const INGEST_STALL_MS = 3 * 60_000;

/**
 * Minimum head-gap (blocks) for the stall rule to arm. Below this there may
 * genuinely be nothing to ingest (caught up, quiet RPC), so a frozen counter
 * proves nothing. ~50s of chain at 10 blk/s — small, per the incident lesson:
 * the rule must fire even when lag sits comfortably inside the designed
 * catch-up band (it did, all day).
 */
export const INGEST_STALL_MIN_GAP_BLOCKS = 500;

/**
 * Tracks how long an ingestion-outcome signal has been flat. One instance per
 * signal (do not mix {@link observeCounter} and {@link observeMovement} on the
 * same instance). Pure in-memory state — feed it on every health evaluation.
 */
export class OutcomeStallTracker {
  private lastTotal: number | null = null;
  private lastMovementMs: number | null = null;

  /**
   * Feed a CUMULATIVE counter (e.g. total blocks committed). Returns how long
   * the counter has sat unchanged (ms), 0 on movement, or null when the
   * counter is unknown — an absent counter must never alert (the producer may
   * be an older build, or the meta read may have blipped; a read blip also
   * deliberately does NOT reset the stall clock).
   *
   * A DECREASE is treated as movement, not a stall: it means the counter was
   * reset (wiped meta store / fresh environment), and the rule must only fire
   * on a PROVEN frozen counter.
   */
  public observeCounter(total: number | null, nowMs: number = Date.now()): number | null {
    if (total == null) return null;
    if (this.lastTotal == null || total !== this.lastTotal || this.lastMovementMs == null) {
      this.lastTotal = total;
      this.lastMovementMs = nowMs;
      return 0;
    }
    return Math.max(0, nowMs - this.lastMovementMs);
  }

  /**
   * Feed an instantaneous moved/not-moved signal (e.g. a rolling rate > 0).
   * Returns how long the signal has been continuously "not moved" (ms); the
   * first observation seeds the clock and returns 0, so a freshly started
   * dashboard can never alert before a full stall window elapses on its watch.
   */
  public observeMovement(moved: boolean, nowMs: number = Date.now()): number {
    if (moved || this.lastMovementMs == null) {
      this.lastMovementMs = nowMs;
      return 0;
    }
    return Math.max(0, nowMs - this.lastMovementMs);
  }
}
