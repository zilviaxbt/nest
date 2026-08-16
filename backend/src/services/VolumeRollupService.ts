import type { IPairHourlyRepository, PairHourlyDelta } from "../interfaces";
import type { Swap } from "../types";
import { chainBefore } from "./swapOrder";

/** An hourly delta plus the chain-position extremes it was folded from. */
interface FoldedHour {
  delta: PairHourlyDelta;
  /** PRICED swap currently supplying `priceOpen` (chain-earliest); undefined until one lands. */
  openAt: Swap | undefined;
  /** PRICED swap currently supplying `priceClose` (chain-latest); undefined until one lands. */
  closeAt: Swap | undefined;
}

/** Native-ratio price of a swap, or null when it has none. */
function ratioPrice(swap: Swap): number | null {
  // pair_hourly's price_open/price_close are NATIVE-RATIO terms (`swaps.price`,
  // matching hourlyBuckets' rebuild SQL). NEVER fall back to priceUsd: one
  // USD-priced point inside a ratio series is the same unit-mixing disease as
  // the candle rollup's old native fallback — 24h price-change math divides
  // open into close, which only cancels units when both sides share one.
  const p = swap.price;
  return p != null && Number.isFinite(p) ? p : null;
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
   * Volumes/tx_count fold EVERY swap (each volume column is single-unit on its
   * own), but priceOpen/priceClose come only from swaps that actually carry a
   * native-ratio price — an unpriced swap can hold neither side, and a batch
   * with no priced swap ships null prices with null positions, which the store
   * ignores for the price columns.
   *
   * Ordering: the batch arrives in COMPLETION order, not chain order, so
   * priceOpen/priceClose are chosen by explicit (block, logIndex), and each
   * delta carries those positions so the store can apply the same
   * earlier-claims-open / later-claims-close rule ACROSS flushes (GapReplayer
   * legitimately delivers chain-older batches after the live tail).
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
      const price = ratioPrice(swap);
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
            openBlock: price != null ? swap.block : null,
            openLogIndex: price != null ? swap.logIndex : null,
            closeBlock: price != null ? swap.block : null,
            closeLogIndex: price != null ? swap.logIndex : null,
          },
          openAt: price != null ? swap : undefined,
          closeAt: price != null ? swap : undefined,
        });
        continue;
      }
      const d = cur.delta;
      d.volumeUsd += volumeUsd;
      d.volumeNative += volumeNative;
      d.txCount += 1;
      if (price == null) continue;
      if (cur.openAt === undefined || chainBefore(swap, cur.openAt)) {
        d.priceOpen = price;
        d.openBlock = swap.block;
        d.openLogIndex = swap.logIndex;
        cur.openAt = swap;
      }
      if (cur.closeAt === undefined || chainBefore(cur.closeAt, swap)) {
        d.priceClose = price;
        d.closeBlock = swap.block;
        d.closeLogIndex = swap.logIndex;
        cur.closeAt = swap;
      }
    }

    if (folded.size === 0) return;
    await target.touchMany([...folded.values()].map((f) => f.delta));
  }
}
