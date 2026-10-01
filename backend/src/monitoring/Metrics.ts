import type { BlockSource, IMetrics } from "../interfaces";
import type { ApiMetrics, IngestionRateSnapshot, OpStats, RpcMetrics } from "./types";

/** Op-label prefix of every call the fallback endpoint served (Application.ts fallbackMetrics). */
export const FALLBACK_OP_PREFIX = "fallback:";

/**
 * A fixed-memory, per-second rolling counter over a time window.
 *
 * Instead of storing a timestamp for every event (which would grow without
 * bound under load), we keep one bucket per second and clear buckets as time
 * moves on. Summing the window and scaling gives a smooth "per minute" rate
 * that is correct no matter how often — or from how many clients — it is read.
 */
class RollingRate {
  private readonly buckets: number[];
  private lastSec: number;

  constructor(private readonly windowSec = 60) {
    this.buckets = new Array<number>(windowSec).fill(0);
    this.lastSec = Math.floor(Date.now() / 1000);
  }

  /** Zero out buckets for every second that has elapsed since the last touch. */
  private advance(nowSec: number): void {
    const elapsed = nowSec - this.lastSec;
    if (elapsed <= 0) return;
    if (elapsed >= this.windowSec) {
      this.buckets.fill(0);
    } else {
      for (let i = 1; i <= elapsed; i++) {
        this.buckets[(this.lastSec + i) % this.windowSec] = 0;
      }
    }
    this.lastSec = nowSec;
  }

  public increment(n = 1): void {
    const nowSec = Math.floor(Date.now() / 1000);
    this.advance(nowSec);
    this.buckets[nowSec % this.windowSec] += n;
  }

  /** Events seen in the window, scaled to a per-minute rate. */
  public perMinute(): number {
    const nowSec = Math.floor(Date.now() / 1000);
    this.advance(nowSec);
    const sum = this.buckets.reduce((a, b) => a + b, 0);
    return (sum / this.windowSec) * 60;
  }
}

/** Running totals for a single labelled operation. */
interface OpAccum {
  count: number;
  errors: number;
  totalMs: number;
}

/**
 * In-memory metrics collector. This is the single concrete implementation of
 * {@link IMetrics}; the components being observed only ever see the interface.
 *
 * Everything here is O(1) and allocation-light so recording a metric adds no
 * meaningful overhead to the hot paths (every RPC call, every API request).
 */
export class Metrics implements IMetrics {
  private readonly rpcOps = new Map<string, OpAccum>();
  private readonly apiRoutes = new Map<string, OpAccum>();
  private readonly rpcRate = new RollingRate();
  private readonly apiRate = new RollingRate();
  private readonly swapRate = new RollingRate();
  private readonly blockRate = new RollingRate();
  // Per-source shares of blockRate. blockRate keeps its own window (not a sum
  // of these) so every existing reader of blocksPerMin sees the same number.
  private readonly liveBlockRate = new RollingRate();
  private readonly replayBlockRate = new RollingRate();
  private readonly historyBlockRate = new RollingRate();
  private lastLiveCommitAt: number | null = null;
  // Rolling error windows alongside the cumulative counters: alerting keys off
  // "failing NOW" (window rate) while the totals remain as info-level context,
  // so a recovered system returns to green without a process restart.
  private readonly rpcErrorRate = new RollingRate();
  private readonly rpcRateLimitRate = new RollingRate();
  private readonly rpcRevertRate = new RollingRate();
  private readonly apiErrorRate = new RollingRate();
  // The secondary endpoint's own share (Application prefixes its ops with
  // FALLBACK_OP_PREFIX): its failures are the "fallback provider erroring" page.
  private readonly fallbackRate = new RollingRate();
  private readonly fallbackErrorRate = new RollingRate();
  private rpcRateLimitHits = 0;
  private rpcReverts = 0;

  public recordRpc(op: string, ok: boolean, durationMs: number): void {
    this.bump(this.rpcOps, op, ok, durationMs);
    this.rpcRate.increment();
    if (!ok) this.rpcErrorRate.increment();
    if (op.startsWith(FALLBACK_OP_PREFIX)) {
      this.fallbackRate.increment();
      if (!ok) this.fallbackErrorRate.increment();
    }
  }

  public recordRpcRateLimit(_op: string): void {
    this.rpcRateLimitHits += 1;
    this.rpcRateLimitRate.increment();
  }

