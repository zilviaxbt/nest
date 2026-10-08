import type { ISwapRepository } from "../interfaces";

/** The native/USD rate that was in force at past moments. */
export interface IHistoricalNativeUsd {
  /** One entry per distinct requested unix-second ts; null = no trustworthy rate then. */
  ratesAt(ts: readonly number[]): Promise<Map<number, number | null>>;
}

/**
 * A reference trade older than this does not stand for the rate at `ts`
 * (the live tail's own rate is at most 15 s stale). Past it the swap is
 * written unpriced in USD rather than at a rate from another moment.
 */
export const HISTORICAL_RATE_MAX_AGE_SEC = 900;
/**
 * Reference trades smaller than this (WETH) are ignored: below it a
 * 6-decimal stable leg rounds the execution price by whole percents.
 */
export const HISTORICAL_RATE_MIN_NATIVE = 0.01;
/** The rate is the median of up to this many latest qualifying reference trades. */
export const HISTORICAL_RATE_SAMPLE = 5;
/** Same plausibility band PriceService applies to the live reference rate. */
const MIN_ETH_USD = 50;
const MAX_ETH_USD = 50_000;
/** Cap on reference rows read per call; a truncated read prices nothing past its last row. */
const TRAIL_LIMIT = 50_000;

export interface HistoricalNativeUsdDeps {
  /**
   * The pool PriceService derives the live rate from
   * (PriceService.nativeUsdReferencePool). `atTs`, the newest moment asked
   * for, names the pool when the wall clock finds none (a catch-up more than
   * a day behind).
   */
  readonly referencePool: (atTs?: number) => Promise<string | null>;
  readonly swaps: Pick<ISwapRepository, "priceTrail">;
}

/**
 * Native/USD at past moments, from the live reference pool's own stored
 * trades: their `swaps.price` is WETH per stable computed from the trade's
 * legs alone (no valuation-time state), so 1/price is the rate each trade
 * executed at. The rate at `ts` is the median over the latest
 * HISTORICAL_RATE_SAMPLE qualifying trades at or before `ts` and no older
 * than HISTORICAL_RATE_MAX_AGE_SEC — the historical twin of the live rate,
 * which is that pool's state after its latest trade. No reference, no recent
 * trade, or an implausible value all yield null.
 */
export class HistoricalNativeUsd implements IHistoricalNativeUsd {
  constructor(private readonly deps: HistoricalNativeUsdDeps) {}

  public async ratesAt(ts: readonly number[]): Promise<Map<number, number | null>> {
    const wanted = [...new Set(ts)].sort((a, b) => a - b);
    const out = new Map<number, number | null>(wanted.map((t) => [t, null]));
    if (wanted.length === 0) return out;
    const fromTs = wanted[0];
    const toTs = wanted[wanted.length - 1];
    const pool = await this.deps.referencePool(toTs);
    if (!pool) return out;

    const trail = await this.deps.swaps.priceTrail(
      pool,
      { lookbackFromTs: fromTs - HISTORICAL_RATE_MAX_AGE_SEC, fromTs, toTs },
      { minNative: HISTORICAL_RATE_MIN_NATIVE, before: HISTORICAL_RATE_SAMPLE, limit: TRAIL_LIMIT },
    );
    const inSpan = trail.reduce((n, r) => (r.ts >= fromTs ? n + 1 : n), 0);
    const knownThrough = inSpan >= TRAIL_LIMIT ? trail[trail.length - 1].ts : toTs;

    let last = -1;
    for (const t of wanted) {
      while (last + 1 < trail.length && trail[last + 1].ts <= t) last++;
      if (last < 0 || t > knownThrough) continue;
      const sample: number[] = [];
      for (let k = last; k >= 0 && sample.length < HISTORICAL_RATE_SAMPLE; k--) {
        if (t - trail[k].ts > HISTORICAL_RATE_MAX_AGE_SEC) break;
        sample.push(trail[k].price);
      }
      if (sample.length === 0) continue;
      const rate = 1 / median(sample);
      if (Number.isFinite(rate) && rate >= MIN_ETH_USD && rate <= MAX_ETH_USD) out.set(t, rate);
    }
    return out;
  }
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
