import { describe, expect, it } from "vitest";
import { poolSchema } from "@/lib/types";
import type { Pool } from "@/lib/types";
import { sortPools, type PoolSortBy } from "./sort-pools";

/**
 * These pin CURRENT ordering behavior for the search page, watchlist, and
 * PairList — including the fallback chains (mcap → fdv, tvl → raw reserve sum)
 * that are the likeliest targets of a well-meaning "fix" that silently flips
 * list order. Fixtures go through poolSchema so they carry exactly the shapes
 * the API delivers, numericish fields as strings included.
 */

function pool(symbol: string, overrides: Record<string, unknown> = {}): Pool {
  return poolSchema.parse({
    pool_name: `${symbol}/WETH/3000`,
    token0: symbol,
    token1: "WETH",
    fee: 3000,
    ...overrides,
  });
}

function symbols(pools: Pool[]): string[] {
  return pools.map((p) => p.pool_name.split("/")[0]);
}

describe("sortPools ordering", () => {
  it("sorts by market cap, highest first, parsing string values", () => {
    const out = sortPools(
      [
        pool("A", { market_cap_usd: 100 }),
        pool("B", { market_cap_usd: "2500" }),
        pool("C", { market_cap_usd: 700 }),
      ],
      "mcap"
    );
    expect(symbols(out)).toEqual(["B", "C", "A"]);
  });

  it("mcap falls back to fdv only when market_cap_usd is missing or zero", () => {
    // Pinned: a 0-mcap pool ranked by its fdv can outrank a genuinely small
    // mcap, and a positive mcap wins over its own much larger fdv.
    const out = sortPools(
      [
        pool("A", { market_cap_usd: 100, fdv_usd: 999_999 }),
        pool("B", { market_cap_usd: 0, fdv_usd: 500 }),
        pool("C", { fdv_usd: 300 }),
      ],
      "mcap"
    );
    expect(symbols(out)).toEqual(["B", "C", "A"]);
  });

  it("sorts by 24h volume; pools without volume sink to the end", () => {
    const out = sortPools(
      [
        pool("A"),
        pool("B", { volume_24h_usd: "10.5" }),
        pool("C", { volume_24h_usd: 900 }),
      ],
      "volume"
    );
    expect(symbols(out)).toEqual(["C", "B", "A"]);
  });

  it("tvl falls back to the raw reserve sum — token quantities, not USD — when tvl_usd is absent", () => {
    // Pinned as current, intentional behavior: a pool with no tvl_usd is keyed
    // by token0_amount + token1_amount, a mixed-unit number that can outrank a
    // real (smaller) USD tvl.
    const out = sortPools(
      [
        pool("A", { tvl_usd: "5" }),
        pool("B", { token0_amount: "3", token1_amount: "4" }),
      ],
      "tvl"
    );
    expect(symbols(out)).toEqual(["B", "A"]);
  });

  it("sorts by apr", () => {
    const out = sortPools(
      [pool("A", { apr_24h: "1.5" }), pool("B", { apr_24h: 12 })],
      "apr"
    );
    expect(symbols(out)).toEqual(["B", "A"]);
  });

  it("reserves uses the token quantity sum even when tvl_usd exists", () => {
    const out = sortPools(
      [
        pool("A", { tvl_usd: 1000, token0_amount: 1, token1_amount: 1 }),
        pool("B", { token0_amount: "5", token1_amount: "5" }),
      ],
      "reserves"
    );
    expect(symbols(out)).toEqual(["B", "A"]);
  });

  it("recent parses ISO strings and Date objects, sinking null or unparseable dates to the end", () => {
    const out = sortPools(
      [
        pool("C", { updated_at: null }),
        pool("A", { updated_at: "2026-08-21T00:00:00Z" }),
        pool("D", { updated_at: "not-a-date" }),
        pool("B", { updated_at: new Date("2026-08-22T00:00:00Z") }),
      ],
      "recent"
    );
    expect(symbols(out)).toEqual(["B", "A", "C", "D"]);
  });

  it("an unknown sort key falls back to market cap", () => {
    const out = sortPools(
      [pool("A", { market_cap_usd: 1 }), pool("B", { market_cap_usd: 2 })],
      "bogus" as PoolSortBy
    );
    expect(symbols(out)).toEqual(["B", "A"]);
  });
});

describe("sortPools contract", () => {
  it("returns a new array and leaves the input order untouched", () => {
    const input = [pool("LOW", { market_cap_usd: 1 }), pool("HIGH", { market_cap_usd: 2 })];
    const out = sortPools(input, "mcap");
    expect(out).not.toBe(input);
    expect(symbols(input)).toEqual(["LOW", "HIGH"]);
    expect(symbols(out)).toEqual(["HIGH", "LOW"]);
  });

  it("preserves input order between equal keys (stable tie-break)", () => {
    const tied = [
      pool("A", { volume_24h_usd: 100 }),
      pool("B", { volume_24h_usd: 100 }),
      pool("C", { volume_24h_usd: 100 }),
    ];
    expect(symbols(sortPools(tied, "volume"))).toEqual(["A", "B", "C"]);
    expect(symbols(sortPools([...tied].reverse(), "volume"))).toEqual(["C", "B", "A"]);
  });
});