  /**
   * A deterministic contract revert is an ANSWER, not an outage: pair discovery
   * intentionally probes getReserves/slot0 on contracts that may not be pools.
   * Count the call (total accounting stays intact) but keep it out of the
   * error counters so the "RPC calls failing" alert reflects only
   * transport/server failures.
   */
  public recordRpcRevert(op: string, durationMs: number): void {
    this.bump(this.rpcOps, op, true, durationMs);
    this.rpcRate.increment();
    this.rpcReverts += 1;
    this.rpcRevertRate.increment();
  }

  public recordApiRequest(route: string, statusCode: number, durationMs: number): void {
    // Treat only server errors (5xx) as failures; 4xx are client mistakes.
    this.bump(this.apiRoutes, route, statusCode < 500, durationMs);
    this.apiRate.increment();
    if (statusCode >= 500) this.apiErrorRate.increment();
  }

  public recordSwapsIngested(count: number): void {
    if (count > 0) this.swapRate.increment(count);
  }

  public recordBlocksProcessed(count: number, source: BlockSource): void {
    if (!(count > 0)) return;
    this.blockRate.increment(count);
    if (source === "live") {
      this.liveBlockRate.increment(count);
      this.lastLiveCommitAt = Date.now();
    } else if (source === "replay") {
      this.replayBlockRate.increment(count);
    } else {
      this.historyBlockRate.increment(count);
    }
  }

  public ingestionSnapshot(): IngestionRateSnapshot {
    return {
      swapsPerMin: this.swapRate.perMinute(),
      blocksPerMin: this.blockRate.perMinute(),
      liveBlocksPerMin: this.liveBlockRate.perMinute(),
      replayBlocksPerMin: this.replayBlockRate.perMinute(),
      historyBlocksPerMin: this.historyBlockRate.perMinute(),
      lastLiveCommitAt: this.lastLiveCommitAt,
    };
  }

  private bump(map: Map<string, OpAccum>, label: string, ok: boolean, durationMs: number): void {
    const acc = map.get(label) ?? { count: 0, errors: 0, totalMs: 0 };
    acc.count += 1;
    if (!ok) acc.errors += 1;
    acc.totalMs += Number.isFinite(durationMs) ? durationMs : 0;
    map.set(label, acc);
  }

  public rpcSnapshot(): RpcMetrics {
    const byOp = this.rollup(this.rpcOps);
    const totalCalls = byOp.reduce((a, o) => a + o.count, 0);
    const totalErrors = byOp.reduce((a, o) => a + o.errors, 0);
    const totalMs = [...this.rpcOps.values()].reduce((a, o) => a + o.totalMs, 0);
    return {
      totalCalls,
      totalErrors,
      errorsPerMin: this.rpcErrorRate.perMinute(),
      rateLimitHits: this.rpcRateLimitHits,
      rateLimitHitsPerMin: this.rpcRateLimitRate.perMinute(),
      totalReverts: this.rpcReverts,
      revertsPerMin: this.rpcRevertRate.perMinute(),
      callsPerMin: this.rpcRate.perMinute(),
      avgMs: totalCalls > 0 ? totalMs / totalCalls : 0,
      fallbackCallsPerMin: this.fallbackRate.perMinute(),
      fallbackErrorsPerMin: this.fallbackErrorRate.perMinute(),
      byOp,
    };
  }

  public apiSnapshot(): ApiMetrics {
    const byRoute = this.rollup(this.apiRoutes);
    const totalRequests = byRoute.reduce((a, o) => a + o.count, 0);
    const totalErrors = byRoute.reduce((a, o) => a + o.errors, 0);
    const totalMs = [...this.apiRoutes.values()].reduce((a, o) => a + o.totalMs, 0);
    return {
      totalRequests,
      totalErrors,
      errorsPerMin: this.apiErrorRate.perMinute(),
      requestsPerMin: this.apiRate.perMinute(),
      avgLatencyMs: totalRequests > 0 ? totalMs / totalRequests : 0,
      byRoute,
    };
  }

  /** Convert an accumulator map into sorted, display-ready per-op stats. */
  private rollup(map: Map<string, OpAccum>): OpStats[] {
    return [...map.entries()]
      .map(([label, a]) => ({
        label,
        count: a.count,
        errors: a.errors,
        avgMs: a.count > 0 ? a.totalMs / a.count : 0,
      }))
      .sort((a, b) => b.count - a.count);
  }
}
