import type { IPairRepository, ITraderStatsRepository } from "../interfaces";
import type { Swap } from "../types";

/**
 * Incrementally roll each swap into the persistent per-pair / per-trader
 * leaderboard. Survives raw-swap pruning.
 *
 * Side orientation matches AnalyticsService.buildTrade: the non-WETH side is
 * the "base"; base leaving the pool (amountOut of base > 0) is a trader buy.
 */
export class TraderRollupService {
  private readonly wnative: string;

  constructor(
    private readonly traderStats: ITraderStatsRepository,
    private readonly pairs: IPairRepository,
    wrappedNative: string,
  ) {
    this.wnative = wrappedNative.toLowerCase();
  }

  public async applySwap(swap: Swap): Promise<void> {
    await this.applyMany([swap]);
  }

  /**
   * `target` lets SwapIndexer.flush point the write at a TRANSACTION-BOUND
   * trader-stats repo (tx.traderStats) so the rollup commits atomically with
   * the swap insert; standalone callers omit it and get the service's own repo.
   * (The pair reads stay on the service's own pairs repo — read-only, so they
   * do not need to ride the transaction.)
   */
  public async applyMany(swaps: Swap[], target: ITraderStatsRepository = this.traderStats): Promise<void> {
    if (swaps.length === 0) return;

    const pairCache = new Map<string, Awaited<ReturnType<IPairRepository["get"]>>>();
    const deltas: Array<{
      pair: string;
      trader: string;
      buyVolumeUsd: number;
      sellVolumeUsd: number;
      buyCount: number;
      sellCount: number;
      netNative: number;
      ts: number;
    }> = [];

    for (const swap of swaps) {
      const trader = (swap.recipient || swap.sender || "").toLowerCase();
      if (!trader || !/^0x[a-f0-9]{40}$/.test(trader)) continue;

      let pair = pairCache.get(swap.pair);
      if (pair === undefined) {
        pair = await this.pairs.get(swap.pair);
        pairCache.set(swap.pair, pair);
      }
      if (!pair) continue;

      const baseIsToken0 = this.baseIsToken0(pair.token0, pair.token1);
      const baseOut = Number(baseIsToken0 ? swap.amount0Out : swap.amount1Out);
      const isBuy = baseOut > 0;
      const usd = Number.isFinite(swap.amountUsd ?? NaN) ? (swap.amountUsd as number) : 0;
      const native = Number.isFinite(swap.amountNative ?? NaN) ? (swap.amountNative as number) : 0;

      deltas.push({
        pair: swap.pair.toLowerCase(),
        trader,
        buyVolumeUsd: isBuy ? usd : 0,
        sellVolumeUsd: isBuy ? 0 : usd,
        buyCount: isBuy ? 1 : 0,
        sellCount: isBuy ? 0 : 1,
        netNative: isBuy ? native : -native,
        ts: swap.ts,
      });
    }

    await target.applyMany(deltas);
  }

  private baseIsToken0(token0: string, token1: string): boolean {
    if (token1 === this.wnative) return true;
    if (token0 === this.wnative) return false;
    return true;
  }
}
