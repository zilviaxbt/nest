import type { ILifecycle, ILogger, IMetaRepository, ISwapRepository } from "../interfaces";

/**
 * Meta keys set to "1" once the one-time aggregate backfills have finished.
 * Must stay in sync with CandleBackfiller / PairHourlyBackfiller.
 */
const META_CANDLES_BACKFILLED = "candlesBackfilledFromSwapsV2";
const META_PAIR_HOURLY_BACKFILLED = "pairHourlyBackfilledFromSwaps";
const META_TRADER_STATS_BACKFILLED = "traderStatsBackfilledFromSwaps";
const META_SWAP_ARCHIVE_BACKFILLED = "swapArchiveBackfilled";

/**
 * Enforces the raw-swap HOT WINDOW of the hot/cold model.
 *
 * Robinhood Chain produces sub-second blocks, so the swap table grows by millions
 * of rows per day. Raw swaps are the "hot" tier — the small, fast surface that
 * backs recent-trade and rolling-window queries. Anything older is served from
 * the "cold" pre-aggregated tiers (candles + pair_hourly), so raw rows past the
 * retention window (`SWAP_RETENTION_HOURS`) are pruned on a rolling timer.
 *
 * A continuous rolling prune (this timer) is used deliberately over a nightly
 * batch move: writes stay smooth and there is no cross-midnight consistency gap.
 *
 * Loss guard: pruning only runs once BOTH one-time aggregate backfills have
 * completed. Live ingest maintains candles + pair_hourly per swap
 * (CandleRollupService / VolumeRollupService), so after the backfills the cold
 * tiers cover every retained swap and dropping cold raw rows is lossless.
 */
export class SwapPruner implements ILifecycle {
  private readonly logger: ILogger;
  private readonly intervalMs = 15 * 60_000; // every 15 minutes
  // Rows deleted per bounded transaction. A large backlog (e.g. millions of rows
  // after a multi-day gap) is drained across many small deletes, yielding the
  // event loop between each so live ingestion keeps flowing.
  private readonly chunkSize = 20_000;
  private running = false;
  private pruning = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly swaps: ISwapRepository,
    private readonly retentionHours: number,
    private readonly meta: IMetaRepository,
    logger: ILogger,
  ) {
    this.logger = logger.child("swap-pruner");
  }

  /** True once covering aggregates + archive/trader rollups are confirmed current. */
  private aggregatesReady(): boolean {
    return (
      this.meta.get(META_CANDLES_BACKFILLED) === "1" &&
      this.meta.get(META_PAIR_HOURLY_BACKFILLED) === "1" &&
      this.meta.get(META_TRADER_STATS_BACKFILLED) === "1" &&
      this.meta.get(META_SWAP_ARCHIVE_BACKFILLED) === "1"
    );
  }

  public async start(): Promise<void> {
    if (this.retentionHours <= 0) {
      this.logger.info("disabled (SWAP_RETENTION_HOURS=0)");
      return;
    }
    this.running = true;
    this.logger.info("started", { retentionHours: this.retentionHours });
    this.timer = setInterval(() => void this.prune(), this.intervalMs);
    // Delay the first prune so it never competes with startup/backfill warm-up.
    setTimeout(() => void this.prune(), 5 * 60_000);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private async prune(): Promise<void> {
    if (!this.running || this.pruning) return;

    // Never drop the hot tier before the cold tiers cover it.
    if (!this.aggregatesReady()) {
      this.logger.info("Prune deferred — aggregate backfills not complete yet", {
        candles: this.meta.get(META_CANDLES_BACKFILLED) === "1",
        pairHourly: this.meta.get(META_PAIR_HOURLY_BACKFILLED) === "1",
        traderStats: this.meta.get(META_TRADER_STATS_BACKFILLED) === "1",
        swapArchive: this.meta.get(META_SWAP_ARCHIVE_BACKFILLED) === "1",
      });
      return;
    }

    this.pruning = true;
    const cutoff = Math.floor(Date.now() / 1000) - this.retentionHours * 3600;
    let removed = 0;
    let chunks = 0;
    try {
      // Drain the backlog in bounded transactions, yielding between each so a
      // huge one-shot delete can't stall ingestion (or, in single-process mode,
      // the API) for minutes.
      for (;;) {
        if (!this.running) break;
        const n = await this.swaps.pruneOlderThanChunk(cutoff, this.chunkSize);
        removed += n;
        chunks += 1;
        if (n < this.chunkSize) break;
        // Release the write lock and let the event loop run other work.
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (removed > 0) {
        this.logger.info("Pruned old swaps", {
          removed,
          chunks,
          olderThanHours: this.retentionHours,
        });
      }
    } catch (err) {
      this.logger.warn("Swap prune failed", { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.pruning = false;
    }
  }
}
