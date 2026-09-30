import { describe, expect, it } from "vitest";

import type { TokenListingRebuildParams } from "../../interfaces";
import {
  bindPgListingRebuild,
  bindSqliteListingRebuild,
  LISTING_REBUILD_PG_SELECT,
  LISTING_REBUILD_PG_WRITE,
  LISTING_REBUILD_SQLITE_SELECT,
  SQLITE_HAS_CANDIDATES,
} from "./listingRebuildSql";

/**
 * Drift pin between the two dialects of the listing rebuild. The Postgres text
 * is what production runs; the SQLite text is what CI can execute against real
 * rows. They share a skeleton and a parameter set on purpose — this file fails
 * the moment one dialect grows a CTE, a column or a parameter the other lacks.
 */

/** Strip SQL comments so the pins look at code, not prose. */
function code(sql: string): string {
  return sql.replace(/--[^\n]*/g, "");
}

const params: TokenListingRebuildParams = {
  wrappedNative: "0xWETH",
  listedQuotes: ["0xWETH", "0xUSDG"],
  excludeStableBases: true,
  stableAddresses: ["0xDAI"],
  stableSymbols: ["usdc", "Usdt"],
  ethUsd: 2500,
  minLiquidityUsd: 50,
  wethDecimals: 18,
  now: 1_700_000_000,
};

describe("listing rebuild SQL texts", () => {
  it("walk the same CTE chain in the same order", () => {
    const order = (sql: string, names: string[]) =>
      names.map((n) => code(sql).search(new RegExp(`\\b${n} AS(?: MATERIALIZED)? \\(`)));
    const pg = order(LISTING_REBUILD_PG_SELECT, ["valued", "kept", "ranked", "agg", "fresh"]);
    const lite = order(LISTING_REBUILD_SQLITE_SELECT, ["cand", "valued", "kept", "ranked", "agg"]);
    for (const idx of [...pg, ...lite]) expect(idx).toBeGreaterThan(-1);
    expect([...pg].sort((a, b) => a - b)).toEqual(pg);
    expect([...lite].sort((a, b) => a - b)).toEqual(lite);
  });

  it("emit the same ten TokenListingRow columns", () => {
    const cols = [
      "primaryPool",
      "volume24hUsd",
      "volume24hNative",
      "txns24h",
      "priceChange24h",
      "liquidityUsd",
      "pairCount",
      "lastTs",
      "updatedAt",
    ];
    for (const c of cols) {
      expect(LISTING_REBUILD_PG_SELECT).toContain(`AS "${c}"`);
      expect(LISTING_REBUILD_SQLITE_SELECT).toContain(`AS ${c}`);
    }
    expect(LISTING_REBUILD_PG_SELECT).toMatch(/SELECT f\.address,/);
    expect(LISTING_REBUILD_SQLITE_SELECT).toMatch(/\nSELECT address,/);
  });

  it("Postgres references every positional parameter $1..$11 and no named ones", () => {
    for (const text of [LISTING_REBUILD_PG_SELECT, LISTING_REBUILD_PG_WRITE]) {
      const c = code(text);
      for (let i = 1; i <= 11; i++) expect(c).toMatch(new RegExp(`\\$${i}(?!\\d)`));
      expect(c).not.toMatch(/\$1[2-9]/);
      expect(c).not.toContain("@");
    }
    expect(bindPgListingRebuild(params)).toHaveLength(11);
  });

  it("SQLite references exactly the names the binder produces and no positional ones", () => {
    const bound = bindSqliteListingRebuild(params);
    const c = code(LISTING_REBUILD_SQLITE_SELECT);
    for (const name of Object.keys(bound)) expect(c).toContain(`@${name}`);
    const referenced = new Set([...c.matchAll(/@(\w+)/g)].map((m) => m[1]));
    expect([...referenced].sort()).toEqual(Object.keys(bound).sort());
    expect(c).not.toContain("$");
    expect(code(SQLITE_HAS_CANDIDATES)).toContain("@quotes");
  });

  it("binders agree on casing and sanitization", () => {
    const pg = bindPgListingRebuild(params);
    const lite = bindSqliteListingRebuild(params);
    expect(pg[0]).toBe("0xweth");
    expect(lite.weth).toBe("0xweth");
    expect(pg[1]).toEqual(["0xweth", "0xusdg"]);
    expect(JSON.parse(lite.quotes as string)).toEqual(["0xweth", "0xusdg"]);
    expect(pg[2]).toBe(true);
    expect(lite.wInQuotes).toBe(1);
    expect(pg[3]).toBe(true);
    expect(lite.excludeStable).toBe(1);
    expect(pg[4]).toEqual(["0xdai"]);
    expect(JSON.parse(lite.stableAddrs as string)).toEqual(["0xdai"]);
    expect(pg[5]).toEqual(["USDC", "USDT"]);
    expect(JSON.parse(lite.stableSymbols as string)).toEqual(["USDC", "USDT"]);
    expect(pg[6]).toBe(2500);
    expect(lite.ethUsd).toBe(2500);
    expect(pg[7]).toBe(50);
    expect(lite.minLiq).toBe(50);
    expect(pg[8]).toBe(18);
    expect(lite.wethDecimals).toBe(18);
    expect(pg[9]).toBe(15); // t = (50 / 5000) · 1e18 = 1e16 → floor(16) − 1
    expect(lite.minLen).toBe(15);
    expect(pg[10]).toBe(1_700_000_000);
    expect(lite.now).toBe(1_700_000_000);

    // WETH not a listed quote → the WETH branch of F1 is off on both.
    const noW = { ...params, listedQuotes: ["0xUSDG"] };
    expect(bindPgListingRebuild(noW)[2]).toBe(false);
    expect(bindSqliteListingRebuild(noW).wInQuotes).toBe(0);
    // Unusable decimals → null on both, and the pre-filter switches off.
    const badDec = { ...params, wethDecimals: 81 };
    expect(bindPgListingRebuild(badDec)[8]).toBeNull();
    expect(bindPgListingRebuild(badDec)[9]).toBe(0);
    expect(bindSqliteListingRebuild(badDec).wethDecimals).toBeNull();
    expect(bindSqliteListingRebuild(badDec).minLen).toBe(0);
    // Booleans travel as 1/0 on SQLite, never true/false.
    for (const v of [lite.wInQuotes, lite.excludeStable]) expect(typeof v).toBe("number");
  });
});
