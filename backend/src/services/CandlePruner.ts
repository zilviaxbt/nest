import type { ICandleRepository, ILifecycle, ILogger } from "../interfaces";
import { FINE_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";

/**
 * Prunes high-resolution ("fine") OHLC rows past a retention window.
 * Coarse intervals (1h / 4h / 1d) are kept forever so full chart history survives.
 */
export class CandlePruner implements ILifecycle {
  private readonly logger: ILogger;
  private readonly intervalMs = 60 * 60_000; // hourly
  private running = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly candles: ICandleRepository,
    /** Days to keep 1m/5m/15m candles. 0 disables fine pruning. Coarse is forever. */
    private readonly fineRetentionDays: number,
    logger: ILogger,
  ) {
    this.logger = logger.child("candle-pruner");
  }

  public async start(): Promise<void> {
    if (this.fineRetentionDays <= 0) {
      this.logger.info("disabled (CANDLE_FINE_RETENTION_DAYS=0) — coarse candles kept forever");
      return;
    }
    this.running = true;
    this.logger.info("started", {
      fineRetentionDays: this.fineRetentionDays,
      fineIntervals: [...FINE_CANDLE_INTERVALS],
    });
    this.timer = setInterval(() => void this.prune(), this.intervalMs);
    setTimeout(() => void this.prune(), 10 * 60_000);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async prune(): Promise<void> {
    if (!this.running) return;
    const cutoff = Math.floor(Date.now() / 1000) - this.fineRetentionDays * 86400;
    try {
      const removed = await this.candles.pruneOlderThan(cutoff, FINE_CANDLE_INTERVALS);
      if (removed > 0) {
        this.logger.info("Pruned fine candles", {
          removed,
          fineRetentionDays: this.fineRetentionDays,
        });
      }
    } catch (err) {
      this.logger.warn("Candle prune failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
