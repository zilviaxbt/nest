import type { ILifecycle, ILogger } from "../interfaces";
import type { IExplorerMeta } from "../database/repositories/explorer";
import type { RpcFailoverStatus } from "../rpc/FailoverChainClient";

/** Shared meta key prefix; one key per process role (e.g. `rpc:failover:explorer`). */
export const RPC_FAILOVER_KEY_PREFIX = "rpc:failover:";
/** A role's report is treated as stale (process likely down) once older than this. */
export const RPC_FAILOVER_STALE_MS = 90_000;

/** JSON payload stored under each per-role failover key. */
export interface RpcFailoverRecord {
  readonly mode: "primary" | "fallback";
  /** Epoch ms when the current mode was entered. */
  readonly since: number;
  readonly failoverCount: number;
  readonly lastFailoverAt: number | null;
  readonly lastFailoverReason: string | null;
  readonly lastRecoveryAt: number | null;
  /** When this record was written (unix ms). */
  readonly updatedAt: number;
  /**
   * Fallback-endpoint health. Optional: a role still running a build from
   * before these fields reports without them, and readers treat that as
   * "not erroring".
   */
  readonly fallbackErroring?: boolean;
  readonly consecutiveFallbackFailures?: number;
  readonly lastFallbackFailureAt?: number | null;
  /**
   * Head-lag probe sample and lag-trip count. Optional for the same reason:
   * a role on an older build reports without them, and readers show "no
   * sample" and 0 trips.
   */
  readonly lastLagProbeAt?: number | null;
  readonly primaryHead?: number | null;
  readonly fallbackHead?: number | null;
  readonly lagTripsTotal?: number;
  /**
   * The fallback's same-chain check and the trips it refused. Optional: an
   * older build reports without them, read as "not reported" and 0.
   */
  readonly fallbackChainCheck?: "unverified" | "verified" | "mismatch";
  readonly fallbackChainId?: number | null;
  readonly expectedChainId?: number | null;
  readonly refusedFailovers?: number;
  readonly lastRefusedAt?: number | null;
  readonly lastRefusedReason?: string | null;
  readonly beyondHeadRefusals?: number;
}

/**
 * Flushes this process's RPC failover state to the shared meta store, keyed by
 * role, so the ops dashboard (which runs only in the indexer process) can raise
 * an "RPC FALLBACK MODE" alert no matter which role's breaker tripped — each
 * role has its own {@link FailoverChainClient} and thus its own breaker.
 *
 * Same shape as {@link RpcUsageReporter}: periodic flush + per-role key. On top
 * of the cadence, {@link flushNow} is invoked from the client's mode-change
 * hook so a trip/recovery reaches the dashboard immediately, not a poll later.
 */
export class RpcFailoverReporter implements ILifecycle {
  private readonly logger: ILogger;
  private readonly key: string;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    role: string,
    private readonly status: () => RpcFailoverStatus,
    private readonly meta: IExplorerMeta,
    logger: ILogger,
    intervalMs = 15_000,
  ) {
    this.logger = logger.child("rpc-failover-report");
    this.key = `${RPC_FAILOVER_KEY_PREFIX}${role}`;
    this.intervalMs = Math.max(2_000, intervalMs);
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.flush();
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.flush();
  }

  /** Out-of-band flush for mode transitions (fire-and-forget safe). */
  public flushNow(): void {
    void this.flush();
  }

  private async flush(): Promise<void> {
    const s = this.status();
    const record: RpcFailoverRecord = {
      mode: s.mode,
      since: s.since,
      failoverCount: s.failoverCount,
      lastFailoverAt: s.lastFailoverAt ?? null,
      lastFailoverReason: s.lastFailoverReason ?? null,
      lastRecoveryAt: s.lastRecoveryAt ?? null,
      updatedAt: Date.now(),
      fallbackErroring: s.fallbackErroring,
      consecutiveFallbackFailures: s.consecutiveFallbackFailures,
      lastFallbackFailureAt: s.lastFallbackFailureAt ?? null,
      lastLagProbeAt: s.lastLagProbeAt ?? null,
      primaryHead: s.primaryHead ?? null,
      fallbackHead: s.fallbackHead ?? null,
      lagTripsTotal: s.lagTripsTotal,
      fallbackChainCheck: s.fallbackChainCheck,
      fallbackChainId: s.fallbackChainId ?? null,
      expectedChainId: s.expectedChainId ?? null,
      refusedFailovers: s.refusedFailovers,
      lastRefusedAt: s.lastRefusedAt ?? null,
      lastRefusedReason: s.lastRefusedReason ?? null,
      beyondHeadRefusals: s.beyondHeadRefusals,
    };
    try {
      await this.meta.set(this.key, JSON.stringify(record));
    } catch (err) {
      this.logger.debug("Could not persist RPC failover state", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
