import type { ILifecycle, ILogger, IPairHourlyRepository } from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/** Prunes stale hourly buckets (rolling 24h reads only need ~48h of buckets). */
export class PairHourlyPruner implements ILifecycle {
  private readonly logger: ILogger;
  private readonly intervalMs = 60 * 60_000;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private kick: NodeJS.Timeout | undefined;
  /** The prune in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly pairHourly: IPairHourlyRepository,
    private readonly retentionDays: number,
    logger: ILogger,
  ) {
    this.logger = logger.child("pair-hourly-pruner");
  }

  public async start(): Promise<void> {
    if (this.retentionDays <= 0) {
      this.logger.info("disabled (HOURLY_STATS_RETENTION_DAYS=0)");
      return;
    }
    this.running = true;
    this.logger.info("started", { retentionDays: this.retentionDays });
    this.background.reset();
    this.timer = setInterval(() => this.background.run(() => this.prune()), this.intervalMs);
    this.kick = setTimeout(() => this.background.run(() => this.prune()), 12 * 60_000);
  }

  /** Resolves once the prune in flight has finished. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.kick) {
      clearTimeout(this.kick);
      this.kick = undefined;
    }
    await this.background.settle();
  }

  private async prune(): Promise<void> {
    if (!this.running) return;
    const cutoff = Math.floor(Date.now() / 1000) - this.retentionDays * 86400;
    const cutoffHour = cutoff - (cutoff % 3600);
    try {
      const removed = await this.pairHourly.pruneOlderThan(cutoffHour);
      if (removed > 0) {
        this.logger.info("Pruned old pair hourly buckets", {
          removed,
          retentionDays: this.retentionDays,
        });
      }
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Pair hourly prune failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
