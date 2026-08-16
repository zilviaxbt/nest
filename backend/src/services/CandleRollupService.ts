import type { CandleBucketDelta, ICandleRepository } from "../interfaces";
import type { Swap } from "../types";
import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";
import { chainBefore } from "./swapOrder";

/** A bucket delta plus the chain-position extremes it was folded from. */
interface FoldedBucket {
  delta: CandleBucketDelta;
  /** Swap currently supplying `open` (chain-earliest seen so far). */
  openAt: Swap;
  /** Swap currently supplying `close` (chain-latest seen so far). */
  closeAt: Swap;
}

/** Incrementally roll swap prices into persisted OHLC buckets. */
export class CandleRollupService {
  constructor(private readonly candles: ICandleRepository) {}

  public async applySwap(swap: Swap): Promise<void> {
    await this.applyMany([swap]);
  }

  /**
   * Fold the whole batch into one delta per (pair, interval, bucket) and hand
   * the repository a single batched write. The per-swap `touch` this replaces
   * cost one INSERT..ON CONFLICT round trip per swap per interval (6 intervals
   * = 3,000 round trips for a 500-swap flush) — the dominant serial cost behind
   * the live-tail lag.
   *
   * Ordering: the batch arrives in COMPLETION order, not chain order (LogPoller
   * dispatches with mapWithConcurrency, so SwapIndexer.pending is scrambled).
   * Open/close are therefore chosen by explicit (block, logIndex), never by
   * array position. The old per-row path trusted arrival order and let `close`
   * wobble on scrambled batches; the fold fixes that as a side effect.
   *
   * `target` lets SwapIndexer.flush point the write at a TRANSACTION-BOUND
   * candles repo (tx.candles) so the rollup commits atomically with the swap
   * insert; standalone callers omit it and get the service's own repo.
   */
  public async applyMany(swaps: Swap[], target: ICandleRepository = this.candles): Promise<void> {
    const folded = new Map<string, FoldedBucket>();

    for (const swap of swaps) {
      const price = swap.priceUsd ?? swap.price;
      if (price == null || !Number.isFinite(price)) continue;

      const volume = swap.amountUsd ?? swap.amountNative ?? 0;
      const pair = swap.pair.toLowerCase();

      for (const intervalSec of PERSISTED_CANDLE_INTERVALS) {
        const bucket = swap.ts - (swap.ts % intervalSec);
        const key = `${pair}|${intervalSec}|${bucket}`;
        const cur = folded.get(key);
        if (!cur) {
          folded.set(key, {
            delta: {
              pair,
              intervalSec,
              time: bucket,
              open: price,
              high: price,
              low: price,
              close: price,
              volume,
            },
            openAt: swap,
            closeAt: swap,
          });
          continue;
        }
        const d = cur.delta;
        d.high = Math.max(d.high, price);
        d.low = Math.min(d.low, price);
        d.volume += volume;
        if (chainBefore(swap, cur.openAt)) {
          d.open = price;
          cur.openAt = swap;
        }
        if (chainBefore(cur.closeAt, swap)) {
          d.close = price;
          cur.closeAt = swap;
        }
      }
    }

    if (folded.size === 0) return;
    await target.touchMany([...folded.values()].map((f) => f.delta));
  }
}
