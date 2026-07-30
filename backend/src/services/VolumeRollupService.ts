import type { IPairHourlyRepository } from "../interfaces";
import type { Swap } from "../types";

/** Incrementally roll swaps into hourly volume/price buckets. */
export class VolumeRollupService {
  constructor(private readonly pairHourly: IPairHourlyRepository) {}

  public async applySwap(swap: Swap): Promise<void> {
    const hour = swap.ts - (swap.ts % 3600);
    const volumeUsd = swap.amountUsd ?? 0;
    const volumeNative = swap.amountNative ?? 0;
    const price = swap.price ?? swap.priceUsd ?? null;
    await this.pairHourly.touch(swap.pair, hour, volumeUsd, volumeNative, price);
  }

  public async applyMany(swaps: Swap[]): Promise<void> {
    for (const swap of swaps) await this.applySwap(swap);
  }
}
