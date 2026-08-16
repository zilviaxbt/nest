import type { IPairHourlyRepository, PairHourlyDelta } from "../interfaces";
import type { Swap } from "../types";
import { chainBefore } from "./swapOrder";

/** An hourly delta plus the chain-position extremes it was folded from. */
interface FoldedHour {
  delta: PairHourlyDelta;
  /** Swap currently supplying `priceOpen` (chain-earliest seen so far). */
  openAt: Swap;
  /** Swap currently supplying `priceClose` (chain-latest seen so far). */
  closeAt: Swap;
}

/** Incrementally roll swaps into hourly volume/price buckets. */
export class VolumeRollupService {
  constructor(private readonly pairHourly: IPairHourlyRepository) {}

  public async applySwap(swap: Swap): Promise<void> {
    await this.applyMany([swap]);
  }

  /**
   * Fold the whole batch into one delta per (pair, hour) and hand the
   * repository a single batched write, instead of one autocommit
   * INSERT..ON CONFLICT round trip per swap (tx_count += 1 each) — see
   * CandleRollupService.applyMany for why this path dominated flush latency.
   *
   * Ordering: the batch arrives in COMPLETION order, not chain order, so
   * priceOpen/priceClose are chosen by explicit (block, logIndex) — the old
   * per-row path let price_close land on whichever swap happened to finish
   * valuation last; the fold fixes that as a side effect.
   *
   * `target` lets SwapIndexer.flush point the write at a TRANSACTION-BOUND
   * pair_hourly repo (tx.pairHourly) so the rollup commits atomically with the
   * swap insert; standalone callers omit it and get the service's own repo.
   */
  public async applyMany(swaps: Swap[], target: IPairHourlyRepository = this.pairHourly): Promise<void> {
    const folded = new Map<string, FoldedHour>();

    for (const swap of swaps) {
      const hour = swap.ts - (swap.ts % 3600);
      const volumeUsd = swap.amountUsd ?? 0;
      const volumeNative = swap.amountNative ?? 0;
      const price = swap.price ?? swap.priceUsd ?? null;
      const pair = swap.pair.toLowerCase();

      const key = `${pair}|${hour}`;
      const cur = folded.get(key);
      if (!cur) {
        folded.set(key, {
          delta: {
            pair,
            hour,
            volumeUsd,
            volumeNative,
            txCount: 1,
            priceOpen: price,
            priceClose: price,
          },
          openAt: swap,
          closeAt: swap,
        });
        continue;
      }
      const d = cur.delta;
      d.volumeUsd += volumeUsd;
      d.volumeNative += volumeNative;
      d.txCount += 1;
      if (chainBefore(swap, cur.openAt)) {
        d.priceOpen = price;
        cur.openAt = swap;
      }
      if (chainBefore(cur.closeAt, swap)) {
        d.priceClose = price;
        cur.closeAt = swap;
      }
    }

    if (folded.size === 0) return;
    await target.touchMany([...folded.values()].map((f) => f.delta));
  }
}
