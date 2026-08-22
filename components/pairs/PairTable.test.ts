import { describe, expect, it } from "vitest";
import { poolFavoriteKey, recordsShallowEqual } from "./PairTable";
import { poolSchema } from "@/lib/types/pool";
import type { Pool } from "@/lib/types";

/**
 * Guards for PairRow's memo boundary (see PairTable.tsx → "Memoized row
 * plumbing"):
 *
 *   - recordsShallowEqual is the gate useStableRecord pins the cache-hook
 *     records with. A false positive freezes prices/images after a cache
 *     write; a false negative re-renders all ~100 rows on every flash tick —
 *     the exact regression the memo exists to prevent.
 *   - poolFavoriteKey doubles as the row key, so its keying rules are part
 *     of the memo contract: a drifting key remounts the row (token Images
 *     included) instead of re-rendering it.
 */

function makePool(extra: Record<string, unknown> = {}): Pool {
  return poolSchema.parse({
    pool_name: "TOK/WETH/3000",
    token0: "TOK",
    token1: "WETH",
    fee: 3000,
    ...extra,
  });
}

describe("recordsShallowEqual", () => {
  it("treats the same reference and value-equal number records as equal", () => {
    const rec = { a: 1, b: 2 };
    expect(recordsShallowEqual(rec, rec)).toBe(true);
    expect(recordsShallowEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(recordsShallowEqual({}, {})).toBe(true);
  });

  it("catches a changed value, an added key, and a dropped key", () => {
    expect(recordsShallowEqual({ a: 1 }, { a: 2 })).toBe(false);
    expect(recordsShallowEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(recordsShallowEqual({ a: 1, b: 2 }, { a: 1 })).toBe(false);
  });

  it("compares object values by identity — cache writes store fresh objects", () => {
    const info = { image: "x.png", price_usd: 1 };
    expect(recordsShallowEqual({ id: info }, { id: info })).toBe(true);
    // A value-equal but freshly-built object must read as a change: the
    // token-image cache replaces entries on refresh, so identity IS the
    // did-the-data-change signal.
    expect(recordsShallowEqual({ id: info }, { id: { ...info } })).toBe(false);
  });
});

describe("poolFavoriteKey (doubles as the PairRow key)", () => {
  it("keys pool rows by pool_name", () => {
    expect(poolFavoriteKey(makePool(), false)).toBe("TOK/WETH/3000");
  });

  it("keys rollup rows by token_address when present", () => {
    const pool = makePool({ token_address: "0xabc" });
    expect(poolFavoriteKey(pool, true)).toBe("0xabc");
  });

  it("falls back to the display-base asset id, post pair-reversal", () => {
    // WETH is the quote and sits in token0, so the pair reverses and the
    // BASE token (token1) supplies the key — same id the star stores.
    const pool = makePool({
      pool_name: "WETH/TOK/3000",
      token0: "WETH",
      token1: "TOK",
      token0_asset_id: "0xweth",
      token1_asset_id: "0xtok",
    });
    expect(poolFavoriteKey(pool, true)).toBe("0xtok");
  });

  it("honors a per-pool rollup flag even when the table is not in rollup mode", () => {
    const pool = makePool({ rollup: true, token_address: "0xdef" });
    expect(poolFavoriteKey(pool, false)).toBe("0xdef");
  });

  it("derives the base id from pool_name when the asset id fields are empty", () => {
    const pool = makePool({ pool_name: "TOK/WETH/3000" });
    expect(poolFavoriteKey(pool, true)).toBe("TOK");
  });

  it("last-resorts to pool_name when nothing id-shaped can be derived", () => {
    const pool = makePool({ pool_name: "0xpool" });
    expect(poolFavoriteKey(pool, true)).toBe("0xpool");
  });
});
