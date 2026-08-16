import type { ILifecycle, ILogger, ICandleRepository, ISwapRepository, IMetaRepository, IBackfillTracker } from "../interfaces";
import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";

/** Bumped when backfill logic changes so existing flat OHLC rows get rebuilt. */
const META_KEY = "candlesBackfilledFromSwapsV2";

/**
 * One-time backfill of the candles table from retained swaps.
 * Runs in the background so existing swap history becomes chart-visible
 * immediately after deploy without waiting for re-ingestion.
 */
export class CandleBackfiller implements ILifecycle {
  private readonly logger: ILogger;

  constructor(
    private readonly swaps: ISwapRepository,
    private readonly candles: ICandleRepository,
    private readonly meta: IMetaRepository,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("candle-backfill");
  }

  public async start(): Promise<void> {
    if ((await this.meta.get(META_KEY)) === "1") {
      this.tracker?.markComplete("candles");
      this.logger.info("Skipped — candles already backfilled from swaps");
      return;
    }
    void this.run();
  }

  public async stop(): Promise<void> {}

  private async run(): Promise<void> {
    try {
      // Wait for ingest after a store cutover (e.g. SQLite → Postgres) instead of
      // permanently marking complete on an empty table.
      let bounds = await this.swaps.swapTimeBounds();
      while (!bounds) {
        this.logger.info("Waiting for swaps before candle backfill");
        this.tracker?.update("candles", { status: "pending", detail: "Waiting for swaps" });
        await new Promise((r) => setTimeout(r, 30_000));
        bounds = await this.swaps.swapTimeBounds();
      }

      const pairs = await this.swaps.distinctPairs();
      this.tracker?.start("candles", pairs.length, `${pairs.length} pairs · ${PERSISTED_CANDLE_INTERVALS.length} intervals`);
      this.logger.info("Backfilling candles from swaps", {
        pairs: pairs.length,
        from: bounds.minTs,
        to: bounds.maxTs,
      });

      let buckets = 0;
      for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i];
        for (const intervalSec of PERSISTED_CANDLE_INTERVALS) {
          const rows = await this.swaps.candles(pair, intervalSec, bounds.minTs, bounds.maxTs);
          if (rows.length === 0) continue;
          // The spread carries each bucket's open/close chain positions
          // (openBlock/.../closeLogIndex) into the upsert, seeding the
          // out-of-order guards so post-rebuild replays settle correctly.
          await this.candles.upsertMany(rows.map((c) => ({ ...c, pair, intervalSec })));
          buckets += rows.length;
        }
        this.tracker?.update("candles", {
          current: i + 1,
          progressPercent: ((i + 1) / pairs.length) * 100,
          detail: `${i + 1}/${pairs.length} pairs · ${buckets.toLocaleString()} buckets`,
        });
      }

      await this.meta.set(META_KEY, "1");
      this.tracker?.complete("candles", `${buckets.toLocaleString()} candle buckets`);
      this.logger.info("Candle backfill complete", { pairs: pairs.length, buckets });
    } catch (err) {
      this.tracker?.fail("candles", err instanceof Error ? err.message : String(err));
      this.logger.error("Candle backfill failed (will retry on next restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
