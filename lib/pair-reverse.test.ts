import { describe, expect, it } from "vitest";
import { env } from "@/lib/env";
import type { Candle } from "@/lib/types";
import { invertCandles, shouldReversePair } from "./pair-reverse";

/**
 * These pin CURRENT behavior: shouldReversePair decides display direction on
 * PairTable, HotPairsSection, and the pair page, and invertCandles feeds the
 * pair-page price chart directly (PairDetailClient renders
 * `reversed ? invertCandles(candles) : candles`). Fixtures mirror what those
 * call sites pass: tokenDisplayName() symbols and token1-per-token0 candles.
 */

function candle(overrides: Partial<Candle> = {}): Candle {
  // A token priced in WETH — the shape that actually gets inverted in the app.
  return {
    time: 1_756_000_000,
    open: 0.0005,
    high: 0.00061,
    low: 0.00042,
    close: 0.00058,
    volume: 12.5,
    ...overrides,
  };
}

describe("shouldReversePair", () => {
  it("reverses when token0 is a quote and token1 is not", () => {
    expect(shouldReversePair("WETH", "NOXA")).toBe(true);
    expect(shouldReversePair("USDC", "NOXA")).toBe(true);
    expect(shouldReversePair("USDG", "NOXA")).toBe(true);
  });

  it("keeps direction when the quote is already second", () => {
    expect(shouldReversePair("NOXA", "WETH")).toBe(false);
    expect(shouldReversePair("NOXA", "USDT")).toBe(false);
  });

  it("never reverses a quote/quote pair — WETH-USDC keeps its listed order", () => {
    expect(shouldReversePair("WETH", "USDC")).toBe(false);
    expect(shouldReversePair("USDC", "WETH")).toBe(false);
  });

  it("never reverses when neither side is a quote", () => {
    expect(shouldReversePair("NOXA", "PEPE")).toBe(false);
  });

  it("matches quote symbols case-insensitively", () => {
    expect(shouldReversePair("weth", "noxa")).toBe(true);
    expect(shouldReversePair("noxa", "weth")).toBe(false);
  });

  it("treats the active chain's native currency symbol as a quote", () => {
    expect(shouldReversePair(env.NATIVE_CURRENCY_SYMBOL, "NOXA")).toBe(true);
    expect(shouldReversePair(env.NATIVE_CURRENCY_SYMBOL.toLowerCase(), "NOXA")).toBe(true);
  });
});

describe("invertCandles", () => {
  it("inverts each price and swaps high/low so the extremes stay extremes", () => {
    // The classic regression is inverting field-to-field (high: 1/c.high),
    // which yields high < low and garbage candles once prices move.
    const [out] = invertCandles([
      { time: 1_756_000_000, open: 2, close: 4, high: 5, low: 1, volume: 12.5 },
    ]);
    expect(out).toEqual({
      time: 1_756_000_000,
      open: 0.5,
      close: 0.25,
      high: 1, // 1 / low
      low: 0.2, // 1 / high
      volume: 12.5,
    });
  });

  it("keeps high >= open/close >= low on a realistic WETH-quoted candle", () => {
    const input = candle();
    const [out] = invertCandles([input]);
    expect(out.high).toBe(1 / input.low);
    expect(out.low).toBe(1 / input.high);
    expect(out.high).toBeGreaterThanOrEqual(Math.max(out.open, out.close));
    expect(out.low).toBeLessThanOrEqual(Math.min(out.open, out.close));
  });

  it("passes a candle with any zero field through untouched — same reference", () => {
    // Current behavior, pinned deliberately: the zero guard avoids Infinity
    // bars at the cost of leaving that one candle in raw (un-inverted) units
    // inside an otherwise inverted series.
    const flat = candle({ low: 0 });
    const series = [candle(), flat, candle({ time: 1_756_000_060 })];
    const out = invertCandles(series);
    expect(out[1]).toBe(flat);
    expect(out[0].open).toBe(1 / series[0].open);
    expect(out[2].open).toBe(1 / series[2].open);
  });

  it("returns a new array, leaves the input unmutated, and carries optional volume through", () => {
    const input = [candle()];
    const before = structuredClone(input);
    const out = invertCandles(input);
    expect(out).not.toBe(input);
    expect(input).toEqual(before);
    const [noVolume] = invertCandles([candle({ volume: undefined })]);
    expect(noVolume.volume).toBeUndefined();
  });
});
