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

/** Classic V2 pairs all charge 0.30%; no read is needed to know it. */
const V2_FEE_TIER = 3000;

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
  private running = false;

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
    // Staggered behind the other startup backfills so they do not contend for the
    // same RPC budget in the first seconds after boot.
    setTimeout(() => void this.run(), 35_000);
  }

  public async stop(): Promise<void> {
    this.running = false;
  }

  private async run(): Promise<void> {
    const missing = (await this.pairs.list(200_000)).filter((p) => p.feeTier == null);
    if (missing.length === 0) {
      this.tracker?.markComplete("feeTier", "All pairs have a fee tier");
      this.logger.debug("No pairs need fee-tier backfill");
      return;
    }

    // Free half first: every V2 pair is 0.30% by construction.
    const v2 = missing.filter((p) => p.version !== "v3");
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
    this.logger.info("Backfilling V3 fee tiers", { count: v3.length });
    let filled = 0;
    for (let i = 0; i < v3.length; i++) {
      const pair = v3[i]!;
      if (!this.running) break;
      const ok = await waitWhileDexLiveLagHigh(
        () => this.running,
        this.client,
        this.meta,
        this.logger,
        5_000,
        "Fee tier backfill",
      );
      if (!ok) break;
      try {
        const feeTier = await this.contracts.getFeeTier(pair.address);
        if (feeTier > 0) {
          await this.pairs.upsert({ ...pair, feeTier });
          filled++;
        }
      } catch (err) {
        // A pool that will not answer fee() keeps a null tier and renders as
        // unknown, which is the honest outcome — better than assuming a tier.
        this.logger.debug("Fee-tier backfill failed for pair", {
          address: pair.address,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      this.tracker?.update("feeTier", {
        current: i + 1,
        progressPercent: ((i + 1) / v3.length) * 100,
        detail: `${filled}/${v3.length} filled`,
      });
    }
    this.tracker?.complete("feeTier", `${filled} V3 pairs updated`);
  }
}
