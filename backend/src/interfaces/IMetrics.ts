/**
 * Write-side metrics abstraction, injected into the components we want to
 * observe (the RPC client and the HTTP API). Keeping this an interface means
 * those components depend on nothing concrete — a no-op implementation can be
 * used in tests, and the real collector lives entirely in `monitoring/`.
 *
 * Implementations must be cheap and never throw: recording a metric must never
 * be able to break the thing it is measuring.
 */
export interface IMetrics {
  /** Record one completed RPC call (one logical `withRetry` op). */
  recordRpc(op: string, ok: boolean, durationMs: number): void;
  /** Record that an RPC op was rate-limited (HTTP 429) and had to cool down. */
  recordRpcRateLimit(op: string): void;
  /**
   * Record an RPC op that failed with a DETERMINISTIC contract revert. These are
   * routine probes (pair discovery calls getReserves/slot0 on contracts that may
   * not be pools), not transport ill-health — they count toward total calls but
   * must never drive the "RPC calls failing" error-rate alert. Optional so fakes
   * and older implementations keep compiling.
   */
  recordRpcRevert?(op: string, durationMs: number): void;
  /** Record one completed HTTP API request. */
  recordApiRequest(route: string, statusCode: number, durationMs: number): void;
  /** Record swaps persisted during indexer flush (optional — no-op in tests). */
  recordSwapsIngested?(count: number): void;
  /**
   * Record blocks processed by the log poller (optional — no-op in tests).
   * `source` separates the live tail from gap replay and the backward history
   * loop: all three share one processRange, and a single meter let replay keep
   * the DEX "ingestion stopped" rule unfireable while the live tail slept.
   */
  recordBlocksProcessed?(count: number, source: BlockSource): void;
}

/** Which LogPoller loop committed a range. */
export type BlockSource = "live" | "replay" | "history";
