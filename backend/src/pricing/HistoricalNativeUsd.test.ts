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

/**
 * A SwapIndexer flush asks for the rates of a replayed range before it writes
 * the batch, and the batch holds the reference pool's own trades of the same
 * stretch. Those count exactly as they will once stored.
 */
describe("HistoricalNativeUsd with trades the caller has not stored yet", () => {
  /** `trades` as a flush holds them, before the write. */
  const unstored = (trades: Swap[]) =>
    trades.map((t) => ({ pair: t.pair, block: t.block, logIndex: t.logIndex, ts: t.ts, price: t.price, amountNative: t.amountNative }));
  /** A reference trade at chain position `block`. */
  const at = (block: number, ts: number, ethUsd: number) => refTrade(ts, ethUsd, { id: `${block}-0`, block });

  it("counts the reference pool's unstored trades exactly as it counts them once stored", async () => {
    const stored = [refTrade(1_000, 2000), refTrade(1_010, 2010)];
    const batch = [refTrade(1_020, 2020), refTrade(1_030, 2030), refTrade(1_040, 9000), refTrade(1_050, 2050)];
    const wanted = [995, 1_005, 1_025, 1_045, 1_050, 1_060, 1_951];
    const merged = await (await history(stored)).ratesAt(wanted, unstored(batch));
    const allStored = await (await history([...stored, ...batch])).ratesAt(wanted);
    expect([...merged]).toEqual([...allStored]);
    expect(merged.get(1_050)).toBeCloseTo(2030, 6);
    expect(merged.get(1_025)).toBeCloseTo(2010, 6);
    expect(merged.get(1_951)).toBeNull(); // 901 s after the last trade
  });

  it("counts a batch's trades alone when nothing is stored near them, and before the span too", async () => {
    // A replayed window's first swap, 2 s after the window's first reference trade.
    const h = await history([]);
    const rates = await h.ratesAt([1_002, 1_100], unstored([refTrade(1_000, 2000), refTrade(1_050, 2100)]));
    expect(rates.get(1_002)).toBeCloseTo(2000, 6);
    expect(rates.get(1_100)).toBeCloseTo(2 / (1 / 2000 + 1 / 2100), 6);
    // An unstored trade below the requested span still stands for the rate at its start.
    expect((await h.ratesAt([1_200], unstored([refTrade(1_000, 2000)]))).get(1_200)).toBeCloseTo(2000, 6);
  });

  it("counts a trade both stored and unstored once, as a replay over ingested blocks holds it", async () => {
    const stored = [refTrade(1_000, 2000), refTrade(1_010, 2100), refTrade(1_020, 2200)];
    const fresh = refTrade(1_030, 2300);
    const rates = await (await history(stored)).ratesAt([1_030], unstored([...stored, fresh]));
    // Once each: the median of four is the mean of the middle two prices.
    expect(rates.get(1_030)).toBeCloseTo(2 / (1 / 2100 + 1 / 2200), 9);
    expect(rates.get(1_030)).toBe((await (await history([...stored, fresh])).ratesAt([1_030])).get(1_030));
  });

  it("orders unstored trades among stored ones by chain position, as they will be stored", async () => {
    // Six trades in one second. The rate takes the latest five by chain
    // position, which leaves out block 1 (at 1,000 USD), not block 2.
    const trades = [at(1, 1_000, 1000), at(2, 1_000, 3000), at(3, 1_000, 2000), at(4, 1_000, 2000), at(5, 1_000, 2100), at(6, 1_000, 2200)];
    const stored = trades.filter((t) => t.block % 2 === 0);
    const held = trades.filter((t) => t.block % 2 === 1);
    const merged = (await (await history(stored)).ratesAt([1_000], unstored(held))).get(1_000);
    expect(merged).toBe((await (await history(trades)).ratesAt([1_000])).get(1_000));
    expect(merged).toBeCloseTo(2100, 6);
  });

  it("ignores another pool's trades, dust, unpriced trades and trades past the newest moment asked for", async () => {
    const h = await history([refTrade(1_000, 2000)]);
    const noise = unstored([
      refTrade(1_010, 9000, { pair: "0x8888888888888888888888888888888888888888" }),
      refTrade(1_011, 9000, { amountNative: HISTORICAL_RATE_MIN_NATIVE / 10 }),
      refTrade(1_012, 9000, { amountNative: null }),
      refTrade(1_013, 9000, { price: null }),
      refTrade(1_014, 9000, { price: 0 }),
      refTrade(1_101, 9000),
    ]);
    expect((await h.ratesAt([1_100], noise)).get(1_100)).toBeCloseTo(2000, 6);
  });

  it("matches the reference pool whatever the case of its address", async () => {
    const h = new HistoricalNativeUsd({
      referencePool: async () => "0xABCDEF0000000000000000000000000000000000",
      swaps: makeEnv().repos.swaps,
    });
    const held = unstored([refTrade(1_000, 2000, { pair: "0xabcdef0000000000000000000000000000000000" })]);
    expect((await h.ratesAt([1_000], held)).get(1_000)).toBeCloseTo(2000, 6);
  });
});
