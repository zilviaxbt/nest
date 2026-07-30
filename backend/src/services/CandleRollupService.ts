import type { ICandleRepository } from "../interfaces";
import type { Swap } from "../types";
import { PERSISTED_CANDLE_INTERVALS } from "../database/repositories/CandleRepository";

/** Incrementally roll swap prices into persisted OHLC buckets. */
export class CandleRollupService {
  constructor(private readonly candles: ICandleRepository) {}

  public async applySwap(swap: Swap): Promise<void> {
    const price = swap.priceUsd ?? swap.price;
    if (price == null || !Number.isFinite(price)) return;

    const volume = swap.amountUsd ?? swap.amountNative ?? 0;
    const pair = swap.pair.toLowerCase();

    for (const intervalSec of PERSISTED_CANDLE_INTERVALS) {
      const bucket = swap.ts - (swap.ts % intervalSec);
      await this.candles.touch(pair, intervalSec, bucket, price, volume);
    }
  }

  public async applyMany(swaps: Swap[]): Promise<void> {
    for (const swap of swaps) await this.applySwap(swap);
  }
}
