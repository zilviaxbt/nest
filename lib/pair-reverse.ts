/**
 * Pair display reversal utilities (chain-agnostic).
 * Quote symbols come from the active chain config via env-derived defaults.
 */

import type { Candle } from "@/lib/types";
import { env } from "@/lib/env";

const DEFAULT_QUOTES = new Set([
  env.NATIVE_CURRENCY_SYMBOL.toUpperCase(),
  "WETH",
  "USDC",
  "USDT",
  "DAI",
  "USDG",
]);

export function shouldReversePair(
  token0Display: string,
  token1Display: string
): boolean {
  const t0 = token0Display.toUpperCase();
  const t1 = token1Display.toUpperCase();
  return DEFAULT_QUOTES.has(t0) && !DEFAULT_QUOTES.has(t1);
}

export function invertCandles(candles: Candle[]): Candle[] {
  return candles.map((c) => {
    if (c.open === 0 || c.close === 0 || c.high === 0 || c.low === 0) {
      return c;
    }
    return {
      time: c.time,
      open: 1 / c.open,
      close: 1 / c.close,
      high: 1 / c.low,
      low: 1 / c.high,
      volume: c.volume,
    };
  });
}
