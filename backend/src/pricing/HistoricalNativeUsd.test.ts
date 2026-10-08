import { describe, expect, it } from "vitest";

import { makeEnv } from "../test/kit";
import type { Swap } from "../types";
import {
  HISTORICAL_RATE_MAX_AGE_SEC,
  HISTORICAL_RATE_MIN_NATIVE,
  HistoricalNativeUsd,
} from "./HistoricalNativeUsd";

/**
 * HistoricalNativeUsd over the real SQLite swaps store: the rate at a past
 * moment is read from the reference pool's own trades (WETH per stable), the
 * way the live rate is that pool's state after its latest trade.
 */

const REF = "0x9999999999999999999999999999999999999999";
let seq = 0;

function refTrade(ts: number, ethUsd: number, over: Partial<Swap> = {}): Swap {
  seq++;
  return {
    id: `${seq}-0`,
    pair: REF,
    block: seq,
    ts,
    txHash: `0x${seq.toString(16)}`,
    logIndex: 0,
    sender: "0xs",
    recipient: "",
    amount0In: "1",
    amount1In: "0",
    amount0Out: "0",
    amount1Out: "1",
    price: 1 / ethUsd,
    priceUsd: null,
    amountNative: 1,
    amountUsd: null,
    ...over,
  };
}

async function history(trades: Swap[], reference: string | null = REF) {
  const env = makeEnv();
  await env.repos.swaps.insertMany(trades);
  return new HistoricalNativeUsd({ referencePool: async () => reference, swaps: env.repos.swaps });
}

describe("HistoricalNativeUsd", () => {
  it("is the median of the latest reference trades at or before each moment", async () => {
    const h = await history([
      refTrade(1_000, 2000),
      refTrade(1_010, 2010),
      refTrade(1_020, 9000), // one outlier (a big-impact fill) cannot move a median of five
      refTrade(1_030, 2030),
      refTrade(1_040, 2040),
      refTrade(1_100, 3000),
    ]);
    const rates = await h.ratesAt([1_045, 1_040, 1_100]);
    expect(rates.get(1_045)).toBeCloseTo(2030, 6);
    expect(rates.get(1_040)).toBeCloseTo(2030, 6);
    // Trades after the moment never leak in; at 1,100 the window is 1,010..1,100.
    expect(rates.get(1_100)).toBeCloseTo(2040, 6);
  });

  it("finds the latest trades below the requested span, not only inside it", async () => {
    const h = await history([refTrade(500, 1500), refTrade(510, 1600), refTrade(520, 1700)]);
    const rates = await h.ratesAt([800, 900]);
    expect(rates.get(800)).toBeCloseTo(1600, 6);
    expect(rates.get(900)).toBeCloseTo(1600, 6);
  });

  it("is null once the latest reference trade is older than the max age", async () => {
    const h = await history([refTrade(1_000, 2000)]);
    const rates = await h.ratesAt([1_000 + HISTORICAL_RATE_MAX_AGE_SEC, 1_001 + HISTORICAL_RATE_MAX_AGE_SEC, 999]);
    expect(rates.get(1_000 + HISTORICAL_RATE_MAX_AGE_SEC)).toBeCloseTo(2000, 6);
    expect(rates.get(1_001 + HISTORICAL_RATE_MAX_AGE_SEC)).toBeNull();
    expect(rates.get(999)).toBeNull();
  });

  it("ignores dust and unpriced reference trades", async () => {
    const h = await history([
      refTrade(1_000, 2000),
      refTrade(1_010, 60_000_000, { amountNative: HISTORICAL_RATE_MIN_NATIVE / 10 }),
      refTrade(1_020, 1, { price: null }),
    ]);
    expect((await h.ratesAt([1_030])).get(1_030)).toBeCloseTo(2000, 6);
  });

  it("refuses an implausible rate and answers null without a reference pool", async () => {
    const absurd = await history([refTrade(1_000, 5_000_000)]);
    expect((await absurd.ratesAt([1_000])).get(1_000)).toBeNull();
    const none = await history([refTrade(1_000, 2000)], null);
    expect([...(await none.ratesAt([1_000, 1_005])).values()]).toEqual([null, null]);
  });

  it("asks for the reference pool at the newest moment it prices", async () => {
    const env = makeEnv();
    await env.repos.swaps.insertMany([refTrade(1_000, 2000)]);
    const asked: Array<number | undefined> = [];
    const h = new HistoricalNativeUsd({
      // PriceService judges the pool at the wall clock and falls back to this
      // time when the wall clock finds none (a catch-up more than a day behind).
      referencePool: async (atTs?: number) => {
        asked.push(atTs);
        return REF;
      },
      swaps: env.repos.swaps,
    });
    expect((await h.ratesAt([1_010, 1_005])).get(1_010)).toBeCloseTo(2000, 6);
    expect(asked).toEqual([1_010]);
  });
});
