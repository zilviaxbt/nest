import type { ILifecycle, ILogger } from "../interfaces";
import type { IExplorerMeta } from "../database/repositories/explorer";
import type { Metrics } from "./Metrics";

/** Shared meta key prefix; one key per process role (e.g. `rpc:usage:explorer`). */
export const RPC_USAGE_KEY_PREFIX = "rpc:usage:";
/** Meta key holding the unix-ms timestamp when usage tracking first began. */
export const RPC_USAGE_STARTED_AT = "rpc:usage:started_at";
/**
 * Operator-set adjustment (calls) added to the summed per-role totals so the
 * displayed "current total" can be aligned to the provider's own counter (which
 * includes usage from before self-tracking began). Set via the dashboard.
 */
export const RPC_USAGE_OFFSET = "rpc:usage:offset";
/** Roles the dashboard scans when aggregating usage across processes. */
export const RPC_USAGE_ROLES = ["all", "indexer", "explorer", "api"] as const;
/** A role's report is ignored for rate (but not total) once older than this. */
export const RPC_USAGE_STALE_MS = 90_000;

/** JSON payload stored under each per-role usage key. */
export interface RpcUsageRecord {
  /** Persistent cumulative calls for this role (baseline + in-process count). */
  total: number;
  /** This role's current calls/min at last flush. */
  callsPerMin: number;
  /** When this record was written (unix ms). */
  updatedAt: number;
}

/**
 * Periodically flushes this process's cumulative RPC call count to the shared
 * meta store, keyed by role, so the dashboard (which runs only in the indexer
 * process) can sum usage across every backend process and project it against
 * the provider's monthly cap.
 *
 * Persistence: the in-memory {@link Metrics} counter resets on restart, so on
 * start we seed a `baseline` from the last persisted total and always write
 * `baseline + current`. Each role owns its own key, so the three processes
 * never clobber each other's writes.
 */
export class RpcUsageReporter implements ILifecycle {
  private readonly logger: ILogger;
  private readonly key: string;
  private readonly intervalMs: number;
  private baseline = 0;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(
    private readonly role: string,
    private readonly metrics: Metrics,
    private readonly meta: IExplorerMeta,
    logger: ILogger,
    intervalMs = 15_000,
  ) {
    this.logger = logger.child("rpc-usage");
    this.key = `${RPC_USAGE_KEY_PREFIX}${role}`;
    this.intervalMs = Math.max(2_000, intervalMs);
  }

  public async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Carry the persisted total forward so restarts don't reset the counter.
    try {
      const raw = await this.meta.get(this.key);
      if (raw) {
        const prev = JSON.parse(raw) as RpcUsageRecord;
        if (Number.isFinite(prev.total)) this.baseline = prev.total;
      }
      // First writer wins the tracking-start timestamp; benign if two race.
      if (!(await this.meta.get(RPC_USAGE_STARTED_AT))) {
        await this.meta.set(RPC_USAGE_STARTED_AT, String(Date.now()));
      }
    } catch (err) {
      this.logger.debug("Could not seed RPC usage baseline", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    await this.flush();
    this.timer = setInterval(() => void this.flush(), this.intervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
    this.logger.info("RPC usage tracking started", { role: this.role, baseline: this.baseline });
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.flush();
  }

  private async flush(): Promise<void> {
    const snap = this.metrics.rpcSnapshot();
    const record: RpcUsageRecord = {
      total: this.baseline + snap.totalCalls,
      callsPerMin: snap.callsPerMin,
      updatedAt: Date.now(),
    };
    try {
      await this.meta.set(this.key, JSON.stringify(record));
    } catch (err) {
      this.logger.debug("Could not persist RPC usage", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
