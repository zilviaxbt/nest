import type {
  IBackfillTracker,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairHourlyRepository,
  ISwapRepository,
} from "../interfaces";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

const META_KEY = "pairHourlyBackfilledFromSwaps";
const BATCH_HOURS = 24;

/**
 * One-time backfill of hourly pair stats from retained swaps.
 * Enables accurate 24h volume immediately after deploy.
 */
export class PairHourlyBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  /** The walk, for stop() to wait on; stopping ends it at the next batch. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly swaps: ISwapRepository,
    private readonly pairHourly: IPairHourlyRepository,
    private readonly meta: IMetaRepository,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("pair-hourly-backfill");
  }

  public async start(): Promise<void> {
    if ((await this.meta.get(META_KEY)) === "1") {
      this.tracker?.markComplete("pair-hourly");
      this.logger.info("Skipped — pair hourly stats already backfilled from swaps");
      return;
    }
    this.background.reset();
    void this.background.track(this.run());
  }

  /** Resolves once the batch in flight is written; the walk is not marked done. */
  public async stop(): Promise<void> {
    await this.background.settle();
  }

  private async run(): Promise<void> {
    try {
      // Wait for ingest after a store cutover instead of permanently marking
      // complete on an empty table.
      let bounds = await this.swaps.swapTimeBounds();
      while (!bounds) {
        this.logger.info("Waiting for swaps before pair-hourly backfill");
        this.tracker?.update("pair-hourly", { status: "pending", detail: "Waiting for swaps" });
        await this.background.sleep(30_000);
        if (this.background.stopping) return;
        bounds = await this.swaps.swapTimeBounds();
      }

      const totalSteps = Math.max(1, Math.ceil((bounds.maxTs - bounds.minTs) / (BATCH_HOURS * 3600)));
      this.tracker?.start("pair-hourly", totalSteps, "Building hourly volume buckets");

      this.logger.info("Backfilling pair hourly stats from swaps", {
        from: bounds.minTs,
        to: bounds.maxTs,
      });

      let buckets = 0;
      let step = 0;
      const batchSec = BATCH_HOURS * 3600;
      for (let from = bounds.minTs; from <= bounds.maxTs; from += batchSec) {
        // Stopped part-way: the flag stays unset, so the next boot rebuilds.
        if (this.background.stopping) return;
        const to = Math.min(bounds.maxTs, from + batchSec - 1);
        const rows = await this.swaps.hourlyBuckets(from, to);
        if (rows.length > 0) {
          await this.pairHourly.upsertMany(rows);
          buckets += rows.length;
        }
        step += 1;
        this.tracker?.update("pair-hourly", {
          current: step,
          progressPercent: (step / totalSteps) * 100,
          detail: `${step}/${totalSteps} batches · ${buckets.toLocaleString()} buckets`,
        });
      }

      await this.meta.set(META_KEY, "1");
      this.tracker?.complete("pair-hourly", `${buckets.toLocaleString()} hourly buckets`);
      this.logger.info("Pair hourly backfill complete", { buckets });
    } catch (err) {
      this.tracker?.fail("pair-hourly", err instanceof Error ? err.message : String(err));
      this.background.logFailure(this.logger, "error", "Pair hourly backfill failed (will retry on next restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
