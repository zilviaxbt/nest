import type { Contracts } from "../chain";
import type {
  IBackfillTracker,
  IChainClient,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
} from "../interfaces";
import { waitWhileDexLiveLagHigh } from "../indexer/dexLivePriority";
import { BackgroundWork } from "../lifecycle/BackgroundWork";

/** Classic V2 pairs all charge 0.30%; no read is needed to know it. */
const V2_FEE_TIER = 3000;

/**
 * Pools read per lag check. `fee()` is a tiny immutable call, so the cost here is
 * round-trip latency, not compute — issuing them one at a time left the indexer's
 * RPC concurrency (~61 at the configured budget) almost entirely idle.
 *
 * Kept well under that budget on purpose: the chain client's own limiter queues
 * anything above it, and the live tail needs headroom it will not get if this
 * saturates the pool.
 */
const BATCH_SIZE = 30;

/**
 * One-time backfill of `pairs.fee_tier` for pools indexed before the tier was
 * recorded.
 *
 * Without this the column only ever fills for NEW pools: PairService.ensure returns
 * early when a pair already exists, so the on-chain read in fetchAndStore never runs
 * again for the ~45k pools already in the table. Those would render an unknown fee
 * forever, which is the same gap as the old hardcoded 3000 wearing different
 * clothes.
 *
 * V2 rows are filled without touching the chain. Only V3 needs a `fee()` read, and
 * the tier is immutable, so this is genuinely one-time per pool.
 */
export class FeeTierBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  /**
   * Cancellation flag, not a started flag — `stop()` clears it to abandon a pass
   * mid-flight. It starts true so `run()` is a self-contained pass rather than
   * something that silently no-ops unless `start()` scheduled it.
   */
  private running = true;
  private scheduled?: ReturnType<typeof setTimeout>;
  /** The pass, for stop() to wait on. */
  private readonly background = new BackgroundWork();

  constructor(
    private readonly pairs: IPairRepository,
    private readonly contracts: Contracts,
    private readonly client: IChainClient,
    private readonly meta: IMetaRepository,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("fee-tier-backfill");
  }

  public async start(): Promise<void> {
    this.running = true;
    this.background.reset();
    // Staggered behind the other startup backfills so they do not contend for the
    // same RPC budget in the first seconds after boot. unref'd and cleared on stop
    // so a shutdown inside that window is not held open by a pending backfill.
    this.scheduled = setTimeout(() => this.background.run(() => this.run()), 35_000);
    this.scheduled.unref?.();
  }

  /** Resolves once the pass has stopped at its next pair or batch. */
  public async stop(): Promise<void> {
    this.running = false;
    if (this.scheduled) {
      clearTimeout(this.scheduled);
      this.scheduled = undefined;
    }
    await this.background.settle();
  }

  /** One full backfill pass. Public so it can be driven directly under test. */
  public async run(): Promise<void> {
    const missing = (await this.pairs.list(200_000)).filter((p) => p.feeTier == null);
    if (missing.length === 0) {
      this.tracker?.markComplete("feeTier", "All pairs have a fee tier");
      this.logger.debug("No pairs need fee-tier backfill");
      return;
    }

    // Free half first: every V2 pair is 0.30% by construction. V4 is excluded
    // BOTH ways: a null-tier v4 row means the dynamic-fee flag (stamping 3000
    // would be a lie), and its synthetic address answers no fee() call either.
    const v2 = missing.filter((p) => p.version !== "v3" && p.version !== "v4");
    for (const pair of v2) {
      if (!this.running) return;
      await this.pairs.upsert({ ...pair, feeTier: V2_FEE_TIER });
    }
    if (v2.length > 0) {
      this.logger.info("Filled V2 fee tiers without RPC", { count: v2.length });
    }

    // Most-recently-traded first. The repository lists newest-created first, but
    // the pools a user actually sees are the established, liquid ones — and a swap
    // does NOT re-resolve a pair that already exists, so activity alone never fills
    // the tier. Without this ordering the visible pools would be backfilled last.
    const v3 = missing
      .filter((p) => p.version === "v3")
      .sort((a, b) => b.lastTs - a.lastTs);
    if (v3.length === 0) {
      this.tracker?.markComplete("feeTier", `${v2.length} V2 pairs filled`);
      return;
    }

    this.tracker?.start("feeTier", v3.length, "Reading fee() on-chain");
    this.logger.info("Backfilling V3 fee tiers", { count: v3.length, batchSize: BATCH_SIZE });
    let filled = 0;
    for (let i = 0; i < v3.length; i += BATCH_SIZE) {
      if (!this.running) break;
      // Once per BATCH, not once per pool. dexLiveLagBlocks() calls getBlockNumber(),
      // so a per-pool check spent an RPC round-trip on the gate for every round-trip
      // of actual work — half the budget went to asking permission.
      const ok = await waitWhileDexLiveLagHigh(
        () => this.running,
        this.client,
        this.meta,
        this.logger,
        5_000,
        "Fee tier backfill",
        (ms) => this.background.sleep(ms),
      );
      if (!ok) break;

      const batch = v3.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (pair) => {
          try {
            const feeTier = await this.contracts.getFeeTier(pair.address);
            return feeTier > 0 ? { pair, feeTier } : null;
          } catch (err) {
            // A pool that will not answer fee() keeps a null tier and renders as
            // unknown, which is the honest outcome — better than assuming a tier.
            this.logger.debug("Fee-tier backfill failed for pair", {
              address: pair.address,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          }
        }),
      );
      for (const hit of results) {
        if (!hit) continue;
        await this.pairs.upsert({ ...hit.pair, feeTier: hit.feeTier });
        filled++;
      }

      const done = Math.min(i + BATCH_SIZE, v3.length);
      this.tracker?.update("feeTier", {
        current: done,
        progressPercent: (done / v3.length) * 100,
        detail: `${filled}/${v3.length} filled`,
      });
    }
    this.tracker?.complete("feeTier", `${filled} V3 pairs updated`);
  }
}
