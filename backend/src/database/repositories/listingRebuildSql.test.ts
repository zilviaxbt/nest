import { describe, expect, it } from "vitest";

import type { TokenListingRebuildParams } from "../../interfaces";
import {
  bindPgListingRebuild,
  bindSqliteListingRebuild,
  LISTING_LIQUIDITY_ORDER,
  LISTING_LIQUIDITY_USD_PG,
  LISTING_LIQUIDITY_USD_SQLITE,
  LISTING_RATE_CTE_PG,
  LISTING_REBUILD_PG_SELECT,
  LISTING_REBUILD_PG_WRITE,
  LISTING_REBUILD_SQLITE_SELECT,
  LISTINGS_ETH_USD_KEY,
  LISTINGS_RATE_MAX,
  LISTINGS_RATE_MIN,
  LISTINGS_RATE_VALUE_PATTERN,
  LISTINGS_STAMP_MAX_FUTURE_SEC,
  listingChangeTuple,
  listingsStampOf,
  PG_LISTINGS_RATE_UPSERT,
  SQLITE_HAS_CANDIDATES,
  SQLITE_LISTINGS_RATE_UPSERT,
  usableListingsStamp,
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

  it("emit the same eleven TokenListingRow columns", () => {
    const cols = [
      "primaryPool",
      "volume24hUsd",
      "volume24hNative",
      "txns24h",
      "priceChange24h",
      "liquidityUsd",
      "liquidityNative",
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
      // No @named parameter (a bare '@' is the recorded rate's separator).
      expect(c).not.toMatch(/@\w/);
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

/** Collapse whitespace so multi-line SQL pins compare on tokens, not layout. */
const norm = (sql: string): string => code(sql).replace(/\s+/g, " ").trim();

describe("native liquidity (2026-10-06): stored in WETH units, USD at read time", () => {
  it("the change tuple compares liquidity in native units — liquidity_usd only where it is not derived", () => {
    // Stored as USD, every ETH/USD tick changed every listing and the guard
    // rewrote all ~298k rows each cycle (525M non-HOT updates in 16 days).
    const t = listingChangeTuple("x");
    for (const col of [
      "primary_pool",
      "volume_24h_usd",
      "volume_24h_native",
      "txns_24h",
      "price_change_24h",
      "liquidity_native",
      "pair_count",
      "last_ts",
    ]) {
      expect(t).toContain(`x.${col}`);
    }
    expect(t).not.toContain("updated_at");
    expect(t.match(/x\.liquidity_usd/g)).toHaveLength(1);
    expect(t).toContain("CASE WHEN x.liquidity_native IS NULL THEN x.liquidity_usd END");
  });

  it("the Postgres write keeps unchanged rows away from ON CONFLICT with the guard's own tuple", () => {
    // ON CONFLICT locks every conflicting row BEFORE it evaluates the DO
    // UPDATE guard (xmax, dirty page, WAL), so the guard alone still touched
    // every listing every cycle; the NOT EXISTS pre-filter touches nothing.
    const ins = code(LISTING_REBUILD_PG_WRITE).split("ins AS (")[1].split("del AS (")[0];
    const [select, conflict] = ins.split("ON CONFLICT (address) DO UPDATE");
    expect(norm(select)).toContain(
      norm(`FROM fresh f WHERE NOT EXISTS ( SELECT 1 FROM token_listings tl WHERE tl.address = f.address
            AND ${listingChangeTuple("tl")} IS NOT DISTINCT FROM ${listingChangeTuple("f")})`),
    );
    // The DO UPDATE guard stays behind it (race belt), on the SAME tuple.
    expect(norm(conflict)).toContain(
      norm(`WHERE ${listingChangeTuple("token_listings")} IS DISTINCT FROM ${listingChangeTuple("EXCLUDED")}`),
    );
    // Both liquidity columns are written whenever a row is written.
    expect(norm(conflict)).toContain("liquidity_usd = EXCLUDED.liquidity_usd");
    expect(norm(conflict)).toContain("liquidity_native = EXCLUDED.liquidity_native");
    expect(norm(ins)).toContain("price_change_24h, liquidity_usd, liquidity_native, pair_count");
  });

  it("the rate commits in the same statement, stamped with the writer's own now ($11 = updated_at), on every rebuild that writes", () => {
    const c = code(LISTING_REBUILD_PG_WRITE);
    const rate = norm(c.split("rate AS (")[1].split("SELECT (SELECT count(*) FROM fresh)")[0]);
    // `<rate>@<$11>`: the same now the statement writes into updated_at, so
    // every row it writes carries updated_at = stamp exactly — one clock.
    const stamped = "$7::float8::text || '@' || $11::bigint::text";
    expect(rate).toContain(`INSERT INTO dex_meta (key, value) SELECT '${LISTINGS_ETH_USD_KEY}', ${stamped}`);
    expect(norm(c)).toContain("$11::bigint AS updated_at");
    expect(rate).not.toContain("now()");
    expect(rate).toContain("WHERE $7::float8 IS NOT NULL");
    // The del gate verbatim: a refused rebuild (zero rows, nonempty market)
    // keeps its last-good rows AND the rate (and stamp) they were valued at.
    const gate = "(EXISTS (SELECT 1 FROM fresh) OR NOT (SELECT has_candidates FROM market))";
    expect(rate).toContain(gate);
    expect(norm(c.split("del AS (")[1].split("rate AS (")[0])).toContain(gate);
    // Re-stamped on EVERY such rebuild, so no unchanged-value pre-filter and
    // no guard on this one row.
    expect(rate).toContain("ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING 1");
    expect(rate).not.toContain("m.value");
    expect(rate).not.toContain("IS DISTINCT FROM");
    // The SELECT-only twin (computeRows / parity tooling) never writes it.
    expect(LISTING_REBUILD_PG_SELECT).not.toContain("dex_meta");
    // replaceAll's rate write: the same value shape, stamped with the now its rows carry.
    expect(norm(PG_LISTINGS_RATE_UPSERT)).toBe(
      `INSERT INTO dex_meta (key, value) VALUES ('${LISTINGS_ETH_USD_KEY}', $1::float8::text || '@' || $2::bigint::text) ` +
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    );
    expect(norm(SQLITE_LISTINGS_RATE_UPSERT)).toBe(
      `INSERT INTO meta (key, value) VALUES ('${LISTINGS_ETH_USD_KEY}', @rate || '@' || CAST(@at AS INTEGER)) ` +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    );
    // The stamp of a replaceAll: the newest updatedAt among its rows; none for an empty write.
    expect(listingsStampOf([{ updatedAt: 5 }, { updatedAt: 9 }, { updatedAt: 7 }])).toBe(9);
    expect(listingsStampOf([])).toBeNull();
  });

  it("both dialects store 2 × WETH reserve and keep per-pair USD = native × rate for the floor and the rank", () => {
    const pg = norm(LISTING_REBUILD_PG_SELECT);
    // The CASE now ends at native units; USD is the same two multiplications
    // in the same order as before, so floor and primary-pool rank are bit-identical.
    expect(pg).toContain("END)::float8 * 2::float8 END AS liq_native");
    expect(pg).toContain("n.liq_native * COALESCE($7::float8, 0::float8) AS liq");
    expect(pg).toContain("WHERE v.liq >= $8::float8");
    expect(pg).toContain("ORDER BY k.liq DESC, k.last_ts DESC, k.address");
    expect(pg).toContain("SUM(r.liq_native ORDER BY r.last_ts DESC, r.address) AS liq_native_sum");
    // NULL decision unchanged (USD sum > 0); stored USD = what a reader computes at this rate.
    expect(pg).toContain("CASE WHEN a.liq_sum > 0 THEN a.liq_native_sum * $7::float8 END AS liquidity_usd");
    expect(pg).toContain("CASE WHEN a.liq_sum > 0 THEN a.liq_native_sum END AS liquidity_native");
    // OFFSET 0 still fences the CASE (now inside valued).
    expect(pg).toMatch(/END AS liq_native FROM \(.*\) c OFFSET 0 \) n \)/);

    const lite = norm(LISTING_REBUILD_SQLITE_SELECT);
    expect(lite).toContain("ELSE nest_raw_to_number(c.weth_raw, @wethDecimals) * 2.0 END AS liq_native");
    expect(lite).toContain("n.liq_native * COALESCE(@ethUsd, 0.0) AS liq");
    expect(lite).toContain("WHERE v.liq >= @minLiq");
    expect(lite).toContain("nest_seq_sum(r.liq_native ORDER BY r.last_ts DESC, r.address) AS liq_native_sum");
    expect(lite).toContain("CASE WHEN liq_sum > 0 THEN liq_native_sum * @ethUsd END AS liquidityUsd");
    expect(lite).toContain("CASE WHEN liq_sum > 0 THEN liq_native_sum END AS liquidityNative");
  });

  it("the Postgres rate CTE casts only validated input: shape, then pg_input_is_valid, then bounds and the garbage-only future bound", () => {
    expect(LISTINGS_ETH_USD_KEY).toBe("listings:eth_usd");
    // Read once per statement (materialized), nested CASEs not AND: Postgres
    // does not promise left-to-right AND, and one raising cast (1e999, a
    // mangled stamp) or one overflowing product (native × 1e306, 5e-324)
    // would fail EVERY listing read.
    expect(norm(LISTING_RATE_CTE_PG)).toBe(
      "WITH listings_rate AS MATERIALIZED ( " +
        "SELECT split_part(value, '@', 1)::float8 AS rate, split_part(value, '@', 2)::bigint AS at " +
        "FROM dex_meta WHERE key = 'listings:eth_usd' " +
        `AND CASE WHEN value ~ '${LISTINGS_RATE_VALUE_PATTERN}' THEN ` +
        "CASE WHEN pg_input_is_valid(split_part(value, '@', 1), 'float8') THEN " +
        `split_part(value, '@', 1)::float8 BETWEEN ${LISTINGS_RATE_MIN}::float8 AND ${LISTINGS_RATE_MAX}::float8 ` +
        "AND split_part(value, '@', 2)::bigint " +
        `<= floor(extract(epoch FROM now()))::bigint + ${LISTINGS_STAMP_MAX_FUTURE_SEC} ` +
        "END END )",
    );
    // No past bound: an old stamp only means nothing has written since.
    expect(LISTING_RATE_CTE_PG).not.toMatch(/now\(\)\)\)::bigint -/);
    expect(LISTINGS_STAMP_MAX_FUTURE_SEC).toBe(24 * 60 * 60);
    expect(LISTINGS_RATE_MIN).toBe(1e-6);
    expect(LISTINGS_RATE_MAX).toBe(1e9);
    // Within the bounds, native × rate can neither overflow nor underflow for
    // any native the rebuild can store (2 × reserve / 10^d, reserve < 2^512, d ≤ 80).
    expect(Number.isFinite(2 * 2 ** 512 * LISTINGS_RATE_MAX)).toBe(true);
    expect(2 * 1e-80 * LISTINGS_RATE_MIN).toBeGreaterThan(Number.MIN_VALUE * 2 ** 52);
  });

  it("the reader rule, per row and identical on both dialects: native × rate only if native is set and updated_at <= the stamp", () => {
    // updated_at <= stamp (the stamping statement's own rows carry
    // updated_at = stamp): a row a later, non-stamping writer touched reads
    // the liquidity_usd that writer stored; no age limit anywhere.
    expect(norm(LISTING_LIQUIDITY_USD_PG)).toBe(
      "CASE WHEN liquidity_native IS NOT NULL AND updated_at <= (SELECT at FROM listings_rate) " +
        "THEN liquidity_native * (SELECT rate FROM listings_rate) ELSE liquidity_usd END",
    );
    const meta = (fn: string) =>
      `(SELECT ${fn}(value, CAST(strftime('%s', 'now') AS INTEGER)) FROM meta WHERE key = 'listings:eth_usd')`;
    expect(norm(LISTING_LIQUIDITY_USD_SQLITE)).toBe(
      `CASE WHEN liquidity_native IS NOT NULL AND updated_at <= ${meta("nest_listings_rate_at")} ` +
        `THEN liquidity_native * ${meta("nest_listings_rate")} ELSE liquidity_usd END`,
    );
  });

  it("the liquidity sort puts NULL natives last on both dialects, stored USD breaking ties", () => {
    // Postgres's DESC default is NULLS FIRST: a native-less row (an old
    // writer's insert during a rollback) would jump to the top of the screener.
    expect(LISTING_LIQUIDITY_ORDER).toBe("liquidity_native DESC NULLS LAST, liquidity_usd DESC NULLS LAST");
  });

  it("usableListingsStamp: a well-formed, bounded rate with a not-absurd stamp — else null (stored USD is served)", () => {
    const now = 1_800_000_000;
    // Any past stamp (an outage of days or weeks), a few minutes ahead, the
    // future edge, exponent form, float8out's shortest digits.
    expect(usableListingsStamp(`2412.37@${now}`, now)).toEqual({ rate: 2412.37, at: now });
    expect(usableListingsStamp(`2412.37@${now - 30 * 86400}`, now)).toEqual({ rate: 2412.37, at: now - 30 * 86400 });
    expect(usableListingsStamp(`2412.37@1`, now)).toEqual({ rate: 2412.37, at: 1 });
    expect(usableListingsStamp(`2412.37@${now + 300}`, now)?.rate).toBe(2412.37);
    expect(usableListingsStamp(`2412.37@${now + LISTINGS_STAMP_MAX_FUTURE_SEC}`, now)?.rate).toBe(2412.37);
    expect(usableListingsStamp(`1e+3@${now}`, now)?.rate).toBe(1000);
    expect(usableListingsStamp(`0.30000000000000004@${now}`, now)?.rate).toBe(0.1 + 0.2);
    // Absurdly in the future (garbage), missing stamp.
    expect(usableListingsStamp(`2412.37@${now + LISTINGS_STAMP_MAX_FUTURE_SEC + 1}`, now)).toBeNull();
    expect(usableListingsStamp("2412.37", now)).toBeNull();
    // Out of range or extreme: overflow / underflow / zero / Infinity.
    for (const r of ["1e999", "1e306", "1000000001", "5e-324", "0.0000009", "0", "0.0"]) {
      expect(usableListingsStamp(`${r}@${now}`, now)).toBeNull();
    }
    // Junk: signs, NaN/Infinity words, spaces, separators, a 13-digit stamp, non-strings.
    for (const v of ["-5@1", "NaN@1", "Infinity@1", " 2500@1", "2,500@1", "2500@", "@1", "2500@abc", "2500@1@2",
      "2500@1234567890123", "", "garbage", ".5@1", "1e@1"]) {
      expect(usableListingsStamp(v, now)).toBeNull();
    }
    expect(usableListingsStamp(2500, now)).toBeNull();
    expect(usableListingsStamp(null, now)).toBeNull();
    // One pattern, two engines: the Postgres CTE embeds it verbatim.
    expect(LISTING_RATE_CTE_PG).toContain(`value ~ '${LISTINGS_RATE_VALUE_PATTERN}'`);
  });
});
