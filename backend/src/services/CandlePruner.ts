import type { ICandleRepository, ILifecycle, ILogger } from "../interfaces";
import { FINE_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/**
 * Prunes high-resolution ("fine") OHLC rows past a retention window.
 * Coarse intervals (1h / 4h / 1d) are kept forever so full chart history survives.
 */
export class CandlePruner implements ILifecycle {
  private readonly logger: ILogger;
  private readonly intervalMs = 60 * 60_000; // hourly
  // Rows deleted per bounded transaction (same backlog-draining pattern as
  // SwapPruner): a first-ever prune can face millions of fine rows, and one
  // unbounded DELETE held its transaction open for the whole scan.
  private readonly chunkSize = 20_000;
  private running = false;
  private pruning = false;
  private timer: NodeJS.Timeout | undefined;
  private kick: NodeJS.Timeout | undefined;
  /** The prune in flight, for stop() to wait on. */
  private readonly background = new BackgroundWork();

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
    this.background.reset();
    this.timer = setInterval(() => this.background.run(() => this.prune()), this.intervalMs);
    this.kick = setTimeout(() => this.background.run(() => this.prune()), 10 * 60_000);
  }

  /** Resolves once the prune in flight has finished its chunk; the drain ends there. */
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
    if (!this.running || this.pruning) return;
    this.pruning = true;
    const cutoff = Math.floor(Date.now() / 1000) - this.fineRetentionDays * 86400;
    let removed = 0;
    let chunks = 0;
    try {
      // Drain in bounded transactions, yielding between each, so a large
      // backlog can't stall ingestion behind one long-held DELETE.
      for (;;) {
        if (!this.running) break;
        const n = await this.candles.pruneOlderThanChunk(cutoff, this.chunkSize, FINE_CANDLE_INTERVALS);
        removed += n;
        chunks += 1;
        if (n < this.chunkSize) break;
        // Release the write lock and let the event loop run other work.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (removed > 0) {
        this.logger.info("Pruned fine candles", {
          removed,
          chunks,
          fineRetentionDays: this.fineRetentionDays,
        });
      }
    } catch (err) {
      this.background.logFailure(this.logger, "warn", "Candle prune failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.pruning = false;
    }
  }
}
