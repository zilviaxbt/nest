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
  /** Record one completed HTTP API request. */
  recordApiRequest(route: string, statusCode: number, durationMs: number): void;
  /** Record swaps persisted during indexer flush (optional — no-op in tests). */
  recordSwapsIngested?(count: number): void;
  /** Record blocks processed by the log poller (optional — no-op in tests). */
  recordBlocksProcessed?(count: number): void;
}
