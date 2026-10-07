import type { ILifecycle, ILogger } from "../interfaces";
import type { PairService, ProvenanceReport } from "../services/PairService";

/** How often the pool-provenance counters are logged and reset (at most one line per window). */
export const POOL_PROVENANCE_REPORT_MS = 10 * 60_000;

/**
 * Logs what pool discovery trusts once at start, then one line per window
 * with the provenance counts by reason and factory, so the decision to flip
 * DEX_POOL_PROVENANCE from observe to enforce can be made from the ops log:
 * every "stored" count under observe is a pool enforce would have dropped.
 * A window in which nothing was counted logs nothing.
 */
export class PoolProvenanceReporter implements ILifecycle {
  private readonly logger: ILogger;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly pairs: Pick<PairService, "provenancePolicy" | "takeProvenanceReport">,
    logger: ILogger,
    private readonly intervalMs = POOL_PROVENANCE_REPORT_MS,
  ) {
    this.logger = logger.child("pool-provenance");
  }

  public async start(): Promise<void> {
    if (this.timer) return;
    const policy = this.pairs.provenancePolicy();
    this.logger.info("pool provenance policy", {
      mode: policy.mode,
      trustedFactories: policy.trustedFactories,
    });
    this.timer = setInterval(() => this.report(), this.intervalMs);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** One report line; public so tests drive it directly. Returns what was logged, or null. */
  public report(): ProvenanceReport | null {
    const report = this.pairs.takeProvenanceReport();
    if (!report) return null;
    this.logger.info("pool provenance", {
      ...report,
      windowMinutes: Math.round(this.intervalMs / 60_000),
    });
    return report;
  }
}
