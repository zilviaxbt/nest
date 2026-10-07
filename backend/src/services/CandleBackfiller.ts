import type { IChainClient, ILifecycle, ILogger, ICandleRepository, ISwapRepository, IMetaRepository, IBackfillTracker } from "../interfaces";
import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/** Bumped when backfill logic changes so existing flat OHLC rows get rebuilt. */
const META_KEY = "candlesBackfilledFromSwapsV2";
/**
 * Last fully-backfilled pair (checkpoint). The walk previously restarted from
 * pair zero on every process restart because META_KEY only lands after a
 * zero-error full pass — on a 200k-pair set that made completion unreachable
 * in practice (the audit's "all-or-nothing completion flag" disease), which in
 * turn deferred the swap pruner forever. Pairs are walked in sorted order so
 * the checkpoint survives the set changing between runs.
 */
const CURSOR_KEY = "candleBackfillCursorV2";
/** Persist the checkpoint every N pairs (a meta upsert is trivial vs 6 aggregations). */
const CURSOR_EVERY = 25;
/**
 * Consult the live-lag gate every N pairs, not every pair (the FeeTierBackfiller
 * lesson — the gate costs a getBlockNumber round trip). This walk was the one
 * background job with no gate at all: its per-pair aggregations over the full
 * swap window are the heaviest steady Postgres load in the indexer, and with
 * the Node-side pricing fix in place they became the live tail's binding
 * constraint (2026-08-22: tail at ~200 blk/min vs ~620 chain rate while the
 * walk ran ungated). Pausing the walk while the tail is behind trades
 * completion time — which nothing urgent depends on — for tail freshness,
 * which everything depends on.
 */
const LAG_GATE_EVERY = 10;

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
    /** When provided, the walk yields to the DEX live tail (lag gate). */
    private readonly client?: IChainClient,
    private readonly gateSleepMs = 3000,
  ) {
    this.logger = logger.child("candle-backfill");
  }

  public async start(): Promise<void> {
    if ((await this.meta.get(META_KEY)) === "1") {
      this.tracker?.markComplete("candles");
      this.logger.info("Skipped — candles already backfilled from swaps");
      return;
    }
    this.background.reset();
    void this.background.track(this.run());
  }

  public async stop(): Promise<void> {
    // Lets the walk exit at the next pair boundary instead of racing the
    // closing DB pool into a spurious tracker 'failed' on every graceful
    // restart. Progress is checkpointed; the next boot resumes. Resolves once
    // the pair in flight is written.
    this.stopped = true;
    await this.background.settle();
  }

  private stopped = false;
  /** The walk, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  private async run(): Promise<void> {
    try {
      // Wait for ingest after a store cutover (e.g. SQLite → Postgres) instead of
      // permanently marking complete on an empty table.
      let bounds = await this.swaps.swapTimeBounds();
      while (!bounds && !this.stopped) {
        this.logger.info("Waiting for swaps before candle backfill");
        this.tracker?.update("candles", { status: "pending", detail: "Waiting for swaps" });
        await this.background.sleep(30_000);
        if (this.stopped) return;
        bounds = await this.swaps.swapTimeBounds();
      }
      if (!bounds) return; // stopped while waiting for first swaps

      const pairs = (await this.swaps.distinctPairs()).sort();
      const cursor = await this.meta.get(CURSOR_KEY);
      // Sorted order makes "first pair after the cursor" correct even when the
      // pair set has changed since the checkpoint was written.
      let startIdx = 0;
      if (cursor) {
        startIdx = pairs.findIndex((p) => p > cursor);
        if (startIdx === -1) startIdx = pairs.length;
      }
      this.tracker?.start("candles", pairs.length, `${pairs.length} pairs · ${PERSISTED_CANDLE_INTERVALS.length} intervals`);
      if (startIdx > 0) {
        this.tracker?.update("candles", {
          current: startIdx,
          progressPercent: (startIdx / Math.max(1, pairs.length)) * 100,
          detail: `resumed at ${startIdx}/${pairs.length} pairs`,
        });
      }
      this.logger.info("Backfilling candles from swaps", {
        pairs: pairs.length,
        resumeAt: startIdx,
        from: bounds.minTs,
        to: bounds.maxTs,
      });

      let buckets = 0;
      for (let i = startIdx; i < pairs.length; i++) {
        if (this.stopped) {
          this.logger.info("Candle backfill paused by shutdown; checkpoint will resume", {
            at: i,
            of: pairs.length,
          });
          return;
        }
        if (this.client && (i - startIdx) % LAG_GATE_EVERY === 0) {
          const ok = await waitWhileDexLiveLagHigh(
            () => !this.stopped,
            this.client,
            this.meta,
            this.logger,
            this.gateSleepMs,
            "Candle backfill",
            (ms) => this.background.sleep(ms),
          );
          if (!ok) return; // stopped while yielding
        }
        const pair = pairs[i];
        for (const intervalSec of PERSISTED_CANDLE_INTERVALS) {
          const rows = await this.swaps.candles(pair, intervalSec, bounds.minTs, bounds.maxTs);
          // The bucket straddling bounds.maxTs still belongs to the LIVE
          // rollup: on a multi-hour walk it has folded in swaps newer than
          // this snapshot, and the authoritative replace below would erase
          // them permanently. Only complete buckets are ours to write.
          const complete = rows.filter((c) => c.time + intervalSec <= bounds.maxTs);
          if (complete.length === 0) continue;
          // The spread carries each bucket's open/close chain positions
          // (openBlock/.../closeLogIndex) into the upsert, seeding the
          // out-of-order guards so post-rebuild replays settle correctly.
          await this.candles.upsertMany(complete.map((c) => ({ ...c, pair, intervalSec })));
          buckets += complete.length;
        }
        if ((i + 1) % CURSOR_EVERY === 0 || i === pairs.length - 1) {
          await this.meta.set(CURSOR_KEY, pair);
        }
        this.tracker?.update("candles", {
          current: i + 1,
          progressPercent: ((i + 1) / pairs.length) * 100,
          detail: `${i + 1}/${pairs.length} pairs · ${buckets.toLocaleString()} buckets`,
        });
      }

      await this.meta.set(META_KEY, "1");
      // Clear the checkpoint so a forced rebuild (operator deletes META_KEY)
      // actually re-walks — a surviving cursor would no-op the rebuild and
      // re-arm the pruner against unrebuilt data. Empty = falsy under the
      // resume guard; IMetaRepository has no delete().
      await this.meta.set(CURSOR_KEY, "");
      this.tracker?.complete("candles", `${buckets.toLocaleString()} candle buckets`);
      this.logger.info("Candle backfill complete", { pairs: pairs.length, buckets });
    } catch (err) {
      this.tracker?.fail("candles", err instanceof Error ? err.message : String(err));
      this.background.logFailure(this.logger, "error", "Candle backfill failed (will retry on next restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
