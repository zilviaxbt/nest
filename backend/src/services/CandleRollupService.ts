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
   * Units: the candle series is USD-DENOMINATED, and there is no parallel
   * native-denominated series. A swap without a USD valuation (priceUsd null —
   * e.g. the native/USD reference feed was briefly down) is therefore SKIPPED
   * entirely: contributing its native-ratio price instead would fold a value in
   * a different unit into the same additive bucket, permanently poisoning that
   * candle's low/high (a ~1e-x ratio next to ~1e2 USD prices). Its volume is
   * skipped along with it — same reasoning for amountNative vs amountUsd. The
   * honest cost is a gap: a bucket whose swaps all lacked USD pricing simply
   * never appears, and one that partially lacked it under-reports volume.
   * That is intended — a visible gap is recoverable (re-derivable from raw
   * swaps once pricing returns), a silently mixed-unit candle is not.
   *
   * Ordering: the batch arrives in COMPLETION order, not chain order (LogPoller
   * dispatches with mapWithConcurrency, so SwapIndexer.pending is scrambled).
   * Open/close are therefore chosen by explicit (block, logIndex), never by
   * array position. Each delta also CARRIES the chain position of its
   * open/close swap so the repository can apply the same rule across flushes —
   * batches legitimately arrive out of chain order between flushes too
   * (GapReplayer, backward history backfill), and the store must not let a
   * replayed old batch overwrite the true close. See ICandleRepository.
   *
   * `target` lets SwapIndexer.flush point the write at a TRANSACTION-BOUND
   * candles repo (tx.candles) so the rollup commits atomically with the swap
   * insert; standalone callers omit it and get the service's own repo.
   */
  public async applyMany(swaps: Swap[], target: ICandleRepository = this.candles): Promise<void> {
    const folded = new Map<string, FoldedBucket>();

    for (const swap of swaps) {
      // USD only — NEVER fall back to the native-ratio `price` (see above).
      // price <= 0 is excluded too: 0 is finite, and a malformed swap (zero
      // WETH-side raw amount) valuing to $0 would drag a candle's monotonic
      // MIN low to zero forever — the 2026-08-21 chart-wick post-mortem.
      const price = swap.priceUsd;
      if (price == null || !Number.isFinite(price) || price <= 0) continue;

      // USD only — NEVER fall back to amountNative (unit mixing, see above).
      const volume = swap.amountUsd ?? 0;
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
              openBlock: swap.block,
              openLogIndex: swap.logIndex,
              closeBlock: swap.block,
              closeLogIndex: swap.logIndex,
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
          d.openBlock = swap.block;
          d.openLogIndex = swap.logIndex;
          cur.openAt = swap;
        }
        if (chainBefore(cur.closeAt, swap)) {
          d.close = price;
          d.closeBlock = swap.block;
          d.closeLogIndex = swap.logIndex;
          cur.closeAt = swap;
        }
      }
    }

    if (folded.size === 0) return;
    await target.touchMany([...folded.values()].map((f) => f.delta));
  }
}
