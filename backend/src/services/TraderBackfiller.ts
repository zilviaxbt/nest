import type {
  IBackfillTracker,
  ILifecycle,
  ILogger,
  IMetaRepository,
  IPairRepository,
  ISwapRepository,
  ITraderStatsRepository,
} from "../interfaces";

export const META_TRADER_STATS_BACKFILLED = "traderStatsBackfilledFromSwaps";

/**
 * One-time seed of pair_trader_stats from retained hot swaps. Live ingest keeps
 * the rollup current after this completes.
 */
export class TraderBackfiller implements ILifecycle {
  private readonly logger: ILogger;
  private readonly wnative: string;

  constructor(
    private readonly swaps: ISwapRepository,
    private readonly traderStats: ITraderStatsRepository,
    private readonly pairs: IPairRepository,
    private readonly meta: IMetaRepository,
    wrappedNative: string,
    logger: ILogger,
    private readonly tracker?: IBackfillTracker,
  ) {
    this.logger = logger.child("trader-backfill");
    this.wnative = wrappedNative.toLowerCase();
  }

  public async start(): Promise<void> {
    if ((await this.meta.get(META_TRADER_STATS_BACKFILLED)) === "1") {
      this.tracker?.markComplete("trader-stats");
      this.logger.info("Skipped — trader stats already backfilled from swaps");
      return;
    }
    void this.run();
  }

  public async stop(): Promise<void> {}

  private async run(): Promise<void> {
    try {
      // Wait for ingest after a store cutover instead of marking complete on [].
      let pairAddrs = await this.swaps.distinctPairs();
      while (pairAddrs.length === 0) {
        this.logger.info("Waiting for swaps before trader-stats backfill");
        this.tracker?.update("trader-stats", { status: "pending", detail: "Waiting for swaps" });
        await new Promise((r) => setTimeout(r, 30_000));
        pairAddrs = await this.swaps.distinctPairs();
      }

      this.tracker?.start("trader-stats", pairAddrs.length, `${pairAddrs.length} pairs`);
      this.logger.info("Backfilling trader stats from swaps", { pairs: pairAddrs.length });

      let deltas = 0;
      for (let i = 0; i < pairAddrs.length; i++) {
        const pairAddr = pairAddrs[i];
        const pair = await this.pairs.get(pairAddr);
        if (!pair) {
          this.tracker?.update("trader-stats", {
            current: i + 1,
            progressPercent: ((i + 1) / pairAddrs.length) * 100,
          });
          continue;
        }

        const baseIsToken0 = this.baseIsToken0(pair.token0, pair.token1);
        // Scan a generous window (full hot retention) via activityRows from epoch.
        const rows = await this.swaps.activityRows(pairAddr, 0);
        const byTrader = new Map<
          string,
          {
            buyVolumeUsd: number;
            sellVolumeUsd: number;
            buyCount: number;
            sellCount: number;
            netNative: number;
            firstTs: number;
            lastTs: number;
          }
        >();

        for (const r of rows) {
          const trader = (r.recipient || r.sender || "").toLowerCase();
          if (!trader) continue;
          const baseOut = Number(baseIsToken0 ? r.amount0Out : r.amount1Out);
          const isBuy = baseOut > 0;
          const usd = Number.isFinite(r.amountUsd ?? NaN) ? (r.amountUsd as number) : 0;
          const native = Number.isFinite(r.amountNative ?? NaN) ? (r.amountNative as number) : 0;
          const prev = byTrader.get(trader) ?? {
            buyVolumeUsd: 0,
            sellVolumeUsd: 0,
            buyCount: 0,
            sellCount: 0,
            netNative: 0,
            firstTs: r.ts,
            lastTs: r.ts,
          };
          prev.buyVolumeUsd += isBuy ? usd : 0;
          prev.sellVolumeUsd += isBuy ? 0 : usd;
          prev.buyCount += isBuy ? 1 : 0;
          prev.sellCount += isBuy ? 0 : 1;
          prev.netNative += isBuy ? native : -native;
          prev.firstTs = Math.min(prev.firstTs, r.ts);
          prev.lastTs = Math.max(prev.lastTs, r.ts);
          byTrader.set(trader, prev);
        }

        const batch = [...byTrader.entries()].map(([trader, s]) => ({
          pair: pairAddr.toLowerCase(),
          trader,
          buyVolumeUsd: s.buyVolumeUsd,
          sellVolumeUsd: s.sellVolumeUsd,
          buyCount: s.buyCount,
          sellCount: s.sellCount,
          netNative: s.netNative,
          ts: s.lastTs,
        }));
        // applyMany adds — first backfill on empty table is fine; re-runs are
        // gated by the meta flag so we don't double-count.
        await this.traderStats.applyMany(batch);
        deltas += batch.length;

        this.tracker?.update("trader-stats", {
          current: i + 1,
          progressPercent: ((i + 1) / pairAddrs.length) * 100,
          detail: `${i + 1}/${pairAddrs.length} pairs · ${deltas.toLocaleString()} traders`,
        });
        await new Promise((r) => setImmediate(r));
      }

      await this.meta.set(META_TRADER_STATS_BACKFILLED, "1");
      this.tracker?.complete("trader-stats", `${deltas.toLocaleString()} trader rows`);
      this.logger.info("Trader stats backfill complete", { pairs: pairAddrs.length, deltas });
    } catch (err) {
      this.tracker?.fail("trader-stats", err instanceof Error ? err.message : String(err));
      this.logger.error("Trader stats backfill failed (will retry on next restart)", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private baseIsToken0(token0: string, token1: string): boolean {
    if (token1 === this.wnative) return true;
    if (token0 === this.wnative) return false;
    return true;
  }
}
